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
import { handleGroupRideVoiceSignOut } from '../services/groupRide/groupRideVoiceService';
import { createWaylineListenerRegistry, WaylineTracking } from '../services/gps/WaylineTrackingPlugin';
import { subscribeAppForegroundResume } from '../utils/platform';
import {
  applyNativeRotatedCredentialsToSupabase,
  createSerializedAsyncQueue,
  extractJwtClaims,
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
  const lastSyncedUserIdRef = useRef<string | null>(null);
  const authSyncEpochRef = useRef(0);
  const nativeAuthSyncQueueRef = useRef(createSerializedAsyncQueue());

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
      const capturedEpoch = authSyncEpochRef.current;
      // Defer Supabase data calls until after the Auth callback releases its internal lock.
      queueMicrotask(() => {
        void controller.handleAuthEvent(event, session);
        if (event === 'SIGNED_OUT') {
          void handleGroupRideVoiceSignOut();
        }
        if (Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android') {
          const isSigningOut = signingOutRef.current || event === 'SIGNED_OUT' || !session;
          if (!isSigningOut && capturedEpoch !== authSyncEpochRef.current) {
            return;
          }
          const incomingUserId =
            session?.user?.id?.trim() ||
            extractJwtClaims(session?.access_token)?.subject ||
            null;
          const previousUserId = lastSyncedUserIdRef.current;

          if (
            !isSigningOut &&
            event === 'TOKEN_REFRESHED' &&
            previousUserId &&
            incomingUserId &&
            previousUserId !== incomingUserId
          ) {
            void nativeAuthSyncQueueRef.current.enqueue(() =>
              syncSupabaseAuthEventToNative({
                event,
                session,
                previousUserId,
                expectedUserId: previousUserId,
                isSigningOut: false,
                plugin: WaylineTracking,
                supabaseUrl: import.meta.env.VITE_SUPABASE_URL,
                publishableKey: import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY,
              })
            );
            return;
          }

          const expectedUserId = isSigningOut ? null : incomingUserId;
          lastSyncedUserIdRef.current = expectedUserId;
          void nativeAuthSyncQueueRef.current.enqueue(() =>
            syncSupabaseAuthEventToNative({
              event: isSigningOut ? 'SIGNED_OUT' : event,
              session: isSigningOut ? null : session,
              previousUserId,
              expectedUserId,
              isSigningOut,
              plugin: WaylineTracking,
              supabaseUrl: import.meta.env.VITE_SUPABASE_URL,
              publishableKey: import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY,
            })
          );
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
    const expectedUserId = state.userId;
    lastSyncedUserIdRef.current = expectedUserId;
    const listeners = createWaylineListenerRegistry();

    void registerAndroidPushDevice(supabaseClient, state.userId, () => active).catch((error) => {
      // Push registration is best-effort and must never block or invalidate sign-in.
      if (active) {
        console.warn('[push] Android device registration failed.', error);
      }
    });

    const syncFromNative = () => {
      if (!active || signingOutRef.current || !supabaseClient) return;
      void nativeAuthSyncQueueRef.current.enqueue(() =>
        syncNativeCredentialsToSupabase({
          client: supabaseClient!,
          plugin: WaylineTracking,
          expectedUserId,
        }).catch(() => undefined)
      );
    };

    syncFromNative();

    const unsubscribeResume = subscribeAppForegroundResume(syncFromNative);

    void listeners.register('liveShareCredentialsRotated', () =>
      WaylineTracking.addListener('liveShareCredentialsRotated', (credentials) => {
        if (!active || signingOutRef.current || !supabaseClient) return;
        void nativeAuthSyncQueueRef.current.enqueue(() =>
          applyNativeRotatedCredentialsToSupabase({
            client: supabaseClient!,
            credentials,
            expectedUserId,
            plugin: WaylineTracking,
          }).catch(() => undefined)
        );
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
    authSyncEpochRef.current += 1;
    lastSyncedUserIdRef.current = null;
    try {
      if (isAndroidNative) {
        await nativeAuthSyncQueueRef.current.enqueue(() =>
          WaylineTracking.clearLiveSharingAuth().catch(() => undefined)
        );
      }
      await handleGroupRideVoiceSignOut();
      await signOutLocally(client);
      sessionGeneration.current++;
      controllerRef.current?.resetResolvedUser();
      dispatch({ type: 'signed-out' });
      if (isAndroidNative) {
        // Clear again after sign-out state settles so any in-flight start/refresh write loses.
        await nativeAuthSyncQueueRef.current.enqueue(() =>
          WaylineTracking.clearLiveSharingAuth().catch(() => undefined)
        );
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
