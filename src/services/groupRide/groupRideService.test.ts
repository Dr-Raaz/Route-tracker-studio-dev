import test from 'node:test';
import assert from 'node:assert/strict';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../supabase/database.types';
import {
  buildGroupRideInviteUrl,
  generateGroupRideInviteQrDataUrl,
} from './groupRideInviteLinks';
import {
  createGroupRide,
  createGroupRideInvitation,
  endGroupRide,
  leaveGroupRide,
  listGroupRideInvitations,
  listMyGroupRides,
  redeemGroupRideInvitation,
  revokeGroupRideInvitation,
  setGroupRideReadiness,
  startGroupRide,
  toUserFacingGroupRideError,
  updateGroupRideRoles,
} from './groupRideService';
import { parseGroupRideInvalidationPayload } from '../realtime/userRealtimeChannel';
import { getAndroidPushNotificationDestination } from '../notifications/notificationNavigation';

interface RpcCallRecord {
  fn: string;
  args: Record<string, unknown> | undefined;
}

function createFakeSupabaseClient(
  handler: (fn: string, args: Record<string, unknown> | undefined) => { data: unknown; error: unknown }
): { client: SupabaseClient<Database>; calls: RpcCallRecord[] } {
  const calls: RpcCallRecord[] = [];
  const client = {
    rpc: async (fn: string, args?: Record<string, unknown>) => {
      calls.push({ fn, args });
      return handler(fn, args);
    },
  } as unknown as SupabaseClient<Database>;
  return { client, calls };
}

function sampleRideRow(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    ride_id: 'ride-1111',
    name: 'Morning Ridge Ride',
    destination: 'Summit Cafe',
    description: 'Easy cruise',
    transport_category: 'motorcycle',
    status: 'lobby',
    joining_policy: 'invitation-only',
    max_participants: 20,
    owner_user_id: 'user-1',
    leader_user_id: 'user-1',
    sweep_user_id: null,
    created_at: '2026-12-17T08:00:00.000Z',
    started_at: null,
    ended_at: null,
    updated_at: '2026-12-17T08:00:00.000Z',
    participants: [
      {
        user_id: 'user-1',
        display_name: 'Alex',
        username: 'alex_r',
        role: 'leader',
        transport_category: 'motorcycle',
        readiness: 'ready',
        joined_at: '2026-12-17T08:00:00.000Z',
      },
    ],
    events: [],
    ...overrides,
  };
}

test('toUserFacingGroupRideError maps SQL and PostgREST error codes to clear, honest messages', () => {
  assert.match(
    toUserFacingGroupRideError({
      code: '42501',
      message: 'Access denied: Group Rides cannot be joined with a bare ride ID.',
    }),
    /bare ride ID/i
  );
  assert.match(
    toUserFacingGroupRideError({ code: '42501', message: 'Only the Group Ride leader can invite.' }),
    /leader/i
  );
  assert.match(
    toUserFacingGroupRideError({ code: '23505', message: 'duplicate key' }),
    /already an active participant/i
  );
  assert.match(
    toUserFacingGroupRideError({ code: 'P0002', message: 'Invitation not found' }),
    /invitation/i
  );
  assert.match(
    toUserFacingGroupRideError({ code: 'P0001', message: 'This Group Ride has reached its 20-rider limit.' }),
    /20-rider limit/
  );
  assert.match(
    toUserFacingGroupRideError({ code: '42883', message: 'function not found' }),
    /migration/i
  );
  assert.match(
    toUserFacingGroupRideError({ code: 'BAD_JWT', status: 401 }),
    /session has expired/i
  );
  assert.match(
    toUserFacingGroupRideError({ status: 500 }),
    /temporarily unavailable/i
  );
});

test('buildGroupRideInviteUrl uses configured public URL, runtime web origin, or ChaTrack Android custom scheme without inventing domains', () => {
  assert.equal(
    buildGroupRideInviteUrl('gri_token123', {
      publicAppUrl: 'https://track.example.org/',
      windowOrigin: 'https://other.example',
      isNativePlatform: false,
    }),
    'https://track.example.org/?grInvite=gri_token123'
  );

  assert.equal(
    buildGroupRideInviteUrl('gri_token123', {
      windowOrigin: 'https://localhost:3000',
      isNativePlatform: false,
    }),
    'https://localhost:3000/?grInvite=gri_token123'
  );

  assert.equal(
    buildGroupRideInviteUrl('GRP-84K2-91MZ-7X3Q', {
      windowOrigin: 'https://localhost:3000',
      isNativePlatform: true,
    }),
    'com.wayline.gps://group-ride/join?grInvite=GRP-84K2-91MZ-7X3Q'
  );
});

test('generateGroupRideInviteQrDataUrl generates a valid PNG data URI', async () => {
  const dataUrl = await generateGroupRideInviteQrDataUrl(
    'com.wayline.gps://group-ride/join?grInvite=gri_test_token_1234567890'
  );
  assert.match(dataUrl, /^data:image\/png;base64,[A-Za-z0-9+/=]+$/);
});

test('groupRideService RPC wrappers serialize parameters and map typed results accurately', async () => {
  const { client, calls } = createFakeSupabaseClient((fn) => {
    switch (fn) {
      case 'create_group_ride':
        return { data: [sampleRideRow()], error: null };
      case 'list_my_group_rides':
        return { data: [sampleRideRow()], error: null };
      case 'create_group_ride_invitation':
        return {
          data: [
            {
              invitation_id: 'inv-1',
              ride_id: 'ride-1111',
              invite_token: 'gri_AbCdEfGhIjKlMnOpQrStUvWxYz1234',
              invite_code: 'GRP-84K2-91MZ-7X3Q',
              code_hint: 'GRP-...-7X3Q',
              label: null,
              max_uses: 20,
              status: 'active',
              expires_at: '2026-12-18T08:00:00.000Z',
              created_at: '2026-12-17T08:00:00.000Z',
            },
          ],
          error: null,
        };
      case 'list_group_ride_invitations':
        return {
          data: [
            {
              invitation_id: 'inv-1',
              ride_id: 'ride-1111',
              code_hint: 'GRP-...-7X3Q',
              label: null,
              max_uses: 20,
              use_count: 1,
              status: 'active',
              expires_at: '2026-12-18T08:00:00.000Z',
              revoked_at: null,
              created_at: '2026-12-17T08:00:00.000Z',
            },
          ],
          error: null,
        };
      case 'revoke_group_ride_invitation':
      case 'set_group_ride_readiness':
        return { data: true, error: null };
      case 'redeem_group_ride_invitation':
        return {
          data: [{ ...sampleRideRow(), joined_event_id: 'evt-join-1' }],
          error: null,
        };
      case 'start_group_ride':
        return {
          data: [
            {
              ride_id: 'ride-1111',
              status: 'active',
              started_at: '2026-12-17T08:10:00.000Z',
              event_id: 'evt-start-1',
            },
          ],
          error: null,
        };
      case 'end_group_ride':
        return {
          data: [
            {
              ride_id: 'ride-1111',
              status: 'completed',
              ended_at: '2026-12-17T09:00:00.000Z',
              event_id: 'evt-end-1',
            },
          ],
          error: null,
        };
      case 'leave_group_ride':
        return {
          data: [
            {
              ride_id: 'ride-1111',
              ride_status: 'cancelled',
              left_at: '2026-12-17T08:15:00.000Z',
              event_id: 'evt-left-1',
            },
          ],
          error: null,
        };
      case 'update_group_ride_roles':
        return {
          data: [
            {
              ride_id: 'ride-1111',
              leader_user_id: 'user-2',
              sweep_user_id: null,
              latest_event_id: 'evt-role-1',
            },
          ],
          error: null,
        };
      default:
        throw new Error(`Unexpected RPC ${fn}`);
    }
  });

  const created = await createGroupRide(
    client,
    {
      name: '  Morning Ridge Ride  ',
      destination: '  Summit Cafe  ',
      description: ' ',
      transportCategory: 'motorcycle',
    },
    'user-1'
  );
  assert.equal(created.id, 'ride-1111');
  assert.equal(created.isServerBacked, true);
  assert.equal(created.participants[0]?.isCurrentUser, true);

  const rides = await listMyGroupRides(client, 'user-1');
  assert.equal(rides.length, 1);

  const issued = await createGroupRideInvitation(client, {
    rideId: 'ride-1111',
    expiresInHours: 12,
    maxUses: 8,
  });
  assert.equal(issued.invitationId, 'inv-1');
  assert.equal(issued.inviteCode, 'GRP-84K2-91MZ-7X3Q');
  assert.match(issued.qrDataUrl, /^data:image\/png;base64,/);

  const invList = await listGroupRideInvitations(client, 'ride-1111');
  assert.equal(invList[0]?.codeHint, 'GRP-...-7X3Q');

  assert.equal(await revokeGroupRideInvitation(client, 'inv-1'), true);

  const redeemed = await redeemGroupRideInvitation(client, ' GRP-84K2-91MZ-7X3Q ', 'user-1');
  assert.equal(redeemed.joinedEventId, 'evt-join-1');
  assert.equal(redeemed.ride.id, 'ride-1111');

  const started = await startGroupRide(client, 'ride-1111');
  assert.equal(started.status, 'active');
  assert.equal(started.eventId, 'evt-start-1');

  const roles = await updateGroupRideRoles(client, {
    rideId: 'ride-1111',
    newLeaderUserId: 'user-2',
    clearSweep: true,
  });
  assert.equal(roles.leaderUserId, 'user-2');
  assert.equal(roles.latestEventId, 'evt-role-1');

  assert.equal(await setGroupRideReadiness(client, 'ride-1111', 'ready'), true);

  const ended = await endGroupRide(client, 'ride-1111');
  assert.equal(ended.status, 'completed');

  const left = await leaveGroupRide(client, 'ride-1111');
  assert.equal(left.rideStatus, 'cancelled');

  assert.equal(calls.length, 11);
  assert.deepEqual(calls[0], {
    fn: 'create_group_ride',
    args: {
      p_name: 'Morning Ridge Ride',
      p_transport_category: 'motorcycle',
      p_destination: 'Summit Cafe',
      p_description: null,
    },
  });
});

test('realtime invalidation and push destination helpers handle Group Ride events cleanly', () => {
  const parsed = parseGroupRideInvalidationPayload({
    kind: 'role_updated',
    ride_id: 'ride-1111',
  });
  assert.deepEqual(parsed, {
    kind: 'role_updated',
    rideId: 'ride-1111',
  });

  const wrapped = parseGroupRideInvalidationPayload({
    payload: {
      kind: 'participant_joined',
      ride_id: 'ride-2222',
    },
  });
  assert.deepEqual(wrapped, {
    kind: 'participant_joined',
    rideId: 'ride-2222',
  });

  assert.equal(parseGroupRideInvalidationPayload({ kind: 'unknown', ride_id: 'ride-1111' }), null);
  assert.equal(parseGroupRideInvalidationPayload({ kind: 'ride_updated', ride_id: '' }), null);

  assert.equal(
    getAndroidPushNotificationDestination({
      type: 'group_ride_update',
      groupRideId: 'ride-1111',
    }),
    'group-ride'
  );
  assert.equal(
    getAndroidPushNotificationDestination({
      type: 'group_ride_invite',
    }),
    'group-ride'
  );
});
