import assert from 'node:assert/strict';
import test from 'node:test';
import type { Session, SupabaseClient } from '@supabase/supabase-js';
import type { Database, ProfileRow } from '../supabase/database.types';
import { createAuthSessionController } from './authSession';
import { authReducer, createInitialAuthState, type AuthState } from './authState';

const profileRow: ProfileRow = {
  user_id: 'user-1',
  username: 'wayline_user',
  display_name: 'Wayline User',
  created_at: '2026-11-16T00:00:00.000Z',
  updated_at: '2026-11-16T00:00:00.000Z',
};

function makeSession(overrides?: Partial<{ id: string; email: string; confirmed: string | null }>): Session {
  return {
    access_token: 'access-token',
    refresh_token: 'refresh-token',
    token_type: 'bearer',
    expires_in: 3600,
    user: {
      id: overrides?.id ?? 'user-1',
      email: overrides?.email ?? 'user@example.com',
      email_confirmed_at: overrides?.confirmed === undefined ? '2026-11-16T00:00:00.000Z' : overrides.confirmed,
      app_metadata: {},
      user_metadata: {},
      aud: 'authenticated',
      created_at: '2026-11-16T00:00:00.000Z',
    },
  } as unknown as Session;
}

function setupHarness(client: SupabaseClient<Database>) {
  let state: AuthState = createInitialAuthState(null);
  let generation = 0;
  const controller = createAuthSessionController({
    client,
    dispatch: (action) => {
      state = authReducer(state, action);
    },
    getGeneration: () => generation,
    bumpGeneration: () => ++generation,
  });
  return {
    getState: () => state,
    controller,
  };
}

test('restoreInitialSession moves cleanly to signed-out when no session exists', async () => {
  const client = {
    auth: {
      getSession: async () => ({ data: { session: null }, error: null }),
    },
  } as unknown as SupabaseClient<Database>;

  const harness = setupHarness(client);
  await harness.controller.restoreInitialSession();

  assert.equal(harness.getState().phase, 'signed-out');
  assert.equal(harness.getState().userId, null);
  assert.equal(harness.getState().error, null);
});

test('restoreInitialSession restores verified user into authenticated state and deduplicates INITIAL_SESSION', async () => {
  const session = makeSession();
  let profileReads = 0;
  const client = {
    auth: {
      getSession: async () => ({ data: { session }, error: null }),
    },
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => {
            profileReads++;
            return { data: profileRow, error: null };
          },
        }),
      }),
    }),
  } as unknown as SupabaseClient<Database>;

  const harness = setupHarness(client);
  await Promise.all([
    harness.controller.handleAuthEvent('INITIAL_SESSION', session),
    harness.controller.restoreInitialSession(),
  ]);
  await harness.controller.handleAuthEvent('TOKEN_REFRESHED', session);

  assert.equal(profileReads, 1);
  assert.equal(harness.getState().phase, 'authenticated');
  assert.equal(harness.getState().profile?.username, 'wayline_user');
  assert.equal(harness.getState().email, 'user@example.com');
});

test('restoring a verified user without an existing profile enters profile-setup', async () => {
  const session = makeSession();
  const client = {
    auth: {
      getSession: async () => ({ data: { session }, error: null }),
    },
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({ data: null, error: null }),
        }),
      }),
    }),
  } as unknown as SupabaseClient<Database>;

  const harness = setupHarness(client);
  await harness.controller.restoreInitialSession();

  assert.equal(harness.getState().phase, 'profile-setup');
  assert.equal(harness.getState().userId, 'user-1');
  assert.equal(harness.getState().profile, null);
});

test('unverified session is blocked from profile-setup and surfaces verification error', async () => {
  const unverified = makeSession({ confirmed: null });
  let queriedProfiles = false;
  const client = {
    auth: {
      getSession: async () => ({ data: { session: unverified }, error: null }),
    },
    from: () => {
      queriedProfiles = true;
      return {};
    },
  } as unknown as SupabaseClient<Database>;

  const harness = setupHarness(client);
  await harness.controller.restoreInitialSession();

  assert.equal(queriedProfiles, false);
  assert.equal(harness.getState().phase, 'signed-out');
  assert.match(harness.getState().error ?? '', /Verify your email address/);
});

test('session restoration failure surfaces user-facing error and survives INITIAL_SESSION(null)', async () => {
  const client = {
    auth: {
      getSession: async () => ({
        data: { session: null },
        error: Object.assign(new Error('refresh token expired'), { code: 'session_expired' }),
      }),
    },
  } as unknown as SupabaseClient<Database>;

  const harness = setupHarness(client);
  await harness.controller.restoreInitialSession();
  await harness.controller.handleAuthEvent('INITIAL_SESSION', null);

  assert.equal(harness.getState().phase, 'signed-out');
  assert.match(harness.getState().error ?? '', /session has expired/);
});

test('SIGNED_OUT clears state and subsequent sign-in reloads profile cleanly', async () => {
  const session = makeSession();
  let reads = 0;
  const client = {
    auth: {
      getSession: async () => ({ data: { session }, error: null }),
    },
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => {
            reads++;
            return { data: profileRow, error: null };
          },
        }),
      }),
    }),
  } as unknown as SupabaseClient<Database>;

  const harness = setupHarness(client);
  await harness.controller.handleAuthEvent('SIGNED_IN', session);
  assert.equal(harness.getState().phase, 'authenticated');
  assert.equal(reads, 1);

  await harness.controller.handleAuthEvent('SIGNED_OUT', null);
  assert.equal(harness.getState().phase, 'signed-out');
  assert.equal(harness.getState().userId, null);
  assert.equal(harness.getState().profile, null);

  await harness.controller.handleAuthEvent('SIGNED_IN', session);
  assert.equal(harness.getState().phase, 'authenticated');
  assert.equal(reads, 2);
});
