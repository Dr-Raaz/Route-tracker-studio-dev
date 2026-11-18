import assert from 'node:assert/strict';
import test from 'node:test';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { AuthState } from '../auth/authState';
import type { Database } from '../supabase/database.types';
import {
  canUseFriends,
  listFriendRequests,
  listFriends,
  lookupProfileByUsername,
  partitionFriendRequests,
  removeFriend,
  respondFriendRequest,
  sendFriendRequest,
  toUserFacingFriendsError,
  UserFacingFriendsError,
} from './friendsService';

test('canUseFriends requires authenticated phase with userId and completed profile', () => {
  const baseProfile = {
    user_id: 'user-1',
    username: 'alice_trail',
    display_name: 'Alice',
    created_at: '2026-11-18T00:00:00.000Z',
    updated_at: '2026-11-18T00:00:00.000Z',
  };

  const cases: Array<[AuthState, boolean]> = [
    [{ phase: 'loading', userId: null, email: null, profile: null, error: null }, false],
    [{ phase: 'signed-out', userId: null, email: null, profile: null, error: null }, false],
    [{ phase: 'profile-setup', userId: 'user-1', email: 'a@example.com', profile: null, error: null }, false],
    [{ phase: 'configuration-error', userId: null, email: null, profile: null, error: 'missing env' }, false],
    [{ phase: 'error', userId: 'user-1', email: 'a@example.com', profile: null, error: 'failed' }, false],
    [{ phase: 'authenticated', userId: 'user-1', email: 'a@example.com', profile: baseProfile, error: null }, true],
  ];

  for (const [state, expected] of cases) {
    assert.equal(canUseFriends(state), expected);
  }
});

test('toUserFacingFriendsError maps rate limits, permissions, missing schema, network, and hides raw DB details', () => {
  assert.equal(
    toUserFacingFriendsError(new UserFacingFriendsError('Custom safe error')),
    'Custom safe error'
  );
  assert.match(
    toUserFacingFriendsError({ code: 'P0429', message: 'internal detail' }),
    /Too many username searches/
  );
  assert.match(
    toUserFacingFriendsError({ code: '42501', message: 'secret policy name' }),
    /Sign in with a verified email and completed profile/
  );
  assert.doesNotMatch(
    toUserFacingFriendsError({ code: '42501', message: 'secret policy name' }),
    /secret policy name/
  );
  assert.match(
    toUserFacingFriendsError({ code: 'PGRST202', message: 'Could not find function' }),
    /Friends service setup is incomplete/
  );
  assert.match(
    toUserFacingFriendsError(new TypeError('Failed to fetch')),
    /Could not reach the friends service/
  );
  assert.equal(
    toUserFacingFriendsError(new Error('sensitive postgres stack trace')),
    'The friends request could not be completed. Please try again.'
  );
});

test('lookupProfileByUsername trims/lowercases username, calls RPC, and handles empty or matched results', async () => {
  const calls: Array<{ fn: string; args: unknown }> = [];
  const client = {
    rpc: async (fn: string, args: unknown) => {
      calls.push({ fn, args });
      const typedArgs = args as { candidate_username: string };
      if (typedArgs.candidate_username === 'missing_user') {
        return { data: [], error: null, status: 200 };
      }
      return {
        data: [
          {
            user_id: 'user-2',
            username: 'bob_ridge',
            display_name: 'Bob',
            relationship_status: 'incoming_pending',
            pending_request_id: 'req-99',
          },
        ],
        error: null,
        status: 200,
      };
    },
  } as unknown as SupabaseClient<Database>;

  await assert.rejects(() => lookupProfileByUsername(client, 'bad name'), /3 to 24 letters/);
  assert.equal(calls.length, 0);

  const found = await lookupProfileByUsername(client, '  Bob_Ridge  ');
  assert.deepEqual(calls[0], {
    fn: 'lookup_profile_by_username',
    args: { candidate_username: 'bob_ridge' },
  });
  assert.deepEqual(found, {
    userId: 'user-2',
    username: 'bob_ridge',
    displayName: 'Bob',
    relationshipStatus: 'incoming_pending',
    pendingRequestId: 'req-99',
  });

  const missing = await lookupProfileByUsername(client, 'missing_user');
  assert.equal(missing, null);
});

test('sendFriendRequest handles created, already_pending, crossed_incoming, and friend conflict errors', async () => {
  const outcomes = ['created', 'already_pending', 'crossed_incoming'] as const;
  for (const outcome of outcomes) {
    const client = {
      rpc: async (fn: string, args: unknown) => {
        assert.equal(fn, 'send_friend_request');
        assert.deepEqual(args, { target_user_id: 'user-2' });
        return {
          data: [
            {
              request_id: 'req-1',
              outcome,
              status: 'pending',
              sender_id: outcome === 'crossed_incoming' ? 'user-2' : 'user-1',
              recipient_id: outcome === 'crossed_incoming' ? 'user-1' : 'user-2',
              created_at: '2026-11-18T00:00:00.000Z',
            },
          ],
          error: null,
          status: 200,
        };
      },
    } as unknown as SupabaseClient<Database>;

    const res = await sendFriendRequest(client, 'user-2');
    assert.equal(res.outcome, outcome);
    assert.equal(res.requestId, 'req-1');
  }

  const alreadyFriendsClient = {
    rpc: async () => ({
      data: null,
      error: { code: 'P0001', message: 'already friends' },
      status: 400,
    }),
  } as unknown as SupabaseClient<Database>;
  await assert.rejects(() => sendFriendRequest(alreadyFriendsClient, 'user-2'), /already friends/);
});

test('respondFriendRequest supports accept, decline, cancel and surfaces non-pending/unauthorized errors safely', async () => {
  for (const decision of ['accept', 'decline', 'cancel'] as const) {
    const client = {
      rpc: async (fn: string, args: unknown) => {
        assert.equal(fn, 'respond_friend_request');
        assert.deepEqual(args, { request_id: 'req-1', decision });
        return {
          data: [
            {
              id: 'req-1',
              status: decision === 'accept' ? 'accepted' : decision === 'decline' ? 'declined' : 'canceled',
              friendship_id: decision === 'accept' ? 'fr-1' : null,
              responded_at: '2026-11-18T00:00:00.000Z',
            },
          ],
          error: null,
          status: 200,
        };
      },
    } as unknown as SupabaseClient<Database>;

    const res = await respondFriendRequest(client, 'req-1', decision);
    assert.equal(res.friendshipId, decision === 'accept' ? 'fr-1' : null);
  }

  const staleClient = {
    rpc: async () => ({
      data: null,
      error: { code: 'P0001', message: 'not pending' },
      status: 400,
    }),
  } as unknown as SupabaseClient<Database>;
  await assert.rejects(() => respondFriendRequest(staleClient, 'req-1', 'accept'), /no longer pending/);

  const unauthCancelClient = {
    rpc: async () => ({
      data: null,
      error: { code: '42501', message: 'forbidden' },
      status: 403,
    }),
  } as unknown as SupabaseClient<Database>;
  await assert.rejects(() => respondFriendRequest(unauthCancelClient, 'req-1', 'cancel'), /Only the sender can cancel/);
});

test('listFriendRequests, partitionFriendRequests, listFriends, and removeFriend map RPC results cleanly', async () => {
  const client = {
    rpc: async (fn: string, args?: unknown) => {
      if (fn === 'list_friend_requests') {
        return {
          data: [
            {
              request_id: 'req-in',
              direction: 'incoming',
              peer_user_id: 'user-2',
              peer_username: 'bob_ridge',
              peer_display_name: 'Bob',
              status: 'pending',
              created_at: '2026-11-18T00:00:00.000Z',
            },
            {
              request_id: 'req-out',
              direction: 'outgoing',
              peer_user_id: 'user-3',
              peer_username: 'charlie_peak',
              peer_display_name: null,
              status: 'pending',
              created_at: '2026-11-18T00:01:00.000Z',
            },
          ],
          error: null,
          status: 200,
        };
      }
      if (fn === 'list_friends') {
        return {
          data: [
            {
              friendship_id: 'fr-1',
              friend_user_id: 'user-4',
              username: 'dana_creek',
              display_name: 'Dana',
              created_at: '2026-11-18T00:02:00.000Z',
            },
          ],
          error: null,
          status: 200,
        };
      }
      if (fn === 'remove_friend') {
        assert.deepEqual(args, { target_user_id: 'user-4' });
        return { data: true, error: null, status: 200 };
      }
      throw new Error(`Unexpected RPC ${fn}`);
    },
  } as unknown as SupabaseClient<Database>;

  const requests = await listFriendRequests(client);
  const partitioned = partitionFriendRequests(requests);
  assert.equal(partitioned.incoming.length, 1);
  assert.equal(partitioned.incoming[0].peerUsername, 'bob_ridge');
  assert.equal(partitioned.outgoing.length, 1);
  assert.equal(partitioned.outgoing[0].peerUsername, 'charlie_peak');

  const friends = await listFriends(client);
  assert.equal(friends.length, 1);
  assert.equal(friends[0].username, 'dana_creek');

  const removed = await removeFriend(client, 'user-4');
  assert.equal(removed, true);
});
