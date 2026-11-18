import assert from 'node:assert/strict';
import test from 'node:test';
import type { Session, SupabaseClient } from '@supabase/supabase-js';
import type { Database, ProfileRow } from '../supabase/database.types';
import {
  checkUsernameAvailability,
  createOtpResendDeadline,
  getOtpResendRemainingSeconds,
  isRateLimitAuthError,
  loadOwnProfile,
  OTP_RESEND_COOLDOWN_SECONDS,
  requestEmailOtp,
  saveOwnProfile,
  signOutLocally,
  toUserFacingAuthError,
  UserFacingAuthError,
  verifyEmailOtp,
} from './authService';

const sampleProfile: ProfileRow = {
  user_id: 'user-123',
  username: 'trail_runner',
  display_name: 'Trail Runner',
  created_at: '2026-11-16T10:00:00.000Z',
  updated_at: '2026-11-16T10:00:00.000Z',
};

test('maps known OTP rate-limit errors to a useful message and detects rate limits', () => {
  const error = Object.assign(new Error('sensitive provider response'), {
    code: 'over_email_send_rate_limit',
    status: 429,
  });
  assert.equal(isRateLimitAuthError(error), true);
  assert.match(toUserFacingAuthError(error), /Too many verification code requests/);
  assert.doesNotMatch(toUserFacingAuthError(error), /sensitive provider response/);

  const statusOnly429 = Object.assign(new Error('too fast'), { status: 429 });
  assert.equal(isRateLimitAuthError(statusOnly429), true);
  assert.match(toUserFacingAuthError(statusOnly429), /Please wait a minute/);
});

test('maps expired OTP, unconfirmed email, network, and expired session errors', () => {
  assert.match(toUserFacingAuthError(Object.assign(new Error('private'), { code: 'otp_expired' })), /verification code is invalid or expired/);
  assert.match(toUserFacingAuthError(Object.assign(new Error('private'), { code: 'email_not_confirmed' })), /Verify your email address/);
  assert.match(toUserFacingAuthError(Object.assign(new Error('private'), { code: 'session_expired' })), /session has expired/);
  assert.match(toUserFacingAuthError(new TypeError('Failed to fetch')), /Could not reach the authentication service/);
  assert.match(toUserFacingAuthError(new Error('Load failed')), /Could not reach the authentication service/);
});

test('maps known database errors without exposing backend details', () => {
  const duplicate = Object.assign(new Error('duplicate key value includes private data'), { code: '23505' });
  const permission = Object.assign(new Error('raw policy detail'), { code: '42501' });
  assert.match(toUserFacingAuthError(duplicate), /username is already in use/);
  assert.match(toUserFacingAuthError(permission), /not permitted/);
  assert.doesNotMatch(toUserFacingAuthError(duplicate), /private data/);
  assert.doesNotMatch(toUserFacingAuthError(permission), /raw policy detail/);
});

test('preserves local validation messages but hides unexpected server messages', () => {
  assert.equal(toUserFacingAuthError(new UserFacingAuthError('Enter a valid email address.')), 'Enter a valid email address.');
  assert.equal(
    toUserFacingAuthError(new Error('database host, token, and raw backend details')),
    'The authentication request could not be completed. Please try again.'
  );
});

test('OTP resend cooldown helpers compute accurate remaining seconds', () => {
  const start = 1_700_000_000_000;
  const deadline = createOtpResendDeadline(start);
  assert.equal(deadline, start + OTP_RESEND_COOLDOWN_SECONDS * 1000);
  assert.equal(getOtpResendRemainingSeconds(deadline, start), OTP_RESEND_COOLDOWN_SECONDS);
  assert.equal(getOtpResendRemainingSeconds(deadline, start + 1500), OTP_RESEND_COOLDOWN_SECONDS - 1);
  assert.equal(getOtpResendRemainingSeconds(deadline, deadline), 0);
  assert.equal(getOtpResendRemainingSeconds(deadline, deadline + 5000), 0);
  assert.equal(getOtpResendRemainingSeconds(null, start), 0);
});

test('requestEmailOtp trims email, requests OTP with shouldCreateUser: true, and rejects invalid emails or provider failures', async () => {
  let receivedPayload: { email: string; options?: { shouldCreateUser?: boolean } } | null = null;
  const client = {
    auth: {
      signInWithOtp: async (payload: { email: string; options?: { shouldCreateUser?: boolean } }) => {
        receivedPayload = payload;
        return { error: null };
      },
    },
  } as unknown as SupabaseClient<Database>;

  await requestEmailOtp(client, '  rider@example.com  ');
  assert.deepEqual(receivedPayload, {
    email: 'rider@example.com',
    options: { shouldCreateUser: true },
  });

  await assert.rejects(() => requestEmailOtp(client, 'not-an-email'), /Enter a valid email address/);

  const failingClient = {
    auth: {
      signInWithOtp: async () => ({
        error: Object.assign(new Error('rate limited'), { code: 'over_email_send_rate_limit', status: 429 }),
      }),
    },
  } as unknown as SupabaseClient<Database>;

  await assert.rejects(() => requestEmailOtp(failingClient, 'rider@example.com'));
});

test('verifyEmailOtp validates 6-digit code, verifies OTP with type email, and rejects unconfirmed or expired codes', async () => {
  const fakeSession = {
    access_token: 'access',
    refresh_token: 'refresh',
    user: { id: 'user-123', email: 'rider@example.com', email_confirmed_at: '2026-11-17T00:00:00.000Z' },
  } as unknown as Session;

  let verifyArgs: unknown = null;
  const client = {
    auth: {
      verifyOtp: async (args: unknown) => {
        verifyArgs = args;
        return {
          data: { session: fakeSession, user: fakeSession.user },
          error: null,
        };
      },
    },
  } as unknown as SupabaseClient<Database>;

  await assert.rejects(() => verifyEmailOtp(client, 'rider@example.com', '123'), /6-digit code/);
  await assert.rejects(() => verifyEmailOtp(client, 'rider@example.com', 'abcdef'), /6-digit code/);

  const session = await verifyEmailOtp(client, '  rider@example.com ', ' 123456 ');
  assert.equal(session, fakeSession);
  assert.deepEqual(verifyArgs, {
    email: 'rider@example.com',
    token: '123456',
    type: 'email',
  });

  const unconfirmedClient = {
    auth: {
      verifyOtp: async () => ({
        data: { session: fakeSession, user: { id: 'user-123', email_confirmed_at: null } },
        error: null,
      }),
    },
  } as unknown as SupabaseClient<Database>;
  await assert.rejects(() => verifyEmailOtp(unconfirmedClient, 'rider@example.com', '123456'), /verification did not complete/);

  const expiredClient = {
    auth: {
      verifyOtp: async () => ({
        data: { session: null, user: null },
        error: Object.assign(new Error('Token has expired'), { code: 'otp_expired' }),
      }),
    },
  } as unknown as SupabaseClient<Database>;
  await assert.rejects(() => verifyEmailOtp(expiredClient, 'rider@example.com', '123456'));
});

test('loadOwnProfile returns existing profile or null when user has not created one yet', async () => {
  const buildClient = (result: { data: ProfileRow | null; error: unknown }) =>
    ({
      from: (table: string) => {
        assert.equal(table, 'profiles');
        return {
          select: (columns: string) => {
            assert.match(columns, /created_at/);
            return {
              eq: (col: string, val: string) => {
                assert.equal(col, 'user_id');
                assert.equal(val, 'user-123');
                return {
                  maybeSingle: async () => result,
                };
              },
            };
          },
        };
      },
    }) as unknown as SupabaseClient<Database>;

  const found = await loadOwnProfile(buildClient({ data: sampleProfile, error: null }), 'user-123');
  assert.deepEqual(found, sampleProfile);

  const missing = await loadOwnProfile(buildClient({ data: null, error: null }), 'user-123');
  assert.equal(missing, null);
});

test('checkUsernameAvailability normalizes valid usernames, checks RPC, and propagates unauthenticated errors', async () => {
  let rpcName = '';
  let rpcArgs: unknown = null;
  const client = {
    rpc: async (name: string, args: unknown) => {
      rpcName = name;
      rpcArgs = args;
      return { data: true, error: null };
    },
  } as unknown as SupabaseClient<Database>;

  const res = await checkUsernameAvailability(client, '  New_User_99  ');
  assert.equal(rpcName, 'is_username_available');
  assert.deepEqual(rpcArgs, { candidate_username: 'new_user_99' });
  assert.deepEqual(res, { available: true, normalized: 'new_user_99' });

  await assert.rejects(() => checkUsernameAvailability(client, 'bad name'), /3 to 24 letters, numbers, or underscores/);

  const unauthClient = {
    rpc: async () => ({
      data: null,
      error: Object.assign(new Error('permission denied'), { code: '42501' }),
    }),
  } as unknown as SupabaseClient<Database>;
  await assert.rejects(() => checkUsernameAvailability(unauthClient, 'valid_user'));
});

test('saveOwnProfile creates and updates profiles safely and surfaces duplicate username conflicts', async () => {
  let insertedRow: unknown = null;
  const insertClient = {
    from: () => ({
      insert: (row: unknown) => {
        insertedRow = row;
        return {
          select: () => ({
            single: async () => ({
              data: { ...sampleProfile, username: 'new_rider', display_name: null },
              error: null,
            }),
          }),
        };
      },
    }),
  } as unknown as SupabaseClient<Database>;

  const created = await saveOwnProfile(insertClient, 'user-123', { username: '  New_Rider ', displayName: '   ' }, true);
  assert.deepEqual(insertedRow, {
    user_id: 'user-123',
    username: 'new_rider',
    display_name: null,
  });
  assert.equal(created.username, 'new_rider');

  let updatedValues: Record<string, unknown> | null = null;
  let updatedEqUserId: string | null = null;
  const updateClient = {
    from: () => ({
      update: (values: Record<string, unknown>) => {
        updatedValues = values;
        return {
          eq: (_col: string, val: string) => {
            updatedEqUserId = val;
            return {
              select: () => ({
                single: async () => ({
                  data: { ...sampleProfile, username: 'updated_rider', display_name: 'Updated Name' },
                  error: null,
                }),
              }),
            };
          },
        };
      },
    }),
  } as unknown as SupabaseClient<Database>;

  const updated = await saveOwnProfile(updateClient, 'user-123', { username: 'Updated_Rider', displayName: ' Updated Name ' }, false);
  assert.deepEqual(updatedValues, { username: 'updated_rider', display_name: 'Updated Name' });
  assert.equal('user_id' in (updatedValues ?? {}), false);
  assert.equal(updatedEqUserId, 'user-123');
  assert.equal(updated.display_name, 'Updated Name');

  const duplicateClient = {
    from: () => ({
      insert: () => ({
        select: () => ({
          single: async () => ({
            data: null,
            error: { code: '23505', message: 'duplicate key' },
          }),
        }),
      }),
    }),
  } as unknown as SupabaseClient<Database>;

  await assert.rejects(
    () => saveOwnProfile(duplicateClient, 'user-123', { username: 'taken_name', displayName: 'Keep Me' }, true),
    /username is already in use/
  );
});

test('ordinary logout requests local scope', async () => {
  let receivedScope: string | undefined;
  const client = {
    auth: {
      signOut: async (options: { scope: string }) => {
        receivedScope = options.scope;
        return { error: null };
      },
    },
  } as unknown as SupabaseClient<Database>;

  await signOutLocally(client);
  assert.equal(receivedScope, 'local');
});

test('local logout propagates a failed signout request', async () => {
  const client = {
    auth: {
      signOut: async () => ({ error: new Error('network unavailable') }),
    },
  } as unknown as SupabaseClient<Database>;

  await assert.rejects(() => signOutLocally(client));
});
