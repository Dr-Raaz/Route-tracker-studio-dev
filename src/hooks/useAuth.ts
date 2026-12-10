import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import type { ProfileRow } from '../services/supabase/database.types';
import { supabaseClient, supabaseConfigurationError } from '../services/supabase/client';
import {
  checkUsernameAvailability as checkUsernameAvailabilityRpc,
  loadOwnProfile,
  requestEmailOtp,
  saveOwnProfile,
  signOutLocally,
  toUserFacingAuthError,
  verifyEmailOtp,
  type UsernameAvailabilityResult,
} from '../services/auth/authService';
import { createAuthSessionController, type AuthSessionController } from '../services/auth/authSession';
import { authReducer, createInitialAuthState } from '../services/auth/authState';
import { registerAndroidPushDevice } from '../services/notifications/androidPushRegistration';
import { createWaylineListenerRegistry, WaylineTracking } from '../services/gps/WaylineTrackingPlugin';
import { subscribeAppForegroundResume } from '../utils/platform';
import {
  applyNativeRotatedCredentialsToSupabase,
  syncNativeCredentialsToSupabase,
  syncSupabaseAuthEventToNative,
} from './nativeLiveShareLogic';

export function useAuth() {
  const [state, dispatch] = useReducer(
    authReducer,
    supabaseConfigurationError,
    createInitialAuthState
  );
  const [isBusy, setIsBusy] = useState(false);
  const actionInFlight = useRef(false);
  const sessionGeneration = useRef(0);
  const controllerRef = useRef<AuthSessionController | null>(null);
  const signingOutRef = useRef(false);

  useEffect(() => {
    const client = supabaseClient;
    if (!client) return;

    const controller = createAuthSessionController({
      client,
      dispatch,
      getGeneration: () => sessionGeneration.current,
      bumpGeneration: () => ++sessionGeneration.current,
    });
    controllerRef.current = controller;

    const { data: authListener } = client.auth.onAuthStateChange((event, session) => {
      // Defer Supabase data calls until after the Auth callback releases its internal lock.
      queueMicrotask(() => {
        void controller.handleAuthEvent(event, session);
        if (Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android') {
          const effectiveEvent = signingOutRef.current ? 'SIGNED_OUT' : event;
          void syncSupabaseAuthEventToNative({
            event: effectiveEvent,
            session: effectiveEvent === 'SIGNED_OUT' ? null : session,
            plugin: WaylineTracking,
            supabaseUrl: import.meta.env.VITE_SUPABASE_URL,
            publishableKey: import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY,
          });
        }
      });
    });

    void controller.restoreInitialSession();

    return () => {
      controller.dispose();
      if (controllerRef.current === controller) {
        controllerRef.current = null;
      }
      authListener.subscription.unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (
      state.phase !== 'authenticated' ||
      !state.userId ||
      !Capacitor.isNativePlatform() ||
      Capacitor.getPlatform() !== 'android' ||
      !supabaseClient
    ) {
      return;
    }

    let active = true;
    const listeners = createWaylineListenerRegistry();

    void registerAndroidPushDevice(supabaseClient, state.userId, () => active).catch((error) => {
      // Push registration is best-effort and must never block or invalidate sign-in.
      if (active) {
        console.warn('[push] Android device registration failed.', error);
      }
    });

    const syncFromNative = () => {
      if (!active || signingOutRef.current || !supabaseClient) return;
      void syncNativeCredentialsToSupabase({
        client: supabaseClient,
        plugin: WaylineTracking,
      }).catch(() => undefined);
    };

    syncFromNative();

    const unsubscribeResume = subscribeAppForegroundResume(syncFromNative);

    void listeners.register('liveShareCredentialsRotated', () =>
      WaylineTracking.addListener('liveShareCredentialsRotated', (credentials) => {
        if (!active || signingOutRef.current || !supabaseClient) return;
        void applyNativeRotatedCredentialsToSupabase({
          client: supabaseClient,
          credentials,
        }).catch(() => undefined);
      })
    );

    return () => {
      active = false;
      unsubscribeResume();
      void listeners.removeAll();
    };
  }, [state.phase, state.userId]);

  const runAction = useCallback(async (operation: (client: NonNullable<typeof supabaseClient>) => Promise<void>) => {
    if (!supabaseClient || actionInFlight.current) return false;
    actionInFlight.current = true;
    setIsBusy(true);
    dispatch({ type: 'clear-error' });
    try {
      await operation(supabaseClient);
      return true;
    } catch (error) {
      dispatch({ type: 'operation-error', message: toUserFacingAuthError(error) });
      return false;
    } finally {
      actionInFlight.current = false;
      setIsBusy(false);
    }
  }, []);

  const sendOtp = useCallback(
    (email: string) => runAction((client) => requestEmailOtp(client, email)),
    [runAction]
  );

  const verifyOtp = useCallback((email: string, token: string) => runAction(async (client) => {
    // The auth-state listener is the single source of truth for session
    // transitions and performs the one profile read for this sign-in.
    await verifyEmailOtp(client, email, token);
  }), [runAction]);

  const signOut = useCallback(() => runAction(async (client) => {
    const isAndroidNative =
      Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
    signingOutRef.current = true;
    try {
      if (isAndroidNative) {
        await WaylineTracking.clearLiveSharingAuth().catch(() => undefined);
      }
      await signOutLocally(client);
      sessionGeneration.current++;
      controllerRef.current?.resetResolvedUser();
      dispatch({ type: 'signed-out' });
      if (isAndroidNative) {
        // Clear again after sign-out state settles so any in-flight start/refresh write loses.
        await WaylineTracking.clearLiveSharingAuth().catch(() => undefined);
      }
    } finally {
      signingOutRef.current = false;
    }
  }), [runAction]);

  const checkUsernameAvailability = useCallback(async (username: string): Promise<UsernameAvailabilityResult> => {
    if (!supabaseClient) {
      throw new Error(supabaseConfigurationError ?? 'Authentication is unavailable.');
    }
    return checkUsernameAvailabilityRpc(supabaseClient, username);
  }, []);

  const saveProfile = useCallback(async (input: { username: string; displayName: string }) => {
    if (!state.userId || (state.phase !== 'profile-setup' && state.phase !== 'authenticated')) return false;
    const userId = state.userId;
    const generation = sessionGeneration.current;
    let savedProfile: ProfileRow | null = null;
    const succeeded = await runAction(async (client) => {
      savedProfile = await saveOwnProfile(
        client,
        userId,
        input,
        state.phase === 'profile-setup'
      );
    });
    if (succeeded && savedProfile && generation === sessionGeneration.current) {
      dispatch({ type: 'profile-saved', profile: savedProfile });
    }
    return succeeded;
  }, [runAction, state.phase, state.userId]);

  const retryProfileLoad = useCallback(() => runAction(async (client) => {
    if (!state.userId) throw new Error('Sign in again to load your profile.');
    const userId = state.userId;
    const generation = sessionGeneration.current;
    const profile = await loadOwnProfile(client, userId);
    if (generation !== sessionGeneration.current) return;
    dispatch({
      type: 'session-resolved',
      userId,
      email: state.email,
      profile,
    });
  }), [runAction, state.email, state.userId]);

  const clearError = useCallback(() => {
    dispatch({ type: 'clear-error' });
  }, []);

  return {
    state,
    isBusy,
    sendOtp,
    verifyOtp,
    signOut,
    checkUsernameAvailability,
    saveProfile,
    retryProfileLoad,
    clearError,
  };
}
