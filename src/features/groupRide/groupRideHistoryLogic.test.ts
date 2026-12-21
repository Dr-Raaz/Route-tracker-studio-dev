import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyGroupRideRecordStatus,
  computeGroupRideHistoryStats,
  deduplicateAndFilterGroupRideSamples,
  formatCoordinateLabel,
  formatHistoryDistance,
  formatHistoryDuration,
  formatHistorySpeed,
  isTerminalRideError,
  isValidHistoryCoordinate,
  isValidTimestampMs,
  type GroupRideHistorySampleInput,
} from './groupRideHistoryLogic';

const BASE_TS = 1_766_000_000_000;

function sample(
  id: number,
  lat: number,
  lng: number,
  tsOffsetMs: number,
  overrides: Partial<GroupRideHistorySampleInput> = {}
): GroupRideHistorySampleInput {
  return {
    id,
    latitude: lat,
    longitude: lng,
    timestampMs: BASE_TS + tsOffsetMs,
    accuracyMeters: 5,
    speedMps: 10,
    headingDegrees: 0,
    ...overrides,
  };
}

test('isValidHistoryCoordinate and isValidTimestampMs reject NaN, Infinity, out-of-range, and non-positive values', () => {
  assert.equal(isValidHistoryCoordinate(37.7749, -122.4194), true);
  assert.equal(isValidHistoryCoordinate(-90, 180), true);
  assert.equal(isValidHistoryCoordinate(90.001, 0), false);
  assert.equal(isValidHistoryCoordinate(0, -180.001), false);
  assert.equal(isValidHistoryCoordinate(Number.NaN, -122.4), false);
  assert.equal(isValidHistoryCoordinate(37.7, Number.POSITIVE_INFINITY), false);
  assert.equal(isValidHistoryCoordinate(null, -122.4), false);

  assert.equal(isValidTimestampMs(BASE_TS), true);
  assert.equal(isValidTimestampMs(0), false);
  assert.equal(isValidTimestampMs(-100), false);
  assert.equal(isValidTimestampMs(Number.NaN), false);
  assert.equal(isValidTimestampMs(null), false);
});

test('deduplicateAndFilterGroupRideSamples excludes invalid fixes, duplicates, non-monotonic timestamps, and spikes without double-counting', () => {
  const input: GroupRideHistorySampleInput[] = [
    sample(1, 37.7749, -122.4194, 0, { speedMps: 8 }),
    // Invalid NaN latitude
    sample(2, Number.NaN, -122.4194, 1_000),
    // Out-of-range longitude
    sample(3, 37.775, 195, 2_000),
    // Duplicate timestamp & same point
    sample(4, 37.7749, -122.4194, 0),
    // Duplicate timestamp at a different coordinate (dt <= 0) -> excluded without double-counting
    sample(5, 37.78, -122.42, 0),
    // Teleport spike (~4100 km in 2s)
    sample(6, 40.7128, -74.006, 2_000, { speedMps: 250 }),
    // Degraded accuracy jump
    sample(7, 37.79, -122.43, 5_000, { accuracyMeters: 400 }),
    // Valid second fix ~111m north of fix 1
    sample(8, 37.7759, -122.4194, 10_000, { speedMps: 12 }),
  ];

  const result = deduplicateAndFilterGroupRideSamples(input);
  assert.equal(result.rawSampleCount, 8);
  assert.equal(result.validSampleCount, 2);
  assert.equal(result.invalidCount, 2);
  assert.equal(result.duplicateOrNonMonotonicCount, 2);
  assert.equal(result.spikeCount, 2);
  assert.equal(result.excludedSampleCount, 6);
  assert.ok(result.acceptedPoints[1].cumulativeDistanceMeters > 95);
  assert.ok(result.acceptedPoints[1].cumulativeDistanceMeters < 130);
});

test('computeGroupRideHistoryStats distinguishes unavailable metrics from legitimate zero', () => {
  // No GPS samples, no end timestamp -> everything unavailable (null)
  const emptyUnfinished = computeGroupRideHistoryStats({
    startedAtMs: BASE_TS,
    endedAtMs: null,
    status: 'recording',
    isActivelyRecording: false,
    samples: [],
  });
  assert.equal(emptyUnfinished.distanceMeters, null);
  assert.equal(emptyUnfinished.durationMs, null);
  assert.equal(emptyUnfinished.averageSpeedMps, null);
  assert.equal(emptyUnfinished.maxSpeedMps, null);
  assert.equal(emptyUnfinished.startLocation, null);
  assert.equal(emptyUnfinished.endLocation, null);
  assert.equal(emptyUnfinished.completeness, 'interrupted');

  // Completed ride with 0 GPS samples and valid lifecycle timestamps -> duration known, distance unavailable
  const completedNoGps = computeGroupRideHistoryStats({
    startedAtMs: BASE_TS,
    endedAtMs: BASE_TS + 60_000,
    status: 'completed',
    samples: [],
  });
  assert.equal(completedNoGps.durationMs, 60_000);
  assert.equal(completedNoGps.distanceMeters, null);
  assert.equal(completedNoGps.averageSpeedMps, null);
  assert.equal(completedNoGps.completeness, 'no_gps');

  // Stationary ride with 2 valid GPS fixes at the same coordinate -> distance & avg speed legitimately 0
  const stationary = computeGroupRideHistoryStats({
    startedAtMs: BASE_TS,
    endedAtMs: BASE_TS + 30_000,
    status: 'completed',
    samples: [
      sample(1, 37.7749, -122.4194, 1_000, { speedMps: 0 }),
      sample(2, 37.7749, -122.4194, 20_000, { speedMps: 0 }),
    ],
  });
  assert.equal(stationary.distanceMeters, 0);
  assert.equal(stationary.durationMs, 30_000);
  assert.equal(stationary.averageSpeedMps, 0);
  assert.equal(stationary.maxSpeedMps, 0);
  assert.equal(stationary.completeness, 'completed');
  assert.deepEqual(stationary.startLocation, { latitude: 37.7749, longitude: -122.4194 });
  assert.deepEqual(stationary.endLocation, { latitude: 37.7749, longitude: -122.4194 });
});

test('computeGroupRideHistoryStats marks single-point rides incomplete and drops implausible max speeds', () => {
  const single = computeGroupRideHistoryStats({
    startedAtMs: BASE_TS,
    endedAtMs: BASE_TS + 15_000,
    status: 'completed',
    samples: [sample(1, 37.7749, -122.4194, 1_000, { speedMps: 500 })],
  });
  assert.equal(single.distanceMeters, null);
  assert.equal(single.endLocation, null);
  assert.equal(single.maxSpeedMps, null);
  assert.equal(single.completeness, 'incomplete');
  assert.equal(single.hasPartialRoute, true);
  assert.deepEqual(single.startLocation, { latitude: 37.7749, longitude: -122.4194 });
});

test('classifyGroupRideRecordStatus isolates actively recording rides from orphaned interrupted records', () => {
  const baseRecord = {
    rideId: 'ride-1',
    status: 'recording' as const,
    startedAtMs: BASE_TS,
    endedAtMs: null,
    updatedAtMs: BASE_TS,
    durationMs: 0,
    distanceMeters: 0,
    averageSpeedMps: null,
    maxSpeedMps: null,
    sampleCount: 3,
  };

  const active = classifyGroupRideRecordStatus(baseRecord, 'ride-1');
  assert.equal(active.completeness, 'recording');
  assert.equal(active.isActivelyRecording, true);
  assert.equal(active.isRecoverableInterrupted, false);
  assert.equal(active.label, 'Recording locally');

  const orphaned = classifyGroupRideRecordStatus(baseRecord, 'other-ride');
  assert.equal(orphaned.completeness, 'interrupted');
  assert.equal(orphaned.isActivelyRecording, false);
  assert.equal(orphaned.isRecoverableInterrupted, true);
  assert.equal(orphaned.label, 'Interrupted');

  const finalizedInterrupted = classifyGroupRideRecordStatus(
    { ...baseRecord, status: 'interrupted', endedAtMs: BASE_TS + 20_000 },
    null
  );
  assert.equal(finalizedInterrupted.completeness, 'interrupted');
  assert.equal(finalizedInterrupted.isRecoverableInterrupted, false);
  assert.equal(finalizedInterrupted.label, 'Interrupted');

  const completedNoGps = classifyGroupRideRecordStatus(
    { ...baseRecord, status: 'completed', endedAtMs: BASE_TS + 20_000, sampleCount: 0 },
    null
  );
  assert.equal(completedNoGps.completeness, 'no_gps');
  assert.equal(completedNoGps.label, 'No GPS data');
});

test('history formatters render Unavailable for null/invalid metrics and preserve legitimate 0', () => {
  assert.equal(formatHistoryDistance(null, 'km'), 'Unavailable');
  assert.equal(formatHistoryDistance(0, 'km'), '0 m');
  assert.equal(formatHistoryDistance(1500, 'km'), '1.50 km');

  assert.equal(formatHistoryDuration(null), 'Unavailable');
  assert.equal(formatHistoryDuration(0), '00:00');
  assert.equal(formatHistoryDuration(65_000), '01:05');

  assert.equal(formatHistorySpeed(null, 'km'), 'Unavailable');
  assert.equal(formatHistorySpeed(0, 'km'), '0.0 km/h');

  assert.equal(formatCoordinateLabel(null), 'Unavailable');
  assert.equal(
    formatCoordinateLabel({ latitude: 37.7749, longitude: -122.4194 }),
    '37.77490, -122.41940'
  );
});

test('isTerminalRideError detects ended/cancelled/missing/non-participant errors without catching transient network failures', () => {
  assert.equal(isTerminalRideError({ code: 'P0002', message: 'not found' }), true);
  assert.equal(
    isTerminalRideError({ code: 'P0001', message: 'Group ride is already completed or cancelled.' }),
    true
  );
  assert.equal(
    isTerminalRideError({ code: '42501', message: 'You are not an active participant of this ride.' }),
    true
  );
  assert.equal(isTerminalRideError(new Error('Failed to fetch')), false);
  assert.equal(isTerminalRideError({ code: '08006', message: 'Network connection lost' }), false);
});
