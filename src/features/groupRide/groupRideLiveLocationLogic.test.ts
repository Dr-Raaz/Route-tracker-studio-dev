import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyGroupRideLocationFreshness,
  evaluateGroupRidePublishSample,
  formatLocationAgeLabel,
  formatSpeedKmh,
  GROUP_RIDE_HEARTBEAT_INTERVAL_MS,
  GROUP_RIDE_PUBLISH_INTERVAL_MS,
  GROUP_RIDE_STALE_THRESHOLD_MS,
  mergeGroupRideLocations,
  pruneGroupRideLocations,
  validateAndNormalizeGroupRideLocation,
  type GroupRideParticipantLocation,
} from './groupRideLiveLocationLogic';

const RIDE_A = 'ride-alpha';
const RIDE_B = 'ride-beta';
const BASE_NOW = Date.parse('2026-12-20T12:00:00.000Z');

test('validateAndNormalizeGroupRideLocation accepts valid rows and rejects malformed or cross-ride payloads', () => {
  const valid = validateAndNormalizeGroupRideLocation(
    {
      ride_id: RIDE_A,
      user_id: 'rider-1',
      latitude: 37.7749,
      longitude: -122.4194,
      accuracy_m: 12.5,
      heading: 185,
      speed: 14.2,
      captured_at: '2026-12-20T11:59:55.000Z',
      updated_at: '2026-12-20T11:59:56.000Z',
      server_now: '2026-12-20T12:00:02.000Z',
    },
    RIDE_A,
    BASE_NOW
  );
  assert.ok(valid);
  assert.equal(valid.rideId, RIDE_A);
  assert.equal(valid.userId, 'rider-1');
  assert.equal(valid.serverClockOffsetMs, 2_000);

  // Reject wrong ride_id
  assert.equal(
    validateAndNormalizeGroupRideLocation(
      {
        ride_id: RIDE_B,
        user_id: 'rider-1',
        latitude: 37.7,
        longitude: -122.4,
        captured_at: '2026-12-20T11:59:55.000Z',
      },
      RIDE_A,
      BASE_NOW
    ),
    null
  );

  // Reject NaN, out-of-range lat/lng, excessive accuracy, negative speed, invalid heading, bad timestamp
  const invalidPayloads = [
    { user_id: 'r', latitude: Number.NaN, longitude: 0, captured_at: '2026-12-20T11:59:55.000Z' },
    { user_id: 'r', latitude: 91, longitude: 0, captured_at: '2026-12-20T11:59:55.000Z' },
    { user_id: 'r', latitude: 0, longitude: -181, captured_at: '2026-12-20T11:59:55.000Z' },
    { user_id: 'r', latitude: 0, longitude: 0, accuracy_m: 6000, captured_at: '2026-12-20T11:59:55.000Z' },
    { user_id: 'r', latitude: 0, longitude: 0, speed: -1, captured_at: '2026-12-20T11:59:55.000Z' },
    { user_id: 'r', latitude: 0, longitude: 0, speed: 250, captured_at: '2026-12-20T11:59:55.000Z' },
    { user_id: 'r', latitude: 0, longitude: 0, heading: 361, captured_at: '2026-12-20T11:59:55.000Z' },
    { user_id: 'r', latitude: 0, longitude: 0, captured_at: 'not-a-date' },
    { user_id: '   ', latitude: 0, longitude: 0, captured_at: '2026-12-20T11:59:55.000Z' },
  ];
  for (const payload of invalidPayloads) {
    assert.equal(validateAndNormalizeGroupRideLocation(payload, RIDE_A, BASE_NOW), null);
  }
});

test('mergeGroupRideLocations handles initial-fetch vs Realtime race monotonically and isolates rides', () => {
  const realtimeNewer: GroupRideParticipantLocation = {
    rideId: RIDE_A,
    userId: 'rider-1',
    latitude: 37.78,
    longitude: -122.41,
    accuracyMeters: 8,
    headingDegrees: 90,
    speedMps: 15,
    capturedAtIso: '2026-12-20T11:59:58.000Z',
    capturedAtMs: BASE_NOW - 2_000,
    updatedAtIso: '2026-12-20T11:59:58.500Z',
    updatedAtMs: BASE_NOW - 1_500,
    serverClockOffsetMs: 0,
  };
  const staleInitialFetch: GroupRideParticipantLocation = {
    ...realtimeNewer,
    latitude: 37.75,
    capturedAtIso: '2026-12-20T11:59:40.000Z',
    capturedAtMs: BASE_NOW - 20_000,
    updatedAtIso: '2026-12-20T11:59:40.500Z',
    updatedAtMs: BASE_NOW - 19_500,
  };
  const otherRideEntry: GroupRideParticipantLocation = {
    ...realtimeNewer,
    rideId: RIDE_B,
    userId: 'rider-other',
  };

  // Realtime arrives first
  const first = mergeGroupRideLocations({}, [realtimeNewer], RIDE_A);
  assert.equal(first.changed, true);
  assert.equal(first.next['rider-1'].latitude, 37.78);

  // Slower initial fetch returns older row -> MUST NOT overwrite newer Realtime fix
  const afterStaleFetch = mergeGroupRideLocations(
    first.next,
    [staleInitialFetch, otherRideEntry],
    RIDE_A
  );
  assert.equal(afterStaleFetch.changed, false);
  assert.equal(afterStaleFetch.next['rider-1'].latitude, 37.78);
  assert.equal(afterStaleFetch.next['rider-other'], undefined);

  // Duplicate payload is idempotent
  const duplicate = mergeGroupRideLocations(first.next, [{ ...realtimeNewer }], RIDE_A);
  assert.equal(duplicate.changed, false);

  // Newer update advances state
  const newer: GroupRideParticipantLocation = {
    ...realtimeNewer,
    latitude: 37.79,
    capturedAtIso: '2026-12-20T12:00:02.000Z',
    capturedAtMs: BASE_NOW + 2_000,
    updatedAtIso: '2026-12-20T12:00:02.000Z',
    updatedAtMs: BASE_NOW + 2_000,
  };
  const advanced = mergeGroupRideLocations(first.next, [newer], RIDE_A);
  assert.equal(advanced.changed, true);
  assert.equal(advanced.next['rider-1'].latitude, 37.79);
});

test('pruneGroupRideLocations removes departed participants while keeping stale active participants', () => {
  const activeStale: GroupRideParticipantLocation = {
    rideId: RIDE_A,
    userId: 'rider-stale',
    latitude: 37.77,
    longitude: -122.41,
    accuracyMeters: 10,
    headingDegrees: null,
    speedMps: 0,
    capturedAtIso: '2026-12-20T11:55:00.000Z',
    capturedAtMs: BASE_NOW - 300_000,
    updatedAtIso: '2026-12-20T11:55:00.000Z',
    updatedAtMs: BASE_NOW - 300_000,
    serverClockOffsetMs: 0,
  };
  const departed: GroupRideParticipantLocation = {
    ...activeStale,
    userId: 'rider-left',
  };

  const pruned = pruneGroupRideLocations(
    { 'rider-stale': activeStale, 'rider-left': departed },
    new Set(['rider-stale', 'rider-new'])
  );
  assert.deepEqual(pruned.removedUserIds, ['rider-left']);
  assert.ok(pruned.next['rider-stale']);
  assert.equal(pruned.next['rider-left'], undefined);
});

test('evaluateGroupRidePublishSample enforces validation, monotonic order, throttle, movement threshold, and heartbeat', () => {
  const baseSample = {
    latitude: 37.7749,
    longitude: -122.4194,
    timestamp: BASE_NOW,
    accuracy: 10,
    altitude: null,
    speed: 5,
    heading: 90,
  };

  // Initial valid sample publishes
  const initial = evaluateGroupRidePublishSample(baseSample, null, BASE_NOW);
  assert.equal(initial.shouldPublish, true);
  if (initial.shouldPublish) assert.equal(initial.reason, 'initial');

  const prevState = {
    lastPublishedAtMs: BASE_NOW,
    lastPublishedCapturedMs: BASE_NOW,
    lastLatitude: baseSample.latitude,
    lastLongitude: baseSample.longitude,
  };

  // Reject invalid / inaccurate / excessive speed
  assert.equal(
    evaluateGroupRidePublishSample({ ...baseSample, accuracy: 8000 }, prevState, BASE_NOW + 10_000).shouldPublish,
    false
  );
  assert.equal(
    evaluateGroupRidePublishSample({ ...baseSample, speed: 250 }, prevState, BASE_NOW + 10_000).shouldPublish,
    false
  );

  // Reject out-of-order / duplicate timestamp
  const outOfOrder = evaluateGroupRidePublishSample(
    { ...baseSample, timestamp: BASE_NOW - 1000 },
    prevState,
    BASE_NOW + 10_000
  );
  assert.equal(outOfOrder.shouldPublish, false);
  if (!outOfOrder.shouldPublish) assert.equal(outOfOrder.reason, 'out_of_order');

  // Throttle inside minimum interval
  const throttled = evaluateGroupRidePublishSample(
    { ...baseSample, latitude: 37.776, timestamp: BASE_NOW + 1_000 },
    prevState,
    BASE_NOW + GROUP_RIDE_PUBLISH_INTERVAL_MS - 500
  );
  assert.equal(throttled.shouldPublish, false);
  if (!throttled.shouldPublish) assert.equal(throttled.reason, 'throttled');

  // Stationary inside heartbeat window does not spam writes
  const stationary = evaluateGroupRidePublishSample(
    { ...baseSample, latitude: 37.774905, timestamp: BASE_NOW + 6_000 },
    prevState,
    BASE_NOW + 6_000
  );
  assert.equal(stationary.shouldPublish, false);
  if (!stationary.shouldPublish) assert.equal(stationary.reason, 'stationary_cooldown');

  // Moved >= 4m after interval publishes
  const moved = evaluateGroupRidePublishSample(
    { ...baseSample, latitude: 37.7751, timestamp: BASE_NOW + 5_000 },
    prevState,
    BASE_NOW + 5_000
  );
  assert.equal(moved.shouldPublish, true);
  if (moved.shouldPublish) assert.equal(moved.reason, 'moved');

  // Heartbeat fires after 15s even when stationary
  const heartbeat = evaluateGroupRidePublishSample(
    { ...baseSample, timestamp: BASE_NOW + GROUP_RIDE_HEARTBEAT_INTERVAL_MS },
    prevState,
    BASE_NOW + GROUP_RIDE_HEARTBEAT_INTERVAL_MS
  );
  assert.equal(heartbeat.shouldPublish, true);
  if (heartbeat.shouldPublish) assert.equal(heartbeat.reason, 'heartbeat');
});

test('classifyGroupRideLocationFreshness distinguishes unavailable, live, and stale with server clock skew correction', () => {
  assert.equal(classifyGroupRideLocationFreshness(null, BASE_NOW).freshness, 'unavailable');

  const liveLoc: GroupRideParticipantLocation = {
    rideId: RIDE_A,
    userId: 'r1',
    latitude: 37.7,
    longitude: -122.4,
    accuracyMeters: 10,
    headingDegrees: null,
    speedMps: null,
    capturedAtIso: new Date(BASE_NOW - 10_000).toISOString(),
    capturedAtMs: BASE_NOW - 10_000,
    updatedAtIso: new Date(BASE_NOW - 10_000).toISOString(),
    updatedAtMs: BASE_NOW - 10_000,
    serverClockOffsetMs: 0,
  };
  assert.equal(classifyGroupRideLocationFreshness(liveLoc, BASE_NOW).freshness, 'live');

  // Beyond stale threshold -> stale (but never discarded)
  const staleLoc: GroupRideParticipantLocation = {
    ...liveLoc,
    capturedAtMs: BASE_NOW - GROUP_RIDE_STALE_THRESHOLD_MS - 5_000,
  };
  const staleResult = classifyGroupRideLocationFreshness(staleLoc, BASE_NOW);
  assert.equal(staleResult.freshness, 'stale');
  assert.ok(staleResult.label.startsWith('Stale · '));

  // Clock offset shifts perceived age
  const skewAdjusted: GroupRideParticipantLocation = {
    ...liveLoc,
    capturedAtMs: BASE_NOW - 20_000,
    serverClockOffsetMs: 25_000,
  };
  assert.equal(classifyGroupRideLocationFreshness(skewAdjusted, BASE_NOW).freshness, 'stale');

  assert.equal(formatLocationAgeLabel(2_000), 'just now');
  assert.equal(formatLocationAgeLabel(42_000), '42s ago');
  assert.equal(formatLocationAgeLabel(125_000), '2m ago');
  assert.equal(formatSpeedKmh(10), '36 km/h');
  assert.equal(formatSpeedKmh(0), '0 km/h');
  assert.equal(formatSpeedKmh(null), null);
});
