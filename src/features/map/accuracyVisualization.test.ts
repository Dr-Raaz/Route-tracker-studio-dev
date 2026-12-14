import assert from 'node:assert/strict';
import test from 'node:test';
import type { GeoJsonFeatureCollection, GeoJsonPolygonGeometry } from '../../types/journey';
import {
  ACCURACY_TIER_STYLES,
  DEFAULT_ACCURACY_FUTURE_TOLERANCE_MS,
  DEFAULT_ACCURACY_STALE_AGE_MS,
  MAX_DISPLAY_ACCURACY_METERS,
  classifyAccuracyTier,
  computeAccuracyCircleRenderKey,
  createAccuracyCirclesFeatureCollection,
  reconcileAccuracyCircleSource,
  resolveAccuracyCircleSpec,
  resolveJourneyAccuracyCircleSpec,
  resolveSharedParticipantAccuracyCircles,
  type GeoJsonPolygonSourceLike,
} from './accuracyVisualization';

const BASE_NOW = 1_800_000_000_000;

function createRecordingSource(): {
  source: GeoJsonPolygonSourceLike;
  uploads: GeoJsonFeatureCollection<GeoJsonPolygonGeometry>[];
} {
  const uploads: GeoJsonFeatureCollection<GeoJsonPolygonGeometry>[] = [];
  return {
    source: {
      setData(data) {
        uploads.push(data);
      },
    },
    uploads,
  };
}

function getRingCenter(ring: [number, number][]): { latitude: number; longitude: number } {
  let minLng = Infinity;
  let maxLng = -Infinity;
  let minLat = Infinity;
  let maxLat = -Infinity;
  for (const [lng, lat] of ring) {
    if (lng < minLng) minLng = lng;
    if (lng > maxLng) maxLng = lng;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
  }
  return {
    latitude: (minLat + maxLat) / 2,
    longitude: (minLng + maxLng) / 2,
  };
}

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

test('resolveAccuracyCircleSpec strictly validates timestamps without fabricating Date.now()', () => {
  const invalidTimestamps = [
    undefined,
    null,
    0,
    -1,
    -1_000,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    BASE_NOW - DEFAULT_ACCURACY_STALE_AGE_MS - 1,
    BASE_NOW + DEFAULT_ACCURACY_FUTURE_TOLERANCE_MS + 1,
  ];
  for (const timestampMs of invalidTimestamps) {
    const spec = resolveAccuracyCircleSpec({
      latitude: 59.9139,
      longitude: 10.7522,
      accuracyMeters: 18,
      timestampMs,
      nowMs: BASE_NOW,
    });
    assert.equal(spec, null, `expected null for timestampMs=${String(timestampMs)}`);
  }

  // Exact boundary valid timestamps: fresh at age === maxAgeMs, slightly ahead within +30s tolerance
  const atMaxAge = resolveAccuracyCircleSpec({
    latitude: 59.9139,
    longitude: 10.7522,
    accuracyMeters: 18,
    timestampMs: BASE_NOW - DEFAULT_ACCURACY_STALE_AGE_MS,
    nowMs: BASE_NOW,
  });
  assert.ok(atMaxAge);
  assert.equal(atMaxAge.renderedRadiusMeters, 18);

  const withinFutureTolerance = resolveAccuracyCircleSpec({
    latitude: 59.9139,
    longitude: 10.7522,
    accuracyMeters: 18,
    timestampMs: BASE_NOW + DEFAULT_ACCURACY_FUTURE_TOLERANCE_MS,
    nowMs: BASE_NOW,
  });
  assert.ok(withinFutureTolerance);
  assert.equal(withinFutureTolerance.tier, 'fair');
});

test('resolveAccuracyCircleSpec suppresses signal-lost, paused, suppressed statuses, and invalid coords', () => {
  for (const status of ['stale', 'offline', 'paused', 'unavailable']) {
    assert.equal(
      resolveAccuracyCircleSpec({
        latitude: 59.9139,
        longitude: 10.7522,
        accuracyMeters: 12,
        timestampMs: BASE_NOW - 2_000,
        nowMs: BASE_NOW,
        status,
      }),
      null,
      `expected null for status=${status}`
    );
  }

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

test('computeAccuracyCircleRenderKey deduplicates settled specs and resets cleanly to empty', () => {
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

test('JourneyMap accuracy circle anchors strictly to authoritative coordinate and stays decoupled from interpolation', () => {
  const { source, uploads } = createRecordingSource();
  let renderKey = 'empty';

  const authoritativeCoord1 = { latitude: 59.9139, longitude: 10.7522 };
  const initialSpec = resolveJourneyAccuracyCircleSpec({
    mode: 'live',
    coordinate: authoritativeCoord1,
    accuracyMeters: 22,
    timestampMs: BASE_NOW - 1_000,
    nowMs: BASE_NOW,
    isSignalLost: false,
  });
  assert.ok(initialSpec);
  const firstSync = reconcileAccuracyCircleSource({
    source,
    previousRenderKey: renderKey,
    specs: [initialSpec],
  });
  renderKey = firstSync.nextRenderKey;
  assert.equal(firstSync.updated, true);
  assert.equal(uploads.length, 1);

  const initialCenter = getRingCenter(uploads[0].features[0].geometry.coordinates[0]);
  assert.ok(Math.abs(initialCenter.latitude - authoritativeCoord1.latitude) < 1e-6);
  assert.ok(Math.abs(initialCenter.longitude - authoritativeCoord1.longitude) < 1e-6);

  // Simulate marker animation ticks at intermediate frames while authoritative fix is unchanged:
  // authoritative resolution does not consume frame coordinates and produces no redundant uploads.
  const unchangedSpec = resolveJourneyAccuracyCircleSpec({
    mode: 'live',
    coordinate: authoritativeCoord1,
    accuracyMeters: 22,
    timestampMs: BASE_NOW - 1_000,
    nowMs: BASE_NOW + 500,
    isSignalLost: false,
  });
  const unchangedSync = reconcileAccuracyCircleSource({
    source,
    previousRenderKey: renderKey,
    specs: [unchangedSpec],
  });
  renderKey = unchangedSync.nextRenderKey;
  assert.equal(unchangedSync.updated, false);
  assert.equal(uploads.length, 1);

  // Authoritative fix update moves the circle strictly to the new fix
  const authoritativeCoord2 = { latitude: 59.9175, longitude: 10.7611 };
  const nextSpec = resolveJourneyAccuracyCircleSpec({
    mode: 'live',
    coordinate: authoritativeCoord2,
    accuracyMeters: 64,
    timestampMs: BASE_NOW + 2_000,
    nowMs: BASE_NOW + 2_200,
    isSignalLost: false,
  });
  const secondSync = reconcileAccuracyCircleSource({
    source,
    previousRenderKey: renderKey,
    specs: [nextSpec],
  });
  renderKey = secondSync.nextRenderKey;
  assert.equal(secondSync.updated, true);
  assert.equal(uploads.length, 2);
  const updatedCenter = getRingCenter(uploads[1].features[0].geometry.coordinates[0]);
  assert.ok(Math.abs(updatedCenter.latitude - authoritativeCoord2.latitude) < 1e-6);
  assert.ok(Math.abs(updatedCenter.longitude - authoritativeCoord2.longitude) < 1e-6);

  // Leaving live mode, losing GPS signal, or invalid timestamp clears accuracy circle cleanly
  for (const suppressedParams of [
    {
      mode: 'details' as const,
      coordinate: authoritativeCoord2,
      accuracyMeters: 64,
      timestampMs: BASE_NOW + 2_000,
      nowMs: BASE_NOW + 2_200,
      isSignalLost: false,
    },
    {
      mode: 'live' as const,
      coordinate: authoritativeCoord2,
      accuracyMeters: 64,
      timestampMs: BASE_NOW + 2_000,
      nowMs: BASE_NOW + 2_200,
      isSignalLost: true,
    },
    {
      mode: 'live' as const,
      coordinate: authoritativeCoord2,
      accuracyMeters: 64,
      timestampMs: null,
      nowMs: BASE_NOW + 2_200,
      isSignalLost: false,
    },
  ]) {
    assert.equal(resolveJourneyAccuracyCircleSpec(suppressedParams), null);
  }

  const cleared = reconcileAccuracyCircleSource({
    source,
    previousRenderKey: renderKey,
    specs: [
      resolveJourneyAccuracyCircleSpec({
        mode: 'live',
        coordinate: authoritativeCoord2,
        accuracyMeters: 64,
        timestampMs: BASE_NOW + 2_000,
        nowMs: BASE_NOW + 2_200,
        isSignalLost: true,
      }),
    ],
  });
  assert.equal(cleared.updated, true);
  assert.equal(cleared.nextRenderKey, 'empty');
  assert.equal(uploads[2].features.length, 0);
});

test('resolveSharedParticipantAccuracyCircles anchors strictly to authoritative participant coords and isolates state', () => {
  const { source, uploads } = createRecordingSource();
  let renderKey = 'empty';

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
    nowMs: BASE_NOW,
  });

  assert.equal(initial.length, 2);
  assert.equal(initial[0].role, 'own');
  assert.equal(initial[0].tier, 'good');
  assert.equal(initial[0].latitude, 59.9139);
  assert.equal(initial[0].longitude, 10.7522);
  assert.equal(initial[0].renderedRadiusMeters, 10);

  assert.equal(initial[1].role, 'peer');
  assert.equal(initial[1].tier, 'poor');
  assert.equal(initial[1].latitude, 59.916);
  assert.equal(initial[1].longitude, 10.758);
  assert.equal(initial[1].reportedAccuracyMeters, 620);
  assert.equal(initial[1].renderedRadiusMeters, MAX_DISPLAY_ACCURACY_METERS);
  assert.equal(initial[1].isCapped, true);

  const synced1 = reconcileAccuracyCircleSource({
    source,
    previousRenderKey: renderKey,
    specs: initial,
  });
  renderKey = synced1.nextRenderKey;
  assert.equal(synced1.updated, true);
  assert.equal(uploads[0].features.length, 2);

  // Deduplication prevents redundant source writes for identical authoritative state
  const syncedRepeat = reconcileAccuracyCircleSource({
    source,
    previousRenderKey: renderKey,
    specs: initial,
  });
  assert.equal(syncedRepeat.updated, false);

  // Pausing or marking peer stale/missing-timestamp hides only peer's accuracy circle while own stays active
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

  // Missing timestamp on peer also hides only peer even if other fields look valid
  const peerMissingTimestamp = resolveSharedParticipantAccuracyCircles({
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
        timestampMs: null,
      },
    ],
    nowMs: BASE_NOW,
  });
  assert.equal(peerMissingTimestamp.length, 1);
  assert.equal(peerMissingTimestamp[0].userId, 'own-user');

  // Session switch / cleanup clears all circles cleanly
  const clearedAll = reconcileAccuracyCircleSource({
    source,
    previousRenderKey: renderKey,
    specs: [],
  });
  assert.equal(clearedAll.updated, true);
  assert.equal(clearedAll.nextRenderKey, 'empty');
  assert.equal(uploads[uploads.length - 1].features.length, 0);
});
