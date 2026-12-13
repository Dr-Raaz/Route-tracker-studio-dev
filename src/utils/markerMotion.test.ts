import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clearMarkerMotion,
  createMarkerMotionState,
  DEFAULT_MARKER_MOTION_CONFIG,
  haltMarkerMotion,
  isMarkerMotionStale,
  lerpAngleDegrees,
  normalizeAngleDegrees,
  pushMarkerTarget,
  reconcileMarkerOnResume,
  resolveRoadGuidedSegment,
  SharedMarkerMotionCoordinator,
  shortestAngleDeltaDegrees,
  stepMarkerMotion,
  updateMarkerRoadGeometry,
} from './markerMotion';
import { decideLiveCameraFollow } from '../features/map/cameraFollow';
import { buildFilteredRoutePoints, haversineDistanceMeters } from './geo';
import {
  createPublishSampleTrackerState,
  evaluatePublishSample,
  recordPublishedSample,
} from '../hooks/sharedLocationLogic';
import type { GpsSample } from '../types/gps';

const T0 = 1_760_000_000_000;

test('1. interpolates own marker smoothly between 1s fixes and settles without overshooting', () => {
  let state = pushMarkerTarget(createMarkerMotionState(), {
    latitude: 59.9100,
    longitude: 10.7500,
    accuracyMeters: 8,
    headingDegrees: 0,
    speedMps: 5,
    timestampMs: T0,
  }, 1000);

  const initialStep = stepMarkerMotion(state, 1000);
  assert.equal(initialStep.frame?.latitude, 59.9100);
  assert.equal(initialStep.frame?.isAnimating, false);

  state = pushMarkerTarget(initialStep.state, {
    latitude: 59.9110,
    longitude: 10.7520,
    accuracyMeters: 8,
    headingDegrees: 45,
    speedMps: 10,
    timestampMs: T0 + 1000,
  }, 2000);
  assert.equal(state.isAnimating, true);

  const mid = stepMarkerMotion(state, 2480);
  assert.ok(mid.frame);
  assert.ok(mid.frame.latitude > 59.9100 && mid.frame.latitude < 59.9110);
  assert.ok(mid.frame.longitude > 10.7500 && mid.frame.longitude < 10.7520);
  assert.equal(mid.frame.isAnimating, true);

  const settled = stepMarkerMotion(mid.state, 3500);
  assert.equal(settled.frame?.latitude, 59.9110);
  assert.equal(settled.frame?.longitude, 10.7520);
  assert.equal(settled.frame?.isAnimating, false);
});

test('2. paces 5-second Chat cadence continuously across the full interval without stalling at 2.2s', () => {
  let state = pushMarkerTarget(createMarkerMotionState(), {
    latitude: 59.9100,
    longitude: 10.7500,
    accuracyMeters: 8,
    speedMps: 12,
    timestampMs: T0,
  }, 1000);

  state = pushMarkerTarget(state, {
    latitude: 59.9105,
    longitude: 10.7500,
    accuracyMeters: 8,
    speedMps: 12,
    timestampMs: T0 + 5000,
  }, 6000);

  // Must still be smoothly animating at +3500ms (previously frozen at 2200ms!)
  const at3500 = stepMarkerMotion(state, 9500);
  assert.equal(at3500.frame?.isAnimating, true);
  assert.ok(at3500.frame!.latitude > 59.91025 && at3500.frame!.latitude < 59.9105);

  // Next 5s fix arrives at +5000ms -> seamless continuous transition through waypoint into 59.9110
  state = pushMarkerTarget(at3500.state, {
    latitude: 59.9110,
    longitude: 10.7500,
    accuracyMeters: 8,
    speedMps: 12,
    timestampMs: T0 + 10_000,
  }, 11_000);

  const at11500 = stepMarkerMotion(state, 11_500);
  assert.equal(at11500.frame?.isAnimating, true);
  assert.ok(at11500.frame!.latitude >= 59.9105 && at11500.frame!.latitude < 59.9110);
});

test('3. paces 8-second Family cadence continuously across the full 8-second window', () => {
  let state = pushMarkerTarget(createMarkerMotionState(), {
    latitude: 59.9100,
    longitude: 10.7500,
    accuracyMeters: 8,
    speedMps: 10,
    timestampMs: T0,
  }, 1000);

  state = pushMarkerTarget(state, {
    latitude: 59.9107,
    longitude: 10.7500,
    accuracyMeters: 8,
    speedMps: 10,
    timestampMs: T0 + 8000,
  }, 9000);

  // At +6000ms into an 8s interval, marker is still gliding smoothly (~75%), never stuck
  const at6000 = stepMarkerMotion(state, 15_000);
  assert.equal(at6000.frame?.isAnimating, true);
  assert.ok(at6000.frame!.latitude > 59.91045 && at6000.frame!.latitude < 59.9107);

  // Next 8s fix arrives at 17_000ms -> transitions cleanly without a pause
  const pushedNext = pushMarkerTarget(at6000.state, {
    latitude: 59.9114,
    longitude: 10.7500,
    accuracyMeters: 8,
    speedMps: 10,
    timestampMs: T0 + 16_000,
  }, 17_000);
  const at19000 = stepMarkerMotion(pushedNext, 19_000);
  assert.equal(at19000.frame?.isAnimating, true);
  assert.ok(at19000.frame!.latitude > 59.9107 && at19000.frame!.latitude < 59.9114);
});

test('4. buffers delayed/jittery bursts monotonically and plays through every corner without jumping', () => {
  let state = pushMarkerTarget(createMarkerMotionState(), {
    latitude: 59.9100,
    longitude: 10.7500,
    speedMps: 10,
    timestampMs: T0,
  }, 1000);

  // T+5s arrives late at 7500ms, then T+10s arrives shortly after at 8200ms (network burst)
  state = pushMarkerTarget(state, {
    latitude: 59.9110, // North corner
    longitude: 10.7500,
    speedMps: 10,
    timestampMs: T0 + 5000,
  }, 7500);

  const beforeBurst = stepMarkerMotion(state, 8200);
  const visualAtBurstLat = beforeBurst.frame!.latitude;

  // Burst fix turning East arrives mid-flight while marker is still going North toward 59.9110
  state = pushMarkerTarget(beforeBurst.state, {
    latitude: 59.9110,
    longitude: 10.7520,
    speedMps: 10,
    timestampMs: T0 + 10_000,
  }, 8200);

  // At exact arrival time, current position MUST NOT jump or cut corner East prematurely
  const rightAfterPush = stepMarkerMotion(state, 8200);
  assert.ok(Math.abs(rightAfterPush.frame!.latitude - visualAtBurstLat) < 1e-7);
  assert.equal(rightAfterPush.frame!.longitude, 10.7500);
  assert.equal(rightAfterPush.state.targetQueue.length, 1);

  // Eventually reaches North corner (59.9110, 10.7500) and flows East seamlessly to (59.9110, 10.7520)
  const midEast = stepMarkerMotion(rightAfterPush.state, 12_800);
  assert.ok(midEast.frame!.longitude > 10.7500 && midEast.frame!.longitude <= 10.7520);

  const finalSettled = stepMarkerMotion(midEast.state, 20_000);
  assert.equal(finalSettled.frame?.latitude, 59.9110);
  assert.equal(finalSettled.frame?.longitude, 10.7520);
  assert.equal(finalSettled.frame?.isAnimating, false);
});

test('5. adapts pacing dynamically under jitter while keeping latency bounded', () => {
  let state = pushMarkerTarget(createMarkerMotionState(), {
    latitude: 59.9100,
    longitude: 10.7500,
    speedMps: 8,
    timestampMs: T0,
  }, 1000);

  // 5s capture arrives with +1500ms jitter -> increases deliveryJitterMs and pads next segment safely
  state = pushMarkerTarget(state, {
    latitude: 59.9104,
    longitude: 10.7500,
    speedMps: 8,
    timestampMs: T0 + 5000,
  }, 7500);
  assert.ok(state.deliveryJitterMs > 0);
  const firstDuration = state.endTimeMs - state.startTimeMs;
  assert.ok(firstDuration > 5000 && firstDuration <= DEFAULT_MARKER_MOTION_CONFIG.maxDurationMs);

  // Step to end, push 2 more quick queued targets -> catch-up compression trims latency cleanly
  const settled = stepMarkerMotion(state, 15_000).state;
  let queued = pushMarkerTarget(settled, {
    latitude: 59.9108,
    longitude: 10.7500,
    speedMps: 8,
    timestampMs: T0 + 10_000,
  }, 15_000);
  const singleDuration = queued.endTimeMs - queued.startTimeMs;
  queued = pushMarkerTarget(queued, {
    latitude: 59.9112,
    longitude: 10.7500,
    speedMps: 8,
    timestampMs: T0 + 15_000,
  }, 15_100);
  assert.ok(queued.endTimeMs - queued.startTimeMs < singleDuration);
});

test('6. rejects duplicate or older out-of-order timestamps even against queued tail targets', () => {
  let state = pushMarkerTarget(createMarkerMotionState(), {
    latitude: 59.9100,
    longitude: 10.7500,
    timestampMs: T0 + 5000,
  }, 1000);
  state = pushMarkerTarget(state, {
    latitude: 59.9110,
    longitude: 10.7510,
    speedMps: 8,
    timestampMs: T0 + 10_000,
  }, 2000);
  state = pushMarkerTarget(state, {
    latitude: 59.9120,
    longitude: 10.7520,
    speedMps: 8,
    timestampMs: T0 + 15_000,
  }, 2500);

  const older = pushMarkerTarget(state, {
    latitude: 59.9080,
    longitude: 10.7480,
    speedMps: 8,
    timestampMs: T0 + 12_000, // older than tail T0 + 15_000
  }, 2600);
  assert.equal(older, state);
  assert.equal(older.targetQueue[older.targetQueue.length - 1]?.timestampMs, T0 + 15_000);
});

test('7. settles cleanly on prolonged update loss without infinite extrapolation and marks stale after timeout', () => {
  let state = pushMarkerTarget(createMarkerMotionState(), {
    latitude: 59.9100,
    longitude: 10.7500,
    speedMps: 12,
    timestampMs: T0,
  }, 1000);
  state = pushMarkerTarget(state, {
    latitude: 59.9110,
    longitude: 10.7510,
    speedMps: 12,
    timestampMs: T0 + 5000,
  }, 6000);

  const settled = stepMarkerMotion(state, 15_000);
  assert.equal(settled.frame?.latitude, 59.9110);
  assert.equal(settled.frame?.longitude, 10.7510);
  assert.equal(settled.frame?.isAnimating, false);
  assert.equal(settled.frame?.isStale, false);
  assert.equal(isMarkerMotionStale(settled.state, 15_000), false);

  // 40 seconds later with no updates -> zero extrapolation beyond 59.9110/10.7510, marked stale cleanly
  const staleStep = stepMarkerMotion(settled.state, 46_000);
  assert.equal(staleStep.frame?.latitude, 59.9110);
  assert.equal(staleStep.frame?.longitude, 10.7510);
  assert.equal(staleStep.frame?.isAnimating, false);
  assert.equal(staleStep.frame?.isStale, true);
});

test('8. recovers smoothly after long interruption or halt without cross-town drag or slow 40s crawl', () => {
  let state = pushMarkerTarget(createMarkerMotionState(), {
    latitude: 59.9100,
    longitude: 10.7500,
    speedMps: 10,
    timestampMs: T0,
  }, 1000);
  const target = {
    latitude: 59.9115,
    longitude: 10.7500,
    speedMps: 10,
    timestampMs: T0 + 5000,
  };
  state = pushMarkerTarget(state, target, 6000);

  // Signal-loss halt mid-flight + same-timestamp recovery
  const mid = stepMarkerMotion(state, 8000);
  const frozen = haltMarkerMotion(mid.state);
  assert.equal(frozen.isAnimating, false);
  assert.equal(frozen.isHalted, true);

  const recoveredSameTs = pushMarkerTarget(frozen, target, 12_000);
  assert.equal(recoveredSameTs.isAnimating, true);
  assert.equal(recoveredSameTs.isHalted, false);

  // Settled, then a 45-second blackout gap arrives 250m further (< maxSmoothSweepMeters) -> bounded recovery <= 2600ms
  const settled = stepMarkerMotion(recoveredSameTs, 15_000).state;
  const afterGap = pushMarkerTarget(settled, {
    latitude: 59.9137,
    longitude: 10.7500,
    speedMps: 12,
    timestampMs: T0 + 50_000,
  }, 57_000);
  assert.equal(afterGap.isAnimating, true);
  assert.ok(afterGap.endTimeMs - afterGap.startTimeMs <= DEFAULT_MARKER_MOTION_CONFIG.maxRecoveryDurationMs);

  // Huge >2km teleport snaps instantaneously rather than dragging marker across city blocks
  const hugeJump = pushMarkerTarget(settled, {
    latitude: 59.9400,
    longitude: 10.7900,
    speedMps: 20,
    timestampMs: T0 + 60_000,
  }, 60_000);
  assert.equal(hugeJump.isAnimating, false);
  assert.equal(hugeJump.currentLat, 59.9400);
});

test('9. suppresses stationary jitter noise while allowing genuine slow walking (~0.95 m/s)', () => {
  let state = pushMarkerTarget(createMarkerMotionState(), {
    latitude: 59.9139,
    longitude: 10.7522,
    accuracyMeters: 15,
    headingDegrees: 80,
    speedMps: 0.1,
    timestampMs: T0,
  }, 1000);

  state = pushMarkerTarget(state, {
    latitude: 59.913918,
    longitude: 10.75221,
    accuracyMeters: 15,
    headingDegrees: 240,
    speedMps: 0.2,
    timestampMs: T0 + 5000,
  }, 6000);
  assert.equal(state.isStationary, true);
  assert.equal(state.toLat, 59.9139);
  assert.equal(state.toHeadingDegrees, 80);
  assert.equal(state.isAnimating, false);

  state = pushMarkerTarget(state, {
    latitude: 59.9140,
    longitude: 10.7522,
    accuracyMeters: 8,
    headingDegrees: 0,
    speedMps: 0.95,
    timestampMs: T0 + 10_000,
  }, 11_000);
  assert.equal(state.isStationary, false);
  assert.equal(state.toLat, 59.9140);
  assert.equal(state.isAnimating, true);
});

test('10 & 13. road-aware interpolation curves around road bends, supports reverse traversal, and aligns tangent heading', () => {
  // L-shaped road: South (59.9100, 10.7500) -> Corner (59.9120, 10.7500) -> East (59.9120, 10.7530)
  const lRoadPolyline: [number, number][] = [
    [10.7500, 59.9100],
    [10.7500, 59.9110],
    [10.7500, 59.9120],
    [10.7515, 59.9120],
    [10.7530, 59.9120],
  ];

  // Segment goes from near Start (59.9100, 10.7500) to East end (59.9120, 10.7530)
  let state = pushMarkerTarget(createMarkerMotionState(), {
    latitude: 59.9100,
    longitude: 10.7500,
    headingDegrees: 0,
    speedMps: 15,
    timestampMs: T0,
  }, 1000, DEFAULT_MARKER_MOTION_CONFIG, lRoadPolyline);

  state = pushMarkerTarget(state, {
    latitude: 59.9120,
    longitude: 10.7530,
    headingDegrees: 90,
    speedMps: 15,
    timestampMs: T0 + 8000,
  }, 9000, DEFAULT_MARKER_MOTION_CONFIG, lRoadPolyline);

  assert.equal(state.roadGuideActive, true);

  // Straight-line midpoint would be ~(59.9110, 10.7515) inside the block;
  // road-guided midpoint bends cleanly near the L corner (59.9120, 10.7500)!
  const midTime = (state.startTimeMs + state.endTimeMs) / 2;
  const mid = stepMarkerMotion(state, midTime, DEFAULT_MARKER_MOTION_CONFIG, lRoadPolyline);
  assert.equal(mid.frame?.isRoadGuided, true);
  const distFromCorner = haversineDistanceMeters(mid.frame!.latitude, mid.frame!.longitude, 59.9120, 10.7500);
  const distFromStraightLineMid = haversineDistanceMeters(mid.frame!.latitude, mid.frame!.longitude, 59.9110, 10.7515);
  assert.ok(distFromCorner < 50, `Expected marker near road bend corner, got ${distFromCorner}m away`);
  assert.ok(distFromStraightLineMid > 60);

  // Road tangent turns smoothly from North (~0 deg early) toward East (~90 deg late)
  const early = stepMarkerMotion(state, state.startTimeMs + (state.endTimeMs - state.startTimeMs) * 0.15, DEFAULT_MARKER_MOTION_CONFIG, lRoadPolyline);
  const late = stepMarkerMotion(state, state.startTimeMs + (state.endTimeMs - state.startTimeMs) * 0.85, DEFAULT_MARKER_MOTION_CONFIG, lRoadPolyline);
  assert.ok(early.frame!.headingDegrees! < 25 || early.frame!.headingDegrees! > 335);
  assert.ok(late.frame!.headingDegrees! > 65 && late.frame!.headingDegrees! < 115);

  // Reverse traversal along the SAME polyline (peer moving East -> Corner -> South) also follows road
  const reverseSeg = resolveRoadGuidedSegment(
    { latitude: 59.9120, longitude: 10.7530 },
    { latitude: 59.9100, longitude: 10.7500 },
    lRoadPolyline
  );
  assert.ok(reverseSeg !== null);
});

test('11. falls back cleanly to straight-line interpolation when road geometry is missing, off-road, or implausible', () => {
  // Missing / too short polyline
  assert.equal(
    resolveRoadGuidedSegment({ latitude: 59.9100, longitude: 10.7500 }, { latitude: 59.9110, longitude: 10.7520 }, null),
    null
  );

  // Off-road: endpoint is >150m away from the road polyline -> rejected safely
  const distantRoad: [number, number][] = [
    [10.7600, 59.9100],
    [10.7600, 59.9150],
  ];
  assert.equal(
    resolveRoadGuidedSegment({ latitude: 59.9100, longitude: 10.7500 }, { latitude: 59.9120, longitude: 10.7500 }, distantRoad),
    null
  );

  // Implausible giant U-loop detour (road slice > 3.2x + 40m of direct distance) -> rejected safely
  const detourLoop: [number, number][] = [
    [10.7500, 59.9100],
    [10.7500, 59.9180], // ~890m North
    [10.7503, 59.9180],
    [10.7503, 59.9100], // ~890m back South -> 1.8km slice for a 17m direct cross!
  ];
  assert.equal(
    resolveRoadGuidedSegment({ latitude: 59.9100, longitude: 10.7500 }, { latitude: 59.9100, longitude: 10.7503 }, detourLoop),
    null
  );
});

test('12. switches onto updated OSRM road geometry mid-flight without marker teleportation', () => {
  const coordinator = new SharedMarkerMotionCoordinator();
  coordinator.updateUsers([
    { userId: 'peer', latitude: 59.9100, longitude: 10.7500, speedMps: 12, timestampMs: T0 },
  ], 1000);
  coordinator.updateUsers([
    { userId: 'peer', latitude: 59.9120, longitude: 10.7530, speedMps: 12, timestampMs: T0 + 8000 },
  ], 9000);

  // Mid-flight straight-line (OSRM hasn't resolved yet)
  const beforeRoute = coordinator.stepAll(12_000).frames.get('peer')!;
  assert.equal(beforeRoute.isRoadGuided, false);

  // OSRM route arrives mid-flight at 12_000ms
  const roadPolyline: [number, number][] = [
    [10.7500, 59.9100],
    [10.7500, 59.9120],
    [10.7530, 59.9120],
  ];
  coordinator.setRoadRouteCoordinates(roadPolyline, 12_000);

  const immediatelyAfterRoute = coordinator.stepAll(12_000).frames.get('peer')!;
  const jumpMeters = haversineDistanceMeters(
    beforeRoute.latitude,
    beforeRoute.longitude,
    immediatelyAfterRoute.latitude,
    immediatelyAfterRoute.longitude
  );
  assert.ok(jumpMeters < 0.05, `Expected zero teleportation on mid-flight road update, jumped ${jumpMeters}m`);
  assert.equal(immediatelyAfterRoute.isRoadGuided, true);

  // Also test direct helper updateMarkerRoadGeometry back to straight line on route clear
  const clearedState = updateMarkerRoadGeometry(coordinator.getState('peer')!, null, 13_000);
  assert.equal(clearedState.roadGuideActive, false);
});

test('14 & 15. SharedMarkerMotionCoordinator isolates multiple users, handles pause/removal, and resets cleanly', () => {
  const coordinator = new SharedMarkerMotionCoordinator();

  coordinator.updateUsers([
    { userId: 'alice', latitude: 59.9100, longitude: 10.7500, speedMps: 6, timestampMs: T0 },
    { userId: 'bob', latitude: 59.9200, longitude: 10.7600, speedMps: 6, timestampMs: T0 },
  ], 1000);

  coordinator.updateUsers([
    { userId: 'alice', latitude: 59.9110, longitude: 10.7500, speedMps: 6, timestampMs: T0 + 5000 },
    { userId: 'bob', latitude: 59.9210, longitude: 10.7600, speedMps: 6, timestampMs: T0 + 5000 },
  ], 6000);

  // Alice paused mid-flight while Bob keeps animating smoothly
  coordinator.updateUsers([
    { userId: 'alice', latitude: 59.9110, longitude: 10.7500, speedMps: 6, timestampMs: T0 + 5000, isPaused: true },
    { userId: 'bob', latitude: 59.9210, longitude: 10.7600, speedMps: 6, timestampMs: T0 + 5000, isPaused: false },
  ], 8000);

  const step1 = coordinator.stepAll(8500);
  assert.equal(step1.frames.get('alice')!.isAnimating, false);
  assert.equal(step1.frames.get('bob')!.isAnimating, true);
  assert.equal(step1.hasActiveAnimations, true);

  // Bob removed from participant list -> deleted immediately without affecting Alice
  coordinator.updateUsers([
    { userId: 'alice', latitude: 59.9110, longitude: 10.7500, speedMps: 6, timestampMs: T0 + 5000, isPaused: true },
  ], 9000);
  assert.equal(coordinator.getState('bob'), undefined);
  assert.ok(coordinator.getState('alice'));

  // Session switch / unmount reset
  coordinator.resetAll();
  assert.equal(coordinator.stepAll(9500).frames.size, 0);
  assert.equal(clearMarkerMotion().hasPosition, false);
});

test('16. reconciles cleanly on foreground resume and clears stale queued buffer', () => {
  let state = pushMarkerTarget(createMarkerMotionState(), {
    latitude: 59.9100,
    longitude: 10.7500,
    speedMps: 10,
    timestampMs: T0,
  }, 1000);
  state = pushMarkerTarget(state, {
    latitude: 59.9110,
    longitude: 10.7500,
    speedMps: 10,
    timestampMs: T0 + 5000,
  }, 6000);
  state = pushMarkerTarget(state, {
    latitude: 59.9120,
    longitude: 10.7500,
    speedMps: 10,
    timestampMs: T0 + 10_000,
  }, 6500);
  assert.equal(state.targetQueue.length, 1);

  const resumed = reconcileMarkerOnResume(state, {
    latitude: 59.9220,
    longitude: 10.7600,
    headingDegrees: 30,
    speedMps: 12,
    timestampMs: T0 + 62_000,
  }, 63_000);
  assert.equal(resumed.currentLat, 59.9220);
  assert.equal(resumed.currentLng, 10.7600);
  assert.equal(resumed.isAnimating, false);
  assert.equal(resumed.targetQueue.length, 0);
  assert.equal(resumed.currentHeadingDegrees, 30);
});

test('17. camera follow helper applies deadzone, respects user pan/zoom gestures, and protects easeTo recenter', () => {
  // Initial center snaps to z=16
  assert.deepEqual(
    decideLiveCameraFollow({
      mode: 'live',
      followCurrentPosition: true,
      hasAutoCentered: false,
      isUserInteracting: false,
      isProgrammaticAnimating: false,
      nowMs: 1000,
      gestureCooldownUntilMs: 0,
      lastCameraUpdateMs: 0,
      targetLat: 59.9100,
      targetLng: 10.7500,
      currentCenterLat: 0,
      currentCenterLng: 0,
      currentZoom: 2,
    }),
    { kind: 'initial_center', center: [10.7500, 59.9100], zoom: 16 }
  );

  // Sub-pixel / sub-0.4m jitter -> suppressed ('none')
  assert.deepEqual(
    decideLiveCameraFollow({
      mode: 'live',
      followCurrentPosition: true,
      hasAutoCentered: true,
      isUserInteracting: false,
      isProgrammaticAnimating: false,
      nowMs: 2000,
      gestureCooldownUntilMs: 0,
      lastCameraUpdateMs: 1950,
      targetLat: 59.910001,
      targetLng: 10.750001,
      currentCenterLat: 59.9100,
      currentCenterLng: 10.7500,
      currentZoom: 16,
    }),
    { kind: 'none' }
  );

  // Perceptible movement (>= 1.25px and >= 0.4m) -> smoothly follows
  assert.deepEqual(
    decideLiveCameraFollow({
      mode: 'live',
      followCurrentPosition: true,
      hasAutoCentered: true,
      isUserInteracting: false,
      isProgrammaticAnimating: false,
      nowMs: 2000,
      gestureCooldownUntilMs: 0,
      lastCameraUpdateMs: 1950,
      targetLat: 59.9102,
      targetLng: 10.7500,
      currentCenterLat: 59.9100,
      currentCenterLng: 10.7500,
      currentZoom: 16,
    }),
    { kind: 'follow_jump', center: [10.7500, 59.9102] }
  );

  // Active user zoom/drag, gesture cooldown, or programmatic easeTo -> never overrides camera
  for (const overrides of [
    { isUserInteracting: true },
    { isProgrammaticAnimating: true },
    { gestureCooldownUntilMs: 2500 },
    { followCurrentPosition: false },
  ]) {
    assert.deepEqual(
      decideLiveCameraFollow({
        mode: 'live',
        followCurrentPosition: true,
        hasAutoCentered: true,
        isUserInteracting: false,
        isProgrammaticAnimating: false,
        nowMs: 2000,
        gestureCooldownUntilMs: 0,
        lastCameraUpdateMs: 1950,
        targetLat: 59.9120,
        targetLng: 10.7520,
        currentCenterLat: 59.9100,
        currentCenterLng: 10.7500,
        currentZoom: 16,
        ...overrides,
      }),
      { kind: 'none' }
    );
  }
});

test('18. shortest-angle rotation wraps 355 <-> 5 cleanly and preserves Layer A / Layer B isolation', () => {
  assert.equal(normalizeAngleDegrees(-10), 350);
  assert.equal(shortestAngleDeltaDegrees(355, 5), 10);
  assert.equal(shortestAngleDeltaDegrees(5, 355), -10);
  assert.equal(lerpAngleDegrees(355, 5, 0.5), 0);
  assert.equal(lerpAngleDegrees(5, 355, 0.5), 0);

  const sample = (offsetSec: number, lat: number, lng: number, accuracy = 8, speed: number | null = 15): GpsSample => ({
    latitude: lat,
    longitude: lng,
    timestamp: T0 + offsetSec * 1000,
    accuracy,
    altitude: 10,
    speed,
    heading: null,
  });

  // Layer B filtered route preserves exact real coordinates & timestamps even if Layer C interpolates/curves visually
  const raw = [
    sample(0, 59.9100, 10.7500, 8, 38),
    sample(5, 59.91175, 10.7500, 8, 39),
    sample(10, 59.9500, 10.7500, 200, 40),
    sample(15, 59.91350, 10.7500, 8, 39),
  ];
  const filtered = buildFilteredRoutePoints(raw);
  assert.equal(filtered.length, 3);
  assert.equal(filtered[1].sample.latitude, 59.91175);
  assert.equal(filtered[1].sample.timestamp, T0 + 5000);

  // Web publisher outputs exact raw GPS coords (never road-snapped, never buffered/interpolated)
  const now = T0 + 10_000;
  const tracker = createPublishSampleTrackerState();
  const s0 = sample(0, 59.9100, 10.7500, 8, 5);
  const d0 = evaluatePublishSample(tracker, s0, now);
  assert.equal(d0.kind, 'publish');
  if (d0.kind === 'publish') {
    recordPublishedSample(tracker, s0, d0.normalizedSample, now);
  }

  const move = sample(6, 59.91072, 10.7500, 8, 13.3);
  const dMove = evaluatePublishSample(tracker, move, now + 6_000);
  assert.equal(dMove.kind, 'publish');
  if (dMove.kind === 'publish') {
    assert.equal(dMove.normalizedSample.latitude, 59.91072);
    assert.equal(dMove.normalizedSample.longitude, 10.7500);
    assert.equal(dMove.normalizedSample.timestamp, T0 + 6_000);
  }
});
