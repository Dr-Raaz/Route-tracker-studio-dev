import test from 'node:test';
import assert from 'node:assert/strict';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../supabase/database.types';
import {
  checkGroupUsernameAvailability,
  createGroupRide,
  inviteFriendsToGroupRide,
  previewGroupRideByCredentials,
  previewGroupRideByQr,
  regenerateGroupRideQrToken,
  removeGroupRideParticipant,
  requestJoinGroupRide,
  respondGroupRideFriendInvitation,
  respondGroupRideJoinRequest,
  revokeGroupRideQrToken,
  toUserFacingGroupRideError,
} from './groupRideService';

interface RpcCallRecord {
  fn: string;
  args: unknown;
}

function createMockSupabaseClient(
  handler: (fn: string, args: unknown) => { data: unknown; error: unknown }
): { client: SupabaseClient<Database>; calls: RpcCallRecord[] } {
  const calls: RpcCallRecord[] = [];
  const client = {
    rpc(fn: string, args?: unknown) {
      calls.push({ fn, args });
      return Promise.resolve(handler(fn, args));
    },
  } as unknown as SupabaseClient<Database>;
  return { client, calls };
}

test('createGroupRide passes normalized credentials & joining flags and maps GroupRideSession', async () => {
  const { client, calls } = createMockSupabaseClient((fn) => {
    assert.equal(fn, 'create_group_ride');
    return {
      error: null,
      data: [
        {
          ride_id: 'ride-1',
          name: 'Coastal Loop',
          destination: 'Bodega Head',
          description: null,
          transport_category: 'motorcycle',
          status: 'lobby',
          joining_policy: 'restricted',
          max_participants: 20,
          owner_user_id: 'leader-1',
          leader_user_id: 'leader-1',
          sweep_user_id: null,
          group_username: 'coastal_loop',
          has_password: true,
          allow_qr_joining: true,
          allow_credential_joining: true,
          allow_friend_invitations: true,
          qr_active: true,
          qr_token_version: 1,
          pending_join_request_count: 0,
          pending_friend_invite_count: 0,
          created_at: '2026-12-18T10:00:00Z',
          started_at: null,
          ended_at: null,
          updated_at: '2026-12-18T10:00:00Z',
          participants: [
            {
              user_id: 'leader-1',
              username: 'alex',
              display_name: 'Alex',
              role: 'leader',
              transport_category: 'motorcycle',
              readiness: 'ready',
            },
          ],
          events: [],
        },
      ],
    };
  });

  const session = await createGroupRide(
    client,
    {
      name: '  Coastal Loop  ',
      destination: 'Bodega Head',
      description: '',
      transportCategory: 'motorcycle',
      groupUsername: '@Coastal_Loop',
      groupPassword: 'secret-password',
      allowQrJoining: true,
      allowCredentialJoining: true,
      allowFriendInvitations: true,
    },
    'leader-1'
  );

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, {
    p_name: 'Coastal Loop',
    p_transport_category: 'motorcycle',
    p_destination: 'Bodega Head',
    p_description: null,
    p_group_username: 'coastal_loop',
    p_group_password: 'secret-password',
    p_allow_qr_joining: true,
    p_allow_credential_joining: true,
    p_allow_friend_invitations: true,
  });
  assert.equal(session.groupUsername, 'coastal_loop');
  assert.equal(session.hasPassword, true);
  assert.equal(session.qrActive, true);
  assert.equal(session.qrTokenVersion, 1);
});

test('QR preview, credential preview, join request, friend invitation, and moderation RPCs send exact SQL contracts', async () => {
  const { client, calls } = createMockSupabaseClient((fn) => {
    switch (fn) {
      case 'check_group_username_availability':
        return { error: null, data: true };
      case 'preview_group_ride_by_qr':
      case 'preview_group_ride_by_credentials':
        return {
          error: null,
          data: [
            {
              ride_id: 'ride-1',
              name: 'Coastal Loop',
              destination: 'Bodega Head',
              transport_category: 'motorcycle',
              status: 'lobby',
              group_username: 'coastal_loop',
              leader_display_name: 'Alex',
              leader_username: 'alex',
              participant_count: 3,
              max_participants: 20,
              caller_membership_status: null,
              existing_request_status: null,
              allow_qr_joining: true,
              allow_credential_joining: true,
            },
          ],
        };
      case 'request_join_group_ride':
        return {
          error: null,
          data: [
            {
              request_id: 'req-1',
              ride_id: 'ride-1',
              status: 'pending',
              join_method: 'qr',
              outcome: 'created',
              event_id: 'evt-1',
              created_at: '2026-12-18T10:05:00Z',
            },
          ],
        };
      case 'respond_group_ride_join_request':
        return {
          error: null,
          data: [
            {
              request_id: 'req-1',
              ride_id: 'ride-1',
              status: 'approved',
              reviewed_at: '2026-12-18T10:06:00Z',
              event_id: 'evt-2',
            },
          ],
        };
      case 'invite_friends_to_group_ride':
        return {
          error: null,
          data: [
            {
              invitation_id: 'inv-1',
              ride_id: 'ride-1',
              invited_user_id: 'friend-1',
              status: 'pending',
              outcome: 'created',
              event_id: 'evt-3',
            },
          ],
        };
      case 'respond_group_ride_friend_invitation':
        return {
          error: null,
          data: [
            {
              invitation_id: 'inv-1',
              ride_id: 'ride-1',
              status: 'accepted',
              responded_at: '2026-12-18T10:07:00Z',
              event_id: 'evt-4',
            },
          ],
        };
      case 'regenerate_group_ride_qr_token':
        return {
          error: null,
          data: [
            {
              ride_id: 'ride-1',
              qr_token: 'grq_rotated_token_123456',
              qr_token_version: 2,
              updated_at: '2026-12-18T10:08:00Z',
              event_id: 'evt-5',
            },
          ],
        };
      case 'revoke_group_ride_qr_token':
        return {
          error: null,
          data: [
            {
              ride_id: 'ride-1',
              qr_active: false,
              revoked_at: '2026-12-18T10:09:00Z',
              event_id: 'evt-6',
            },
          ],
        };
      case 'remove_group_ride_participant':
        return {
          error: null,
          data: [
            {
              ride_id: 'ride-1',
              removed_user_id: 'rider-9',
              event_id: 'evt-7',
            },
          ],
        };
      default:
        return { error: new Error(`Unexpected RPC ${fn}`), data: null };
    }
  });

  assert.equal(await checkGroupUsernameAvailability(client, '@Coastal_Loop'), true);

  const qrPreview = await previewGroupRideByQr(client, 'grq_initial_token_123456');
  assert.equal(qrPreview.rideId, 'ride-1');

  const credPreview = await previewGroupRideByCredentials(
    client,
    '@Coastal_Loop',
    'secret-password'
  );
  assert.equal(credPreview.groupUsername, 'coastal_loop');

  const joinReq = await requestJoinGroupRide(client, {
    rideId: 'ride-1',
    joinMethod: 'qr',
    secret: 'grq_initial_token_123456',
  });
  assert.equal(joinReq.outcome, 'created');
  assert.equal(joinReq.eventId, 'evt-1');

  const approveRes = await respondGroupRideJoinRequest(client, 'req-1', 'approve');
  assert.equal(approveRes.status, 'approved');

  const invites = await inviteFriendsToGroupRide(client, 'ride-1', ['friend-1']);
  assert.equal(invites.length, 1);
  assert.equal(invites[0].invitationId, 'inv-1');

  const invResp = await respondGroupRideFriendInvitation(client, 'inv-1', 'accept');
  assert.equal(invResp.status, 'accepted');

  const minted = await regenerateGroupRideQrToken(client, 'ride-1');
  assert.equal(minted.qrToken, 'grq_rotated_token_123456');
  assert.equal(minted.qrTokenVersion, 2);

  const revoked = await revokeGroupRideQrToken(client, 'ride-1');
  assert.equal(revoked.qrActive, false);

  const removed = await removeGroupRideParticipant(client, 'ride-1', 'rider-9');
  assert.equal(removed.removedUserId, 'rider-9');

  assert.equal(calls.length, 10);
});

test('toUserFacingGroupRideError distinguishes 23505 Group Username conflicts from duplicate participants', () => {
  const usernameConflict = toUserFacingGroupRideError({
    code: '23505',
    message: 'That Group Username is already in use by an active Group Ride.',
  });
  assert.equal(
    usernameConflict,
    'That Group Username is already in use by an active Group Ride.'
  );

  const participantConflict = toUserFacingGroupRideError({
    code: '23505',
    message: 'duplicate key value violates unique constraint "idx_grp_unique"',
  });
  assert.equal(
    participantConflict,
    'You are already an active participant in this Group Ride.'
  );
});
