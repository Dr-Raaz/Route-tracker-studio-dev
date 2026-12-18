import test from 'node:test';
import assert from 'node:assert/strict';
import type { AuthState } from '../../services/auth/authState';
import {
  GROUP_RIDE_MAX_PARTICIPANTS,
  GROUP_RIDE_TRANSPORT_OPTIONS,
  type GroupRideParticipant,
} from './groupRideTypes';
import {
  canManageLobby,
  createDraftGroupRideLobby,
  enforceLobbyParticipantCap,
  isUserLeader,
  normalizeGroupUsername,
  resolveCurrentRiderIdentity,
  resolveDiscoverBackAction,
  resolveLobbyCapacitySummary,
  validateCreateRideInput,
  validateGroupPassword,
  validateGroupUsername,
} from './groupRideLogic';
import * as groupRideLogicModule from './groupRideLogic';
import {
  GROUP_RIDE_LOCAL_STORE_NAMESPACE,
  toCompletedGroupRidePresentation,
} from './groupRideStorageBoundary';

const signedInAuth: AuthState = {
  phase: 'authenticated',
  userId: 'user-leader-1',
  email: 'rider@example.com',
  error: null,
  profile: {
    user_id: 'user-leader-1',
    username: 'alex_rider',
    display_name: 'Alex Rider',
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
  },
};

const signedOutAuth: AuthState = {
  phase: 'signed-out',
  userId: null,
  email: null,
  error: null,
  profile: null,
};

test('Create Ride validation requires ride name and preserves transport categories, optional fields, restricted policy, and 20-rider cap', () => {
  const emptyResult = validateCreateRideInput({
    name: '   ',
    destination: '',
    description: '',
    transportCategory: 'motorcycle',
  });
  assert.equal(emptyResult.valid, false);
  assert.ok(emptyResult.errors.name);

  const shortResult = validateCreateRideInput({
    name: 'ab',
    destination: '',
    description: '',
    transportCategory: 'car',
  });
  assert.equal(shortResult.valid, false);
  assert.ok(shortResult.errors.name);

  assert.deepEqual(
    GROUP_RIDE_TRANSPORT_OPTIONS.map((opt) => opt.id),
    ['motorcycle', 'car', 'bicycle', 'walking']
  );

  for (const option of GROUP_RIDE_TRANSPORT_OPTIONS) {
    const ok = validateCreateRideInput({
      name: `Weekend ${option.label} Run`,
      destination: '  Coastline Vista  ',
      description: '  Meet at 08:00  ',
      transportCategory: option.id,
      allowCredentialJoining: false,
    });
    assert.equal(ok.valid, true);
    assert.equal(ok.sanitized.transportCategory, option.id);
    assert.equal(ok.sanitized.destination, 'Coastline Vista');
    assert.equal(ok.sanitized.description, 'Meet at 08:00');
    assert.equal(ok.sanitized.maxParticipants, 20);
    assert.equal(ok.sanitized.joiningPolicy, 'restricted');
  }
});

test('Group Username and Password normalization and credential joining validation enforce SQL parity', () => {
  assert.equal(normalizeGroupUsername('  @Coast_Loop_1  '), 'coast_loop_1');
  assert.equal(validateGroupUsername('ab'), 'Group Username must be 3 to 32 letters, numbers, or underscores.');
  assert.equal(validateGroupUsername('@valid_crew_2026'), null);

  assert.ok(validateGroupPassword('short').passwordError);
  assert.ok(validateGroupPassword('secret12', 'secret99').confirmError);
  assert.deepEqual(validateGroupPassword('secret12', 'secret12'), {});

  const missingCreds = validateCreateRideInput({
    name: 'Sierra Pass Convoy',
    destination: '',
    description: '',
    transportCategory: 'motorcycle',
    allowCredentialJoining: true,
    groupUsername: 'ab',
    groupPassword: '123',
    confirmGroupPassword: '456',
  });
  assert.equal(missingCreds.valid, false);
  assert.ok(missingCreds.errors.groupUsername);
  assert.ok(missingCreds.errors.groupPassword);
  assert.ok(missingCreds.errors.confirmGroupPassword);

  const validCreds = validateCreateRideInput({
    name: 'Sierra Pass Convoy',
    destination: 'Sonora Pass',
    description: '',
    transportCategory: 'motorcycle',
    allowQrJoining: true,
    allowCredentialJoining: true,
    allowFriendInvitations: true,
    groupUsername: '@Sierra_Pass_9',
    groupPassword: 'ridepassword9',
    confirmGroupPassword: 'ridepassword9',
  });
  assert.equal(validCreds.valid, true);
  assert.equal(validCreds.sanitized.groupUsername, 'sierra_pass_9');
  assert.equal(validCreds.sanitized.groupPassword, 'ridepassword9');
  assert.equal(validCreds.sanitized.allowQrJoining, true);
  assert.equal(validCreds.sanitized.allowCredentialJoining, true);
  assert.equal(validCreds.sanitized.allowFriendInvitations, true);
});

test('createDraftGroupRideLobby assigns creator automatically as leader without fake participants or server claim', () => {
  const lobby = createDraftGroupRideLobby(
    {
      name: 'Ridge Trail Convoy',
      destination: '',
      description: '',
      transportCategory: 'bicycle',
      allowCredentialJoining: false,
    },
    signedInAuth,
    '2026-12-17T08:00:00.000Z'
  );

  assert.equal(lobby.isServerBacked, false);
  assert.equal(lobby.joiningPolicy, 'restricted');
  assert.equal(lobby.maxParticipants, GROUP_RIDE_MAX_PARTICIPANTS);
  assert.equal(lobby.leaderUserId, 'user-leader-1');
  assert.equal(lobby.sweepUserId, null);
  assert.equal(lobby.participants.length, 1);
  assert.equal(lobby.participants[0].userId, 'user-leader-1');
  assert.equal(lobby.participants[0].displayName, 'Alex Rider');
  assert.equal(lobby.participants[0].role, 'leader');
  assert.equal(lobby.participants[0].transportCategory, 'bicycle');
  assert.equal(lobby.participants[0].isCurrentUser, true);

  assert.equal(isUserLeader(lobby, 'user-leader-1'), true);
  assert.equal(canManageLobby(lobby, 'user-leader-1'), true);
  assert.equal(isUserLeader(lobby, 'other-rider-2'), false);
  assert.equal(canManageLobby(lobby, 'other-rider-2'), false);
  assert.equal(canManageLobby(lobby, null), false);

  const fallbackIdentity = resolveCurrentRiderIdentity(signedOutAuth);
  assert.equal(fallbackIdentity.userId, 'signed-out-rider');
});

test('enforceLobbyParticipantCap and resolveLobbyCapacitySummary strictly cap lobbies at 20 riders', () => {
  const oversized: GroupRideParticipant[] = Array.from({ length: 26 }, (_, idx) => ({
    userId: `rider-${idx + 1}`,
    displayName: `Rider ${idx + 1}`,
    username: `rider_${idx + 1}`,
    role: idx === 0 ? 'leader' : 'rider',
    transportCategory: 'car',
    readiness: 'ready',
    isCurrentUser: idx === 0,
  }));

  const capped = enforceLobbyParticipantCap(oversized, 50);
  assert.equal(capped.length, 20);
  assert.equal(capped[0].userId, 'rider-1');
  assert.equal(capped[19].userId, 'rider-20');

  const summary = resolveLobbyCapacitySummary(26, 50);
  assert.equal(summary.currentCount, 20);
  assert.equal(summary.maxCount, 20);
  assert.equal(summary.remainingSpots, 0);
  assert.equal(summary.isFull, true);
  assert.equal(summary.label, '20 / 20 riders');
});

test('invitation-link parsing and invitation validation helpers are completely removed from groupRideLogic', () => {
  const moduleKeys = Object.keys(groupRideLogicModule);
  assert.equal(moduleKeys.includes('extractTokenFromInviteUrl'), false);
  assert.equal(moduleKeys.includes('parseIncomingGroupRideInviteUrl'), false);
  assert.equal(moduleKeys.includes('validateJoinRideInvitation'), false);
});

test('resolveDiscoverBackAction maps every Group Ride screen step cleanly including local history details without touching live tracking', () => {
  assert.equal(resolveDiscoverBackAction('group-ride-live', 'group-ride-lobby'), 'group-ride-lobby');
  assert.equal(resolveDiscoverBackAction('group-ride-live', 'group-ride'), 'group-ride');
  assert.equal(resolveDiscoverBackAction('group-ride-lobby'), 'group-ride');
  assert.equal(resolveDiscoverBackAction('group-ride-create'), 'group-ride');
  assert.equal(resolveDiscoverBackAction('group-ride-join'), 'group-ride');
  assert.equal(resolveDiscoverBackAction('group-ride-history-details'), 'group-ride');
  assert.equal(resolveDiscoverBackAction('group-ride'), 'discover');
  assert.equal(resolveDiscoverBackAction('discover'), null);
  assert.equal(resolveDiscoverBackAction('live'), null);
});

test('Group Ride local storage boundary uses isolated namespace and maps completed ride summaries without touching solo Journeys', () => {
  assert.equal(GROUP_RIDE_LOCAL_STORE_NAMESPACE, 'chatrack:group-ride-local:v1');

  const presentation = toCompletedGroupRidePresentation({
    id: 'completed-ride-1',
    name: 'Coastal Dawn Run',
    destination: 'Lighthouse Point',
    transportCategory: 'motorcycle',
    startedAtIso: '2026-12-10T06:00:00.000Z',
    endedAtIso: '2026-12-10T08:15:00.000Z',
    participantCount: 6,
    distanceMeters: 84200,
    durationMs: 8100000,
    routeCoordinates: [
      [-122.4194, 37.7749],
      [-122.4294, 37.7849],
    ],
  });

  assert.equal(presentation.id, 'completed-ride-1');
  assert.equal(presentation.title, 'Coastal Dawn Run');
  assert.equal(presentation.subtitle, 'Lighthouse Point · 6 riders');
  assert.equal(presentation.hasSavedRoute, true);
});
