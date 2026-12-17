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
  resolveCurrentRiderIdentity,
  resolveDiscoverBackAction,
  resolveLobbyCapacitySummary,
  validateCreateRideInput,
  validateJoinRideInvitation,
} from './groupRideLogic';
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

test('Create Ride validation requires ride name and preserves transport categories, optional fields, and 20-rider cap', () => {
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
    });
    assert.equal(ok.valid, true);
    assert.equal(ok.sanitized.transportCategory, option.id);
    assert.equal(ok.sanitized.destination, 'Coastline Vista');
    assert.equal(ok.sanitized.description, 'Meet at 08:00');
    assert.equal(ok.sanitized.maxParticipants, 20);
    assert.equal(ok.sanitized.joiningPolicy, 'invitation-only');
  }
});

test('createDraftGroupRideLobby assigns creator automatically as leader without fake participants or server claim', () => {
  const lobby = createDraftGroupRideLobby(
    {
      name: 'Ridge Trail Convoy',
      destination: '',
      description: '',
      transportCategory: 'bicycle',
    },
    signedInAuth,
    '2026-12-17T08:00:00.000Z'
  );

  assert.equal(lobby.isServerBacked, false);
  assert.equal(lobby.joiningPolicy, 'invitation-only');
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

test('validateJoinRideInvitation enforces invitation-only rules, rejects bare ride IDs, and returns ready tokens for backend redemption', () => {
  const emptyCode = validateJoinRideInvitation({
    mode: 'code',
    rawValue: '  ',
    authPhase: 'authenticated',
  });
  assert.equal(emptyCode.status, 'empty');

  const signedOutAttempt = validateJoinRideInvitation({
    mode: 'code',
    rawValue: 'GRP-84K2-91MZ',
    authPhase: 'signed-out',
  });
  assert.equal(signedOutAttempt.status, 'permission-required');

  const numericIdAttempt = validateJoinRideInvitation({
    mode: 'code',
    rawValue: '987654',
    authPhase: 'authenticated',
  });
  assert.equal(numericIdAttempt.status, 'access-denied');

  const bareUuidAttempt = validateJoinRideInvitation({
    mode: 'code',
    rawValue: '550e8400-e29b-41d4-a716-446655440000',
    authPhase: 'authenticated',
  });
  assert.equal(bareUuidAttempt.status, 'access-denied');

  const rideIdOnlyLinkAttempt = validateJoinRideInvitation({
    mode: 'link',
    rawValue: 'https://chatrack.example/group-ride?rideId=123456',
    authPhase: 'authenticated',
  });
  assert.equal(rideIdOnlyLinkAttempt.status, 'access-denied');

  const rideIdOnlyTokenParamAttempt = validateJoinRideInvitation({
    mode: 'link',
    rawValue: 'https://chatrack.example/?grInvite=550e8400-e29b-41d4-a716-446655440000',
    authPhase: 'authenticated',
  });
  assert.equal(rideIdOnlyTokenParamAttempt.status, 'access-denied');

  const badFormatAttempt = validateJoinRideInvitation({
    mode: 'code',
    rawValue: 'hello!',
    authPhase: 'authenticated',
  });
  assert.equal(badFormatAttempt.status, 'invalid-format');

  const validCode = validateJoinRideInvitation({
    mode: 'code',
    rawValue: 'grp-84k2-91mz-7x3q',
    authPhase: 'authenticated',
  });
  assert.equal(validCode.status, 'ready');
  if (validCode.status === 'ready') {
    assert.equal(validCode.extractedToken, 'GRP-84K2-91MZ-7X3Q');
  }

  const validOpaqueToken = validateJoinRideInvitation({
    mode: 'code',
    rawValue: 'gri_AbCdEfGhIjKlMnOpQrStUvWxYz1234',
    authPhase: 'authenticated',
  });
  assert.equal(validOpaqueToken.status, 'ready');
  if (validOpaqueToken.status === 'ready') {
    assert.equal(validOpaqueToken.extractedToken, 'gri_AbCdEfGhIjKlMnOpQrStUvWxYz1234');
  }

  const validLink = validateJoinRideInvitation({
    mode: 'link',
    rawValue: 'https://chatrack.example/?grInvite=gri_AbCdEfGhIjKlMnOpQrStUvWxYz1234',
    authPhase: 'authenticated',
  });
  assert.equal(validLink.status, 'ready');
  if (validLink.status === 'ready') {
    assert.equal(validLink.extractedToken, 'gri_AbCdEfGhIjKlMnOpQrStUvWxYz1234');
  }

  const validAndroidScheme = validateJoinRideInvitation({
    mode: 'link',
    rawValue: 'com.wayline.gps://group-ride/join?grInvite=GRP-84K2-91MZ-7X3Q',
    authPhase: 'authenticated',
  });
  assert.equal(validAndroidScheme.status, 'ready');
  if (validAndroidScheme.status === 'ready') {
    assert.equal(validAndroidScheme.extractedToken, 'GRP-84K2-91MZ-7X3Q');
  }
});

test('parseIncomingGroupRideInviteUrl extracts invitation tokens and ignores bare ride ID links', async () => {
  const { parseIncomingGroupRideInviteUrl } = await import('./groupRideLogic');
  assert.equal(
    parseIncomingGroupRideInviteUrl('https://localhost:3000/?grInvite=gri_1234567890abcdefghijklmnop'),
    'gri_1234567890abcdefghijklmnop'
  );
  assert.equal(
    parseIncomingGroupRideInviteUrl('com.wayline.gps://group-ride/join?grInvite=GRP-84K2-91MZ-7X3Q'),
    'GRP-84K2-91MZ-7X3Q'
  );
  assert.equal(
    parseIncomingGroupRideInviteUrl('https://localhost:3000/?rideId=550e8400-e29b-41d4-a716-446655440000'),
    null
  );
  assert.equal(
    parseIncomingGroupRideInviteUrl('https://localhost:3000/invite/550e8400-e29b-41d4-a716-446655440000'),
    null
  );
});

test('resolveDiscoverBackAction maps every Group Ride screen step cleanly without touching live tracking', () => {
  assert.equal(resolveDiscoverBackAction('group-ride-live', 'group-ride-lobby'), 'group-ride-lobby');
  assert.equal(resolveDiscoverBackAction('group-ride-live', 'group-ride'), 'group-ride');
  assert.equal(resolveDiscoverBackAction('group-ride-lobby'), 'group-ride');
  assert.equal(resolveDiscoverBackAction('group-ride-create'), 'group-ride');
  assert.equal(resolveDiscoverBackAction('group-ride-join'), 'group-ride');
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
