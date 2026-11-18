import type { AuthChangeEvent, Session, SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../supabase/database.types';
import { loadOwnProfile, toUserFacingAuthError } from './authService';
import type { AuthAction } from './authState';

export interface AuthSessionControllerOptions {
  client: SupabaseClient<Database>;
  dispatch: (action: AuthAction) => void;
  getGeneration: () => number;
  bumpGeneration: () => number;
}

export interface AuthSessionController {
  handleAuthEvent: (event: AuthChangeEvent, session: Session | null) => Promise<void>;
  restoreInitialSession: () => Promise<void>;
  resetResolvedUser: () => void;
  dispose: () => void;
}

export function createAuthSessionController({
  client,
  dispatch,
  getGeneration,
  bumpGeneration,
}: AuthSessionControllerOptions): AuthSessionController {
  let active = true;
  let resolvedUserId: string | null = null;
  let pendingProfileLoad: { userId: string; promise: Promise<void> } | null = null;
  let hasReceivedAuthEvent = false;
  let preservedStartupError: string | null = null;

  const resolveSession = (session: Session | null, forceReload = false): Promise<void> => {
    if (!active) return Promise.resolve();

    if (!session) {
      bumpGeneration();
      resolvedUserId = null;
      pendingProfileLoad = null;
      dispatch({ type: 'signed-out' });
      return Promise.resolve();
    }

    if (!session.user.email_confirmed_at) {
      bumpGeneration();
      resolvedUserId = null;
      pendingProfileLoad = null;
      const message = 'Verify your email address before continuing. Request a new code if needed.';
      preservedStartupError = message;
      dispatch({ type: 'signed-out' });
      dispatch({ type: 'operation-error', message });
      return Promise.resolve();
    }

    const userId = session.user.id;
    if (!forceReload && pendingProfileLoad?.userId === userId) {
      return pendingProfileLoad.promise;
    }
    if (!forceReload && resolvedUserId === userId) {
      return Promise.resolve();
    }

    if (resolvedUserId !== userId) {
      resolvedUserId = null;
    }
    preservedStartupError = null;
    const generation = bumpGeneration();
    const email = session.user.email ?? null;
    dispatch({ type: 'session-loading', userId, email });

    const promise = (async () => {
      try {
        const profile = await loadOwnProfile(client, userId);
        if (!active || generation !== getGeneration()) return;
        resolvedUserId = userId;
        dispatch({ type: 'session-resolved', userId, email, profile });
      } catch (error) {
        if (!active || generation !== getGeneration()) return;
        dispatch({
          type: 'profile-load-error',
          userId,
          email,
          message: toUserFacingAuthError(error),
        });
      }
    })();

    pendingProfileLoad = { userId, promise };
    void promise.then(() => {
      if (pendingProfileLoad?.promise === promise) {
        pendingProfileLoad = null;
      }
    });
    return promise;
  };

  return {
    handleAuthEvent: (event, session) => {
      hasReceivedAuthEvent = true;
      if (event === 'SIGNED_OUT') {
        preservedStartupError = null;
        return resolveSession(null);
      }
      if (!session) {
        if (event === 'INITIAL_SESSION' && preservedStartupError !== null) {
          return Promise.resolve();
        }
        return resolveSession(null);
      }
      preservedStartupError = null;
      // Refresh profile when user identity/metadata changes or after sign-in if needed;
      // token refreshes reuse the already-resolved profile without duplicate queries.
      const forceReload = event === 'USER_UPDATED';
      return resolveSession(session, forceReload);
    },
    restoreInitialSession: async () => {
      try {
        const { data, error } = await client.auth.getSession();
        if (!active) return;
        if (error) {
          if (resolvedUserId === null && pendingProfileLoad === null) {
            bumpGeneration();
            const message = toUserFacingAuthError(error);
            preservedStartupError = message;
            dispatch({ type: 'signed-out' });
            dispatch({ type: 'operation-error', message });
          }
          return;
        }
        if (!data.session) {
          if (!hasReceivedAuthEvent && resolvedUserId === null && pendingProfileLoad === null) {
            await resolveSession(null);
          }
          return;
        }
        await resolveSession(data.session);
      } catch (error) {
        if (!active) return;
        if (resolvedUserId === null && pendingProfileLoad === null) {
          bumpGeneration();
          const message = toUserFacingAuthError(error);
          preservedStartupError = message;
          dispatch({ type: 'signed-out' });
          dispatch({ type: 'operation-error', message });
        }
      }
    },
    resetResolvedUser: () => {
      resolvedUserId = null;
      pendingProfileLoad = null;
      preservedStartupError = null;
    },
    dispose: () => {
      active = false;
      bumpGeneration();
      pendingProfileLoad = null;
      preservedStartupError = null;
    },
  };
}
