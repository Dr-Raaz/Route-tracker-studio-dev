import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../supabase/database.types';
import {
  createGroupRide,
  endGroupRide,
  getGroupRideDetails,
  leaveGroupRide,
  listMyGroupRides,
  setGroupRideReadiness,
  startGroupRide,
  toUserFacingGroupRideError,
  updateGroupRideRoles,
} from './groupRideService';
import * as groupRideServiceModule from './groupRideService';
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
    joining_policy: 'restricted',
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
    toUserFacingGroupRideError({ code: '42501', message: 'Only the Group Ride leader can start this ride.' }),
    /leader/i
  );
  assert.match(
    toUserFacingGroupRideError({ code: '23505', message: 'duplicate key' }),
    /already an active participant/i
  );
  assert.match(
    toUserFacingGroupRideError({ code: 'P0002', message: 'Ride not found' }),
    /Group Ride could not be found/i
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

test('invitation RPC wrappers and QR/link artifacts are completely removed', () => {
  const exportedKeys = Object.keys(groupRideServiceModule);
  assert.equal(exportedKeys.includes('createGroupRideInvitation'), false);
  assert.equal(exportedKeys.includes('listGroupRideInvitations'), false);
  assert.equal(exportedKeys.includes('revokeGroupRideInvitation'), false);
  assert.equal(exportedKeys.includes('redeemGroupRideInvitation'), false);

  assert.equal(
    fs.existsSync(path.join(process.cwd(), 'src/services/groupRide/groupRideInviteLinks.ts')),
    false
  );

  const pkgJson = JSON.parse(
    fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')
  ) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
  assert.equal(pkgJson.dependencies?.qrcode, undefined);
  assert.equal(pkgJson.dependencies?.['@types/qrcode'], undefined);

  const manifest = fs.readFileSync(
    path.join(process.cwd(), 'android/app/src/main/AndroidManifest.xml'),
    'utf8'
  );
  assert.doesNotMatch(manifest, /android:host="group-ride"/);
  assert.match(manifest, /android\.permission\.CAMERA/);
});

test('groupRideService RPC wrappers serialize parameters and map typed results accurately', async () => {
  const { client, calls } = createFakeSupabaseClient((fn) => {
    switch (fn) {
      case 'create_group_ride':
      case 'list_my_group_rides':
      case 'get_group_ride_details':
        return { data: [sampleRideRow()], error: null };
      case 'set_group_ride_readiness':
        return { data: true, error: null };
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
  assert.equal(created.joiningPolicy, 'restricted');
  assert.equal(created.isServerBacked, true);
  assert.equal(created.participants[0]?.isCurrentUser, true);

  const rides = await listMyGroupRides(client, 'user-1');
  assert.equal(rides.length, 1);

  const details = await getGroupRideDetails(client, 'ride-1111', 'user-1');
  assert.equal(details?.id, 'ride-1111');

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

  assert.equal(calls.length, 8);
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

test('realtime invalidation and push destination helpers handle Group Ride lifecycle events and drop obsolete invite signals', () => {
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

  assert.equal(
    parseGroupRideInvalidationPayload({ kind: 'invitation_updated', ride_id: 'ride-1111' }),
    null
  );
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
    null
  );
  assert.equal(getAndroidPushNotificationDestination({ type: 'friend_request' }), 'friends');
  assert.equal(getAndroidPushNotificationDestination({ type: 'chat_message' }), 'chat');
  assert.equal(getAndroidPushNotificationDestination({ type: 'live_share_family' }), 'family');
});
