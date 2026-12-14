import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ACCURACY_TIER_STYLES,
  DEFAULT_ACCURACY_STALE_AGE_MS,
  MAX_DISPLAY_ACCURACY_METERS,
  classifyAccuracyTier,
  computeAccuracyCircleRenderKey,
  createAccuracyCirclesFeatureCollection,
  resolveAccuracyCircleSpec,
  resolveSharedParticipantAccuracyCircles,
} from './accuracyVisualization';

const BASE_NOW = 1_800_000_000_000;

test('classifyAccuracyTier distinguishes good, fair, and poor accuracy tiers cleanly', () => {
  assert.equal(classifyAccuracyTier(8), 'good');
  assert.equal(classifyAccuracyTier(15), 'good');
  assert.equal(classifyAccuracyTier(15.1), 'fair');
  assert.equal(classifyAccuracyTier(45), 'fair');
  assert.equal(classifyAccuracyTier(45.1), 'poor');
  assert.equal(classifyAccuracyTier(320), 'poor');

  assert.notEqual(ACCURACY_TIER_STYLES.good.fillColor, ACCURACY_TIER_STYLES.fair.fillColor);
  assert.notEqual(ACCURACY_TIER_STYLES.fair.fillColor, ACCURACY_TIER_STYLES.poor.fillColor);
  assert.ok(ACCURACY_TIER_STYLES.poor.cappedFillOpacity < ACCURACY_TIER_STYLES.poor.fillOpacity);
});

test('resolveAccuracyCircleSpec rejects missing, negative, non-finite, zero, and 9999 sentinel accuracies', () => {
  const invalidValues = [null, undefined, 0, -1, -25, Number.NaN, Number.POSITIVE_INFINITY, 5_001, 9_999];
  for (const accuracyMeters of invalidValues) {
    const spec = resolveAccuracyCircleSpec({
      latitude: 59.9139,
      longitude: 10.7522,
      accuracyMeters,
      timestampMs: BASE_NOW - 1_000,
      nowMs: BASE_NOW,
    });
    assert.equal(spec, null, `expected null for accuracy=${String(accuracyMeters)}`);
  }
});

test('resolveAccuracyCircleSpec suppresses stale, signal-lost, paused, and invalid-coord circles', () => {
  assert.equal(
    resolveAccuracyCircleSpec({
      latitude: 59.9139,
      longitude: 10.7522,
      accuracyMeters: 12,
      timestampMs: BASE_NOW - DEFAULT_ACCURACY_STALE_AGE_MS - 1,
      nowMs: BASE_NOW,
    }),
    null
  );

  assert.equal(
    resolveAccuracyCircleSpec({
      latitude: 59.9139,
      longitude: 10.7522,
      accuracyMeters: 12,
      timestampMs: BASE_NOW - 2_000,
      nowMs: BASE_NOW,
      isSignalLost: true,
    }),
    null
  );

  assert.equal(
    resolveAccuracyCircleSpec({
      latitude: 59.9139,
      longitude: 10.7522,
      accuracyMeters: 12,
      timestampMs: BASE_NOW - 2_000,
      nowMs: BASE_NOW,
      isPaused: true,
    }),
    null
  );

  assert.equal(
    resolveAccuracyCircleSpec({
      latitude: 59.9139,
      longitude: 10.7522,
      accuracyMeters: 12,
      timestampMs: BASE_NOW - 2_000,
      nowMs: BASE_NOW,
      status: 'offline',
    }),
    null
  );

  assert.equal(
    resolveAccuracyCircleSpec({
      latitude: 95,
      longitude: 10.7522,
      accuracyMeters: 12,
      timestampMs: BASE_NOW - 2_000,
      nowMs: BASE_NOW,
    }),
    null
  );
});

test('visual display safeguard caps huge valid accuracy without mutating reported accuracy', () => {
  const input = {
    latitude: 37.805,
    longitude: -122.444,
    accuracyMeters: 1850,
    timestampMs: BASE_NOW - 3_000,
    nowMs: BASE_NOW,
    role: 'self' as const,
  };

  const spec = resolveAccuracyCircleSpec(input);
  assert.ok(spec);
  assert.equal(input.accuracyMeters, 1850);
  assert.equal(spec.reportedAccuracyMeters, 1850);
  assert.equal(spec.renderedRadiusMeters, MAX_DISPLAY_ACCURACY_METERS);
  assert.equal(spec.isCapped, true);
  assert.equal(spec.tier, 'poor');

  const collection = createAccuracyCirclesFeatureCollection([spec]);
  assert.equal(collection.features.length, 1);
  const props = collection.features[0].properties;
  assert.equal(props.tier, 'poor');
  assert.equal(props.reportedAccuracyMeters, 1850);
  assert.equal(props.renderedRadiusMeters, MAX_DISPLAY_ACCURACY_METERS);
  assert.equal(props.isCapped, true);

  const ring = collection.features[0].geometry.coordinates[0];
  assert.equal(ring.length, 41);
  assert.deepEqual(ring[0], ring[ring.length - 1]);
});

test('computeAccuracyCircleRenderKey deduplicates settled frames and resets cleanly to empty', () => {
  const specA = resolveAccuracyCircleSpec({
    latitude: 59.91390001,
    longitude: 10.75220001,
    accuracyMeters: 14,
    timestampMs: BASE_NOW - 1_000,
    nowMs: BASE_NOW,
    role: 'self',
  });
  const specAAlmostSame = resolveAccuracyCircleSpec({
    latitude: 59.91390002,
    longitude: 10.75220002,
    accuracyMeters: 14,
    timestampMs: BASE_NOW - 1_000,
    nowMs: BASE_NOW,
    role: 'self',
  });
  const specPoor = resolveAccuracyCircleSpec({
    latitude: 59.9139,
    longitude: 10.7522,
    accuracyMeters: 90,
    timestampMs: BASE_NOW - 1_000,
    nowMs: BASE_NOW,
    role: 'self',
  });

  assert.equal(
    computeAccuracyCircleRenderKey([specA]),
    computeAccuracyCircleRenderKey([specAAlmostSame])
  );
  assert.notEqual(
    computeAccuracyCircleRenderKey([specA]),
    computeAccuracyCircleRenderKey([specPoor])
  );
  assert.equal(computeAccuracyCircleRenderKey([]), 'empty');
  assert.equal(computeAccuracyCircleRenderKey([null]), 'empty');
});

test('resolveSharedParticipantAccuracyCircles isolates own vs peer state across pause, staleness, and removal', () => {
  const renderedFrames = new Map<string, { latitude: number; longitude: number }>([
    ['own-user', { latitude: 59.9141, longitude: 10.7525 }],
    ['peer-user', { latitude: 59.9162, longitude: 10.7591 }],
  ]);

  const initial = resolveSharedParticipantAccuracyCircles({
    participants: [
      {
        userId: 'own-user',
        isOwn: true,
        latitude: 59.9139,
        longitude: 10.7522,
        accuracyMeters: 10,
        timestampMs: BASE_NOW - 2_000,
      },
      {
        userId: 'peer-user',
        isOwn: false,
        latitude: 59.916,
        longitude: 10.758,
        accuracyMeters: 620,
        timestampMs: BASE_NOW - 5_000,
      },
    ],
    renderedCoordinates: renderedFrames,
    nowMs: BASE_NOW,
  });

  assert.equal(initial.length, 2);
  assert.equal(initial[0].role, 'own');
  assert.equal(initial[0].tier, 'good');
  assert.equal(initial[0].latitude, 59.9141);
  assert.equal(initial[0].renderedRadiusMeters, 10);

  assert.equal(initial[1].role, 'peer');
  assert.equal(initial[1].tier, 'poor');
  assert.equal(initial[1].reportedAccuracyMeters, 620);
  assert.equal(initial[1].renderedRadiusMeters, MAX_DISPLAY_ACCURACY_METERS);
  assert.equal(initial[1].isCapped, true);

  // Pausing or marking peer stale hides only peer's accuracy circle while own stays active
  const peerPausedOnly = resolveSharedParticipantAccuracyCircles({
    participants: [
      {
        userId: 'own-user',
        isOwn: true,
        latitude: 59.9139,
        longitude: 10.7522,
        accuracyMeters: 28,
        timestampMs: BASE_NOW - 2_000,
      },
      {
        userId: 'peer-user',
        isOwn: false,
        latitude: 59.916,
        longitude: 10.758,
        accuracyMeters: 12,
        timestampMs: BASE_NOW - 5_000,
        isPaused: true,
        status: 'paused',
      },
    ],
    nowMs: BASE_NOW,
  });

  assert.equal(peerPausedOnly.length, 1);
  assert.equal(peerPausedOnly[0].userId, 'own-user');
  assert.equal(peerPausedOnly[0].tier, 'fair');
});
