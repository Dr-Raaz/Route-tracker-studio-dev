import assert from 'node:assert/strict';
import test from 'node:test';
import type { AuthState } from '../auth/authState';
import {
  buildFamilyPeerLookup,
  canUseFamily,
  classifyFamilyLocationStatus,
  FAMILY_CONSENT_DISCLOSURES,
  FAMILY_CONSENT_NON_CLAIM,
  FAMILY_CONSENT_SUMMARY,
  FAMILY_CONSENT_VERSION,
  FAMILY_LOCATION_CURRENT_MAX_AGE_MS,
  formatExactTimestamp,
  formatRelativeAgeLabel,
  hasValidFamilyCoordinates,
  resolveConversationEarthButtonMode,
} from './familyLogic';

const authenticatedUser: AuthState = {
  phase: 'authenticated',
  userId: 'user-parent',
  email: 'parent@example.test',
  profile: {
    user_id: 'user-parent',
    username: 'parent_one',
    display_name: 'Parent One',
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
  },
  error: null,
};

test('canUseFamily requires an authenticated session with completed profile', () => {
  assert.equal(canUseFamily(authenticatedUser), true);
  assert.equal(
    canUseFamily({ phase: 'signed-out', userId: null, email: null, profile: null, error: null }),
    false
  );
  assert.equal(
    canUseFamily({
      phase: 'profile-setup',
      userId: 'user-parent',
      email: 'parent@example.test',
      profile: null,
      error: null,
    }),
    false
  );
  assert.equal(
    canUseFamily({ phase: 'loading', userId: null, email: null, profile: null, error: null }),
    false
  );
});

test('Family consent constants include version, non-claim notice, and all 8 disclosures', () => {
  assert.equal(FAMILY_CONSENT_VERSION, 'family-consent-v1');
  assert.equal(
    FAMILY_CONSENT_NON_CLAIM,
    'Family membership does not verify biological parenthood or legal guardianship.'
  );
  assert.equal(FAMILY_CONSENT_DISCLOSURES.length, 8);
  assert.ok(FAMILY_CONSENT_SUMMARY.includes(FAMILY_CONSENT_NON_CLAIM));
  for (const item of FAMILY_CONSENT_DISCLOSURES) {
    assert.ok(FAMILY_CONSENT_SUMMARY.includes(item.title));
    assert.ok(FAMILY_CONSENT_SUMMARY.includes(item.body));
  }
});

test('hasValidFamilyCoordinates rejects null, non-finite, and out-of-range coordinates', () => {
  assert.equal(hasValidFamilyCoordinates({ latitude: 0, longitude: 0 }), true);
  assert.equal(hasValidFamilyCoordinates({ latitude: 37.7749, longitude: -122.4194 }), true);
  assert.equal(hasValidFamilyCoordinates(null), false);
  assert.equal(hasValidFamilyCoordinates({ latitude: null, longitude: 10 }), false);
  assert.equal(hasValidFamilyCoordinates({ latitude: Number.NaN, longitude: 10 }), false);
  assert.equal(hasValidFamilyCoordinates({ latitude: 95, longitude: 10 }), false);
  assert.equal(hasValidFamilyCoordinates({ latitude: 10, longitude: -190 }), false);
});

test('classifyFamilyLocationStatus distinguishes Current, Stale (>2 min), Unavailable, and Offline honestly', () => {
  const serverNow = '2026-12-04T12:10:00.000Z';
  const serverNowMs = Date.parse(serverNow);

  const current = classifyFamilyLocationStatus({
    snapshot: {
      subjectUserId: 'kid-1',
      latitude: 51.5074,
      longitude: -0.1278,
      accuracyMeters: 12,
      heading: 90,
      speedMetersPerSecond: 1.2,
      capturedAt: new Date(serverNowMs - 45_000).toISOString(),
      updatedAt: serverNow,
      peerLastSeenAt: serverNow,
      serverNow,
    },
    fetchedAtClientMs: serverNowMs,
    isViewerOnline: true,
    isLoading: false,
    error: null,
    nowMs: serverNowMs + 5_000,
  });
  assert.equal(current.status, 'current');
  assert.equal(current.label, 'Current location');
  assert.equal(current.hasCoordinates, true);
  assert.equal(current.ageSeconds, 50);

  const stale = classifyFamilyLocationStatus({
    snapshot: {
      subjectUserId: 'kid-1',
      latitude: 51.5074,
      longitude: -0.1278,
      accuracyMeters: 12,
      heading: null,
      speedMetersPerSecond: null,
      capturedAt: new Date(serverNowMs - (FAMILY_LOCATION_CURRENT_MAX_AGE_MS + 30_000)).toISOString(),
      updatedAt: serverNow,
      peerLastSeenAt: null,
      serverNow,
    },
    fetchedAtClientMs: serverNowMs,
    isViewerOnline: true,
    isLoading: false,
    error: null,
    nowMs: serverNowMs,
  });
  assert.equal(stale.status, 'stale');
  assert.equal(stale.label, 'Stale location');
  assert.equal(stale.hasCoordinates, true);

  const unavailable = classifyFamilyLocationStatus({
    snapshot: {
      subjectUserId: 'kid-1',
      latitude: null,
      longitude: null,
      accuracyMeters: null,
      heading: null,
      speedMetersPerSecond: null,
      capturedAt: null,
      updatedAt: null,
      peerLastSeenAt: null,
      serverNow,
    },
    isViewerOnline: true,
    isLoading: false,
    error: null,
  });
  assert.equal(unavailable.status, 'unavailable');
  assert.equal(unavailable.label, 'Location unavailable');
  assert.equal(unavailable.hasCoordinates, false);

  // Offline state must never mislabel cached coordinates as Current/live.
  const offlineCached = classifyFamilyLocationStatus({
    snapshot: {
      subjectUserId: 'kid-1',
      latitude: 51.5074,
      longitude: -0.1278,
      accuracyMeters: 10,
      heading: null,
      speedMetersPerSecond: null,
      capturedAt: serverNow,
      updatedAt: serverNow,
      peerLastSeenAt: serverNow,
      serverNow,
    },
    isViewerOnline: false,
    isLoading: false,
    error: null,
    nowMs: serverNowMs,
  });
  assert.equal(offlineCached.status, 'offline');
  assert.equal(offlineCached.label, 'Offline');
  assert.equal(offlineCached.hasCoordinates, true);
  assert.ok(offlineCached.description.includes('last fetched coordinate'));

  // Paused state must NEVER expose coordinates even if viewer is offline or snapshot had stale coordinates.
  const paused = classifyFamilyLocationStatus({
    snapshot: {
      subjectUserId: 'kid-1',
      latitude: 51.5074,
      longitude: -0.1278,
      accuracyMeters: 10,
      heading: null,
      speedMetersPerSecond: null,
      capturedAt: serverNow,
      updatedAt: serverNow,
      peerLastSeenAt: serverNow,
      serverNow,
      isLocationPaused: true,
      locationPausedAt: '2026-12-04T12:08:00.000Z',
    },
    isViewerOnline: false,
    isLoading: false,
    error: null,
    nowMs: serverNowMs,
  });
  assert.equal(paused.status, 'paused');
  assert.equal(paused.label, 'Location paused');
  assert.equal(paused.hasCoordinates, false);
  assert.equal(paused.lastUpdatedIso, '2026-12-04T12:08:00.000Z');
  assert.equal(paused.ageSeconds, null);

  // Post-resume before fresh GPS update must NOT show Current location.
  const resumedWaiting = classifyFamilyLocationStatus({
    snapshot: {
      subjectUserId: 'kid-1',
      latitude: null,
      longitude: null,
      accuracyMeters: null,
      heading: null,
      speedMetersPerSecond: null,
      capturedAt: null,
      updatedAt: null,
      peerLastSeenAt: serverNow,
      serverNow,
      isLocationPaused: false,
      locationResumedAt: '2026-12-04T12:09:30.000Z',
    },
    isViewerOnline: true,
    isLoading: false,
    error: null,
    nowMs: serverNowMs,
  });
  assert.equal(resumedWaiting.status, 'unavailable');
  assert.equal(resumedWaiting.label, 'Location unavailable');
  assert.equal(resumedWaiting.hasCoordinates, false);
  assert.ok(resumedWaiting.description.includes('Waiting for a fresh location update'));
});

test('resolveConversationEarthButtonMode keeps one-way direct map for Parents and normal request workflow for Kids and Friends', () => {
  // Parent -> Child (no friendship required): opens Family live map directly
  assert.equal(
    resolveConversationEarthButtonMode({
      isFriend: false,
      isFamilyMember: true,
      canViewPeerFamilyLocation: true,
    }),
    'family_direct_map'
  );

  // Child -> Parent (no automatic reciprocal access): keeps normal location request workflow
  assert.equal(
    resolveConversationEarthButtonMode({
      isFriend: false,
      isFamilyMember: true,
      canViewPeerFamilyLocation: false,
    }),
    'normal_location_share'
  );

  // Standard Friends keep normal location request workflow
  assert.equal(
    resolveConversationEarthButtonMode({
      isFriend: true,
      isFamilyMember: false,
      canViewPeerFamilyLocation: false,
    }),
    'normal_location_share'
  );

  // Former friends without Family connection keep Earth hidden
  assert.equal(
    resolveConversationEarthButtonMode({
      isFriend: false,
      isFamilyMember: false,
      canViewPeerFamilyLocation: false,
    }),
    'hidden'
  );
});

test('buildFamilyPeerLookup and timestamp formatters handle edge values cleanly', () => {
  const lookup = buildFamilyPeerLookup([
    {
      membershipId: 'm1',
      groupId: 'g1',
      groupName: 'Oak Household',
      peerUserId: 'child-1',
      canViewPeerLocation: true,
      isSharingWithPeer: false,
      isLocationPaused: true,
      locationPausedAt: '2026-12-04T10:15:00.000Z',
      locationResumedAt: null,
      joinedAt: '2026-12-04T10:00:00.000Z',
    },
  ]);
  assert.equal(lookup['child-1']?.isFamilyMember, true);
  assert.equal(lookup['child-1']?.canViewPeerLocation, true);
  assert.equal(lookup['child-1']?.isSharingWithPeer, false);
  assert.equal(lookup['child-1']?.isLocationPaused, true);
  assert.equal(lookup['child-1']?.locationPausedAt, '2026-12-04T10:15:00.000Z');

  assert.equal(formatRelativeAgeLabel(null), 'No updates yet');
  assert.equal(formatRelativeAgeLabel(5), 'Just now');
  assert.equal(formatRelativeAgeLabel(45), '45s ago');
  assert.equal(formatRelativeAgeLabel(180), '3m ago');
  assert.equal(formatRelativeAgeLabel(7200), '2h ago');
  assert.equal(formatExactTimestamp(null), 'No location timestamp yet');
  assert.equal(formatExactTimestamp('invalid'), 'Timestamp unavailable');
});
