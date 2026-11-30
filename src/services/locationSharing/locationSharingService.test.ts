import assert from 'node:assert/strict';
import test from 'node:test';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../supabase/database.types';
import {
  acceptLocationShare,
  declineLocationShare,
  getLiveLocations,
  getLocationSharePauseStates,
  getLocationShareSessions,
  getLocationSharingErrorDiagnostics,
  LocationSharingRpcError,
  publishLiveLocation,
  requestLocationShare,
  setLocationSharePaused,
  toUserFacingLocationSharingError,
  UserFacingLocationSharingError,
} from './locationSharingService';

function createFakeRpcClient(
  handler: (fn: string, args?: Record<string, unknown>) => Promise<{
    data: unknown;
    error: unknown;
    status?: number;
  }>
) {
  const calls: Array<{ fn: string; args?: Record<string, unknown> }> = [];
  const client = {
    from() {
      throw new Error('Direct table access must not be used by locationSharingService');
    },
    rpc(fn: string, args?: Record<string, unknown>) {
      calls.push({ fn, args });
      return handler(fn, args);
    },
  } as unknown as SupabaseClient<Database>;
  return { client, calls };
}

test('requestLocationShare invokes request_location_share RPC and maps outcome cleanly', async () => {
  const { client, calls } = createFakeRpcClient(async () => ({
    data: [
      {
        session_id: 'sess-1',
        outcome: 'created',
        status: 'pending',
        requester_id: 'user-a',
        recipient_id: 'user-b',
        requested_at: '2026-11-19T07:00:00Z',
        accepted_at: null,
        expires_at: '2026-11-19T07:10:00Z',
      },
    ],
    error: null,
    status: 200,
  }));

  const res = await requestLocationShare(client, 'user-b');
  assert.deepEqual(calls, [{ fn: 'request_location_share', args: { target_user_id: 'user-b' } }]);
  assert.deepEqual(res, {
    sessionId: 'sess-1',
    outcome: 'created',
    status: 'pending',
    requesterId: 'user-a',
    recipientId: 'user-b',
    requestedAt: '2026-11-19T07:00:00Z',
    acceptedAt: null,
    expiresAt: '2026-11-19T07:10:00Z',
  });

  await assert.rejects(
    () => requestLocationShare(client, '   '),
    (err: unknown) => err instanceof UserFacingLocationSharingError
  );
});

test('acceptLocationShare and declineLocationShare invoke respective RPCs with session_id', async () => {
  const { client: acceptClient, calls: acceptCalls } = createFakeRpcClient(async () => ({
    data: [
      {
        id: 'sess-2',
        status: 'active',
        requester_id: 'user-a',
        recipient_id: 'user-b',
        accepted_at: '2026-11-19T07:01:00Z',
        expires_at: '2026-11-19T08:01:00Z',
      },
    ],
    error: null,
  }));

  const accepted = await acceptLocationShare(acceptClient, 'sess-2');
  assert.deepEqual(acceptCalls, [{ fn: 'accept_location_share', args: { session_id: 'sess-2' } }]);
  assert.equal(accepted.status, 'active');
  assert.equal(accepted.acceptedAt, '2026-11-19T07:01:00Z');

  const { client: declineClient, calls: declineCalls } = createFakeRpcClient(async () => ({
    data: [
      {
        id: 'sess-3',
        status: 'declined',
        ended_at: '2026-11-19T07:02:00Z',
        ended_by: 'user-b',
      },
    ],
    error: null,
  }));

  const declined = await declineLocationShare(declineClient, 'sess-3');
  assert.deepEqual(declineCalls, [{ fn: 'decline_location_share', args: { session_id: 'sess-3' } }]);
  assert.equal(declined.status, 'declined');
  assert.equal(declined.endedBy, 'user-b');
});

test('getLocationShareSessions maps server session rows and masks raw RPC error text', async () => {
  const { client } = createFakeRpcClient(async () => ({
    data: [
      {
        session_id: 'sess-10',
        peer_user_id: 'user-b',
        peer_username: 'bob',
        peer_display_name: 'Bob',
        is_friend: true,
        requester_id: 'user-b',
        recipient_id: 'user-a',
        status: 'pending',
        requested_at: '2026-11-19T07:00:00Z',
        accepted_at: null,
        expires_at: '2026-11-19T07:10:00Z',
        ended_at: null,
        ended_by: null,
        can_accept: true,
        can_decline: true,
        is_active: false,
      },
    ],
    error: null,
  }));

  const sessions = await getLocationShareSessions(client);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].sessionId, 'sess-10');
  assert.equal(sessions[0].canAccept, true);
  assert.equal(sessions[0].canDecline, true);
  assert.equal(sessions[0].isActive, false);

  const { client: failingClient } = createFakeRpcClient(async () => ({
    data: null,
    error: { code: '42501', message: 'internal postgres secret detail' },
    status: 403,
  }));

  await assert.rejects(
    () => requestLocationShare(failingClient, 'user-b'),
    (err: unknown) => {
      const text = toUserFacingLocationSharingError(err);
      return (
        !text.includes('internal postgres secret detail') &&
        text.includes('active friends')
      );
    }
  );

  const staleMessage = toUserFacingLocationSharingError({ code: 'P0001', message: 'sql err' });
  assert.ok(!staleMessage.includes('sql err'));
  assert.ok(staleMessage.includes('expired'));
});

test('publishLiveLocation and setLocationSharePaused preserve SQLSTATE 42702 diagnostics without leaking SQL or coordinates', async () => {
  const { client: publishFailClient } = createFakeRpcClient(async () => ({
    data: null,
    error: {
      code: '42702',
      message: 'column reference "session_id" is ambiguous bearer-secret-jwt lat=59.9139',
      details: 'It could refer to either a PL/pgSQL variable or a table column.',
    },
    status: 400,
  }));

  await assert.rejects(
    () =>
      publishLiveLocation(publishFailClient, 'sess-99', {
        latitude: 59.9139,
        longitude: 10.7522,
        accuracy: 8,
        capturedAt: '2026-11-30T10:00:00.000Z',
      }),
    (err: unknown) => {
      assert.ok(err instanceof LocationSharingRpcError);
      const diag = getLocationSharingErrorDiagnostics(err);
      assert.equal(diag.operation, 'publish_live_location');
      assert.equal(diag.code, '42702');
      assert.equal(diag.status, 400);
      assert.equal(diag.category, 'server_sql_bug');
      assert.equal(diag.diagnosticTag, 'publish_live_location · 42702');
      assert.match(diag.userMessage, /database function error/i);
      assert.doesNotMatch(diag.userMessage, /bearer-secret-jwt|59\.9139|PL\/pgSQL/i);
      assert.doesNotMatch(err.message, /bearer-secret-jwt|59\.9139/i);
      return true;
    }
  );

  const { client: pauseFailClient } = createFakeRpcClient(async () => ({
    data: null,
    error: { code: '42702', message: 'column reference "session_id" is ambiguous' },
    status: 400,
  }));

  await assert.rejects(
    () => setLocationSharePaused(pauseFailClient, 'sess-99', true),
    (err: unknown) => {
      const diag = getLocationSharingErrorDiagnostics(err);
      assert.equal(diag.operation, 'set_location_share_paused');
      assert.equal(diag.category, 'server_sql_bug');
      assert.equal(diag.diagnosticTag, 'set_location_share_paused · 42702');
      return true;
    }
  );
});

test('distinguishes FetchError network failures, HTTP 500s, missing migrations, paused state, and clock skew', async () => {
  const { client: fetchFailClient } = createFakeRpcClient(async () => ({
    data: null,
    error: {
      name: 'FetchError',
      code: '',
      message: 'TypeError: Failed to fetch https://secret.supabase.co/rest/v1/rpc/publish_live_location',
      details: 'TypeError: Failed to fetch',
    },
    status: 0,
  }));

  await assert.rejects(
    () =>
      publishLiveLocation(fetchFailClient, 'sess-100', {
        latitude: 37.8,
        longitude: -122.4,
        capturedAt: '2026-11-30T10:00:00.000Z',
      }),
    (err: unknown) => {
      const diag = getLocationSharingErrorDiagnostics(err);
      assert.equal(diag.category, 'network');
      assert.equal(diag.diagnosticTag, 'publish_live_location · network');
      assert.match(diag.userMessage, /check your connection/i);
      assert.doesNotMatch(diag.userMessage, /secret\.supabase\.co/i);
      return true;
    }
  );

  const { client: serverErrClient } = createFakeRpcClient(async () => ({
    data: null,
    error: { message: 'internal server error' },
    status: 500,
  }));

  await assert.rejects(
    () => getLiveLocations(serverErrClient, 'sess-100'),
    (err: unknown) => {
      const diag = getLocationSharingErrorDiagnostics(err);
      assert.equal(diag.category, 'server_unavailable');
      assert.equal(diag.diagnosticTag, 'get_live_locations · HTTP 500');
      assert.match(diag.userMessage, /internal error/i);
      return true;
    }
  );

  const { client: missingPauseRpcClient } = createFakeRpcClient(async () => ({
    data: null,
    error: { code: 'PGRST202', message: 'Could not find function public.get_location_share_pause_states' },
    status: 404,
  }));

  await assert.rejects(
    () => getLocationSharePauseStates(missingPauseRpcClient, 'sess-100'),
    (err: unknown) => {
      const diag = getLocationSharingErrorDiagnostics(err);
      assert.equal(diag.category, 'migration_missing');
      assert.equal(diag.diagnosticTag, 'get_location_share_pause_states · PGRST202');
      assert.match(diag.userMessage, /migration/i);
      return true;
    }
  );

  const pausedDiag = getLocationSharingErrorDiagnostics(
    new LocationSharingRpcError('publish_live_location', { code: '55000', status: 400 })
  );
  assert.equal(pausedDiag.category, 'paused');
  assert.match(pausedDiag.userMessage, /paused/i);

  const clockSkewDiag = getLocationSharingErrorDiagnostics(
    new LocationSharingRpcError('publish_live_location', { code: '22023', status: 400 })
  );
  assert.equal(clockSkewDiag.category, 'validation');
  assert.match(clockSkewDiag.userMessage, /clock/i);
});
