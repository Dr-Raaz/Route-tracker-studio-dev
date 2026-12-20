import test from 'node:test';
import assert from 'node:assert/strict';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../supabase/database.types';
import * as groupRideService from './groupRideService';
import {
  checkGroupUsernameAvailability,
  createGroupRide,
  getGroupRideLocations,
  inviteFriendsToGroupRide,
  previewGroupRideByCredentials,
  publishGroupRideLocation,
  removeGroupRideParticipant,
  requestJoinGroupRide,
  respondGroupRideFriendInvitation,
  respondGroupRideJoinRequest,
  toUserFacingGroupRideError,
  updateGroupRideJoiningSettings,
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

test('QR joining RPC helpers are completely removed from groupRideService', () => {
  const exportedNames = Object.keys(groupRideService);
  assert.equal(exportedNames.includes('previewGroupRideByQr'), false);
  assert.equal(exportedNames.includes('getGroupRideQrToken'), false);
  assert.equal(exportedNames.includes('regenerateGroupRideQrToken'), false);
  assert.equal(exportedNames.includes('revokeGroupRideQrToken'), false);
});

test('createGroupRide passes normalized credentials & joining flags and maps GroupRideSession without QR fields', async () => {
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
          allow_credential_joining: true,
          allow_friend_invitations: true,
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
    p_allow_credential_joining: true,
    p_allow_friend_invitations: true,
  });
  assert.equal(session.groupUsername, 'coastal_loop');
  assert.equal(session.hasPassword, true);
  assert.equal(session.allowCredentialJoining, true);
  assert.equal(session.allowFriendInvitations, true);
});

test('credential preview, join request, friend invitation, settings, and moderation RPCs send exact SQL contracts', async () => {
  const { client, calls } = createMockSupabaseClient((fn) => {
    switch (fn) {
      case 'check_group_username_availability':
        return { error: null, data: true };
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
              join_method: 'credentials',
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
      case 'update_group_ride_joining_settings':
        return {
          error: null,
          data: [
            {
              ride_id: 'ride-1',
              allow_credential_joining: true,
              allow_friend_invitations: false,
              event_id: 'evt-5',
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
              event_id: 'evt-6',
            },
          ],
        };
      default:
        return { error: new Error(`Unexpected RPC ${fn}`), data: null };
    }
  });

  assert.equal(await checkGroupUsernameAvailability(client, '@Coastal_Loop'), true);

  const credPreview = await previewGroupRideByCredentials(
    client,
    '@Coastal_Loop',
    'secret-password'
  );
  assert.equal(credPreview.groupUsername, 'coastal_loop');
  assert.equal(credPreview.allowCredentialJoining, true);

  const joinReq = await requestJoinGroupRide(client, {
    rideId: 'ride-1',
    joinMethod: 'credentials',
    secret: 'secret-password',
  });
  assert.equal(joinReq.outcome, 'created');
  assert.equal(joinReq.joinMethod, 'credentials');
  assert.equal(joinReq.eventId, 'evt-1');

  const approveRes = await respondGroupRideJoinRequest(client, 'req-1', 'approve');
  assert.equal(approveRes.status, 'approved');

  const invites = await inviteFriendsToGroupRide(client, 'ride-1', ['friend-1']);
  assert.equal(invites.length, 1);
  assert.equal(invites[0].invitationId, 'inv-1');

  const invResp = await respondGroupRideFriendInvitation(client, 'inv-1', 'accept');
  assert.equal(invResp.status, 'accepted');

  const settingsRes = await updateGroupRideJoiningSettings(client, {
    rideId: 'ride-1',
    allowCredentialJoining: true,
    allowFriendInvitations: false,
  });
  assert.equal(settingsRes.allowCredentialJoining, true);
  assert.equal(settingsRes.allowFriendInvitations, false);

  const removed = await removeGroupRideParticipant(client, 'ride-1', 'rider-9');
  assert.equal(removed.removedUserId, 'rider-9');

  assert.equal(calls.length, 8);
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

test('empty RPC results for previewGroupRideByCredentials and requestJoinGroupRide throw invalid-credentials errors and never succeed', async () => {
  const { client } = createMockSupabaseClient(() => ({ error: null, data: [] }));

  await assert.rejects(
    () => previewGroupRideByCredentials(client, 'coastal_loop', 'wrong-pass'),
    (err: unknown) =>
      err instanceof Error &&
      err.message === 'Invalid Group Username or Group Password.'
  );

  await assert.rejects(
    () =>
      requestJoinGroupRide(client, {
        rideId: 'ride-1',
        joinMethod: 'credentials',
        secret: 'wrong-pass',
      }),
    (err: unknown) =>
      err instanceof Error &&
      err.message.includes('Invalid Group Username or Group Password')
  );
});

test('P0429 rate-limit errors from credential RPCs surface clear wait/retry messages', async () => {
  const { client } = createMockSupabaseClient(() => ({
    error: {
      code: 'P0429',
      message:
        'Too many failed Group Ride joining attempts. Please wait a few minutes before trying again.',
    },
    data: null,
  }));

  await assert.rejects(
    () => previewGroupRideByCredentials(client, 'coastal_loop', 'secret-password'),
    (err: unknown) =>
      toUserFacingGroupRideError(err).includes('Too many failed Group Ride joining attempts')
  );

  await assert.rejects(
    () =>
      requestJoinGroupRide(client, {
        rideId: 'ride-1',
        joinMethod: 'credentials',
        secret: 'secret-password',
      }),
    (err: unknown) =>
      toUserFacingGroupRideError(err).includes('Too many failed Group Ride joining attempts')
  );

  assert.equal(
    toUserFacingGroupRideError({ code: 'P0429', message: '' }),
    'Too many Group Ride attempts. Please wait a few minutes before trying again.'
  );
});

test('publishGroupRideLocation and getGroupRideLocations call exact Supabase RPC contracts', async () => {
  const { client, calls } = createMockSupabaseClient((fn) => {
    if (fn === 'publish_group_ride_location') {
      return { data: '2026-12-20T12:00:01.000Z', error: null };
    }
    if (fn === 'get_group_ride_locations') {
      return {
        data: [
          {
            user_id: 'rider-1',
            latitude: 37.7749,
            longitude: -122.4194,
            accuracy_m: 8.5,
            heading: 90,
            speed: 12,
            captured_at: '2026-12-20T12:00:00.000Z',
            updated_at: '2026-12-20T12:00:01.000Z',
            server_now: '2026-12-20T12:00:02.000Z',
          },
        ],
        error: null,
      };
    }
    return { data: null, error: new Error(`Unexpected RPC ${fn}`) };
  });

  const publishedAt = await publishGroupRideLocation(client, {
    rideId: 'ride-42',
    latitude: 37.7749,
    longitude: -122.4194,
    accuracyMeters: 8.5,
    headingDegrees: 90,
    speedMps: 12,
    capturedAtIso: '2026-12-20T12:00:00.000Z',
  });
  assert.equal(publishedAt, '2026-12-20T12:00:01.000Z');
  assert.deepEqual(calls[0], {
    fn: 'publish_group_ride_location',
    args: {
      p_ride_id: 'ride-42',
      p_latitude: 37.7749,
      p_longitude: -122.4194,
      p_accuracy_m: 8.5,
      p_heading: 90,
      p_speed: 12,
      p_captured_at: '2026-12-20T12:00:00.000Z',
    },
  });

  const rows = await getGroupRideLocations(client, 'ride-42');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].user_id, 'rider-1');
  assert.deepEqual(calls[1], {
    fn: 'get_group_ride_locations',
    args: { p_ride_id: 'ride-42' },
  });
});

