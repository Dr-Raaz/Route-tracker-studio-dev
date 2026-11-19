import assert from 'node:assert/strict';
import test from 'node:test';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../supabase/database.types';
import {
  acceptLocationShare,
  declineLocationShare,
  getLocationShareSessions,
  requestLocationShare,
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
