import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clearMarkerMotion,
  createMarkerMotionState,
  haltMarkerMotion,
  lerpAngleDegrees,
  normalizeAngleDegrees,
  pushMarkerTarget,
  reconcileMarkerOnResume,
  SharedMarkerMotionCoordinator,
  shortestAngleDeltaDegrees,
  stepMarkerMotion,
} from './markerMotion';
import { buildFilteredRoutePoints } from './geo';
import {
  createPublishSampleTrackerState,
  evaluatePublishSample,
  recordPublishedSample,
} from '../hooks/sharedLocationLogic';
import type { GpsSample } from '../types/gps';

const T0 = 1_760_000_000_000;

test('1. interpolates own marker smoothly between real fixes and settles cleanly without overshooting', () => {
  let state = createMarkerMotionState();
  state = pushMarkerTarget(state, {
    latitude: 59.9100,
    longitude: 10.7500,
    accuracyMeters: 8,
    headingDegrees: 0,
    speedMps: 5,
    timestampMs: T0,
  }, 1000);

  let step = stepMarkerMotion(state, 1000);
  assert.equal(step.frame?.latitude, 59.9100);
  assert.equal(step.frame?.isAnimating, false);

  state = pushMarkerTarget(step.state, {
    latitude: 59.9110,
    longitude: 10.7520,
    accuracyMeters: 8,
    headingDegrees: 45,
    speedMps: 10,
    timestampMs: T0 + 1000,
  }, 2000);
  assert.equal(state.isAnimating, true);

  // Mid-animation at +460ms (approx 50% of 920ms adaptive duration)
  const mid = stepMarkerMotion(state, 2460);
  assert.ok(mid.frame);
  assert.ok(mid.frame.latitude > 59.9100 && mid.frame.latitude < 59.9110);
  assert.ok(mid.frame.longitude > 10.7500 && mid.frame.longitude < 10.7520);
  assert.equal(mid.frame.isAnimating, true);

  // After duration ends -> settles exactly on target, never extrapolating beyond
  const settled = stepMarkerMotion(mid.state, 3500);
  assert.equal(settled.frame?.latitude, 59.9110);
  assert.equal(settled.frame?.longitude, 10.7520);
  assert.equal(settled.frame?.isAnimating, false);
});

test('2. adapts animation duration smoothly across irregular 1s, 4s, and 7s GPS intervals', () => {
  let s1 = pushMarkerTarget(createMarkerMotionState(), {
    latitude: 59.9100,
    longitude: 10.7500,
    accuracyMeters: 8,
    speedMps: 5,
    timestampMs: T0,
  }, 1000);
  s1 = pushMarkerTarget(s1, {
    latitude: 59.9102,
    longitude: 10.7500,
    accuracyMeters: 8,
    speedMps: 5,
    timestampMs: T0 + 1000,
  }, 2000);
  assert.equal(s1.endTimeMs - s1.startTimeMs, 920);

  const s4 = pushMarkerTarget(
    pushMarkerTarget(createMarkerMotionState(), {
      latitude: 59.9100,
      longitude: 10.7500,
      accuracyMeters: 8,
      speedMps: 5,
      timestampMs: T0,
    }, 1000),
    {
      latitude: 59.9105,
      longitude: 10.7500,
      accuracyMeters: 8,
      speedMps: 5,
      timestampMs: T0 + 4000,
    },
    5000
  );
  // Clamped at 2200ms max so 4s/7s updates still feel responsive without lagging far behind
  assert.equal(s4.endTimeMs - s4.startTimeMs, 2200);
});

test('3. handles mid-flight target replacement seamlessly from current visual position without jumping', () => {
  let state = pushMarkerTarget(createMarkerMotionState(), {
    latitude: 59.9100,
    longitude: 10.7500,
    accuracyMeters: 6,
    headingDegrees: 0,
    speedMps: 10,
    timestampMs: T0,
  }, 1000);

  state = pushMarkerTarget(state, {
    latitude: 59.9120,
    longitude: 10.7500,
    accuracyMeters: 6,
    headingDegrees: 0,
    speedMps: 10,
    timestampMs: T0 + 2000,
  }, 2000);

  // Sample half-way through flight at 2920ms, then replace target mid-flight toward East
  const mid = stepMarkerMotion(state, 2920);
  const midLat = mid.frame!.latitude;
  assert.ok(midLat > 59.9105 && midLat < 59.9118);

  const redirected = pushMarkerTarget(state, {
    latitude: midLat,
    longitude: 10.7530,
    accuracyMeters: 6,
    headingDegrees: 90,
    speedMps: 10,
    timestampMs: T0 + 3000,
  }, 2920);

  assert.ok(Math.abs(redirected.fromLat - midLat) < 1e-7);
  assert.equal(redirected.fromLng, 10.7500);
  assert.equal(redirected.toLng, 10.7530);
});

test('4. rejects older or duplicate timestamp updates monotonically without snapping backward', () => {
  let state = pushMarkerTarget(createMarkerMotionState(), {
    latitude: 59.9100,
    longitude: 10.7500,
    timestampMs: T0 + 5000,
  }, 1000);
  state = pushMarkerTarget(state, {
    latitude: 59.9110,
    longitude: 10.7510,
    speedMps: 8,
    timestampMs: T0 + 10000,
  }, 2000);

  const older = pushMarkerTarget(state, {
    latitude: 59.9080,
    longitude: 10.7480,
    speedMps: 8,
    timestampMs: T0 + 4000,
  }, 2500);
  assert.equal(older, state);
  assert.equal(older.toLat, 59.9110);
});

test('5. terminates animation cleanly on signal loss / halt and recovers cleanly when signal returns', () => {
  let state = pushMarkerTarget(createMarkerMotionState(), {
    latitude: 59.9100,
    longitude: 10.7500,
    speedMps: 10,
    timestampMs: T0,
  }, 1000);
  const target = {
    latitude: 59.9120,
    longitude: 10.7500,
    speedMps: 10,
    timestampMs: T0 + 2000,
  };
  state = pushMarkerTarget(state, target, 2000);

  const mid = stepMarkerMotion(state, 2500);
  const frozen = haltMarkerMotion(mid.state);
  assert.equal(frozen.isAnimating, false);
  assert.equal(frozen.isHalted, true);
  const later = stepMarkerMotion(frozen, 9000);
  assert.equal(later.frame?.latitude, mid.frame?.latitude);
  assert.equal(later.frame?.isAnimating, false);

  // When signal flicker clears with the same authoritative target, motion resumes smoothly instead of staying stranded
  const recovered = pushMarkerTarget(later.state, target, 9100);
  assert.equal(recovered.isAnimating, true);
  assert.equal(recovered.isHalted, false);
  const settled = stepMarkerMotion(recovered, 10_500);
  assert.equal(settled.frame?.latitude, 59.9120);
  assert.equal(settled.frame?.isAnimating, false);
});

test('6. interpolates heading via shortest angular path across 355 <-> 5 and derives movement bearing', () => {
  assert.equal(normalizeAngleDegrees(-10), 350);
  assert.equal(shortestAngleDeltaDegrees(355, 5), 10);
  assert.equal(shortestAngleDeltaDegrees(5, 355), -10);
  assert.equal(lerpAngleDegrees(355, 5, 0.5), 0);
  assert.equal(lerpAngleDegrees(5, 355, 0.5), 0);

  let state = pushMarkerTarget(createMarkerMotionState(), {
    latitude: 59.9100,
    longitude: 10.7500,
    headingDegrees: 350,
    speedMps: 8,
    timestampMs: T0,
  }, 1000);

  // Move north-east without explicit heading -> derived ~45 deg; 350 -> 45 wraps clockwise (+55), not -305
  state = pushMarkerTarget(state, {
    latitude: 59.9110,
    longitude: 10.7520,
    headingDegrees: null,
    speedMps: 8,
    timestampMs: T0 + 2000,
  }, 3000);
  assert.ok(state.toHeadingDegrees !== null && state.toHeadingDegrees > 25 && state.toHeadingDegrees < 65);
  const mid = stepMarkerMotion(state, 3920);
  assert.ok(mid.frame && mid.frame.headingDegrees !== null);
  assert.ok(mid.frame.headingDegrees >= 350 || mid.frame.headingDegrees <= 65);
});

test('7. keeps marker and heading steady during stationary noise while allowing slow walking (~0.9 m/s)', () => {
  let state = pushMarkerTarget(createMarkerMotionState(), {
    latitude: 59.9139,
    longitude: 10.7522,
    accuracyMeters: 15,
    headingDegrees: 80,
    speedMps: 0.1,
    timestampMs: T0,
  }, 1000);

  // 2m micro-drift inside 15m accuracy circle with noisy bearing 240 deg & speed 0.2 -> suppressed!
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

  // Slow walking at 0.95 m/s -> allowed to move immediately!
  state = pushMarkerTarget(state, {
    latitude: 59.9140,
    longitude: 10.7522,
    accuracyMeters: 8,
    headingDegrees: 0,
    speedMps: 0.95,
    timestampMs: T0 + 10000,
  }, 11000);
  assert.equal(state.isStationary, false);
  assert.equal(state.toLat, 59.9140);
  assert.equal(state.isAnimating, true);
});

test('8 & 9 & 10. SharedMarkerMotionCoordinator isolates multiple users, cleans paused/removed users, and clears on unmount', () => {
  const coordinator = new SharedMarkerMotionCoordinator();

  coordinator.updateUsers([
    { userId: 'alice', latitude: 59.9100, longitude: 10.7500, speedMps: 6, timestampMs: T0 },
    { userId: 'bob', latitude: 59.9200, longitude: 10.7600, speedMps: 6, timestampMs: T0 },
  ], 1000);

  // Alice moves forward, Bob receives stale/out-of-order timestamp
  coordinator.updateUsers([
    { userId: 'alice', latitude: 59.9110, longitude: 10.7500, speedMps: 6, timestampMs: T0 + 2000 },
    { userId: 'bob', latitude: 59.9000, longitude: 10.7000, speedMps: 6, timestampMs: T0 - 1000 },
  ], 3000);

  const step1 = coordinator.stepAll(3500);
  assert.equal(step1.hasActiveAnimations, true);
  assert.ok(step1.frames.get('alice')!.latitude > 59.9100);
  // Bob stayed untouched at 59.9200 despite older packet
  assert.equal(step1.frames.get('bob')!.latitude, 59.9200);
  assert.equal(step1.frames.get('bob')!.isAnimating, false);

  // Bob pauses / disappears from active list -> cleaned immediately without hurting Alice
  coordinator.updateUsers([
    { userId: 'alice', latitude: 59.9115, longitude: 10.7500, speedMps: 6, timestampMs: T0 + 4000 },
  ], 4500);
  assert.equal(coordinator.getState('bob'), undefined);
  assert.ok(coordinator.getState('alice'));

  // Unmount / session switch reset
  coordinator.resetAll();
  assert.equal(coordinator.stepAll(5000).frames.size, 0);
  assert.equal(clearMarkerMotion().hasPosition, false);
});

test('11. reconciles cleanly to authoritative position on foreground resume without stale cross-town sweep', () => {
  let state = pushMarkerTarget(createMarkerMotionState(), {
    latitude: 59.9100,
    longitude: 10.7500,
    speedMps: 10,
    timestampMs: T0,
  }, 1000);
  state = pushMarkerTarget(state, {
    latitude: 59.9120,
    longitude: 10.7500,
    speedMps: 10,
    timestampMs: T0 + 2000,
  }, 2000);

  // App resumes 60s later with authoritative position 1 km away -> snaps cleanly with isAnimating=false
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
  assert.equal(resumed.currentHeadingDegrees, 30);
});

test('12. enforces Layer A / Layer B / Layer C isolation across route points and web publishing', () => {
  const sample = (offsetSec: number, lat: number, lng: number, accuracy = 8, speed: number | null = 15): GpsSample => ({
    latitude: lat,
    longitude: lng,
    timestamp: T0 + offsetSec * 1000,
    accuracy,
    altitude: 10,
    speed,
    heading: null,
  });

  // Legitimate highway travel (~39 m/s = 140 km/h -> 195m in 5s) + multipath spike -> spike excluded, real points exact
  const raw = [
    sample(0, 59.9100, 10.7500, 8, 38),
    sample(5, 59.91175, 10.7500, 8, 39), // ~195m in 5s = 39 m/s
    sample(10, 59.9500, 10.7500, 200, 40), // ~4.2km jump in 5s with 200m accuracy -> rejected
    sample(15, 59.91350, 10.7500, 8, 39),
  ];
  const filtered = buildFilteredRoutePoints(raw);
  assert.equal(filtered.length, 3);
  assert.equal(filtered[1].sample.latitude, 59.91175);
  assert.equal(filtered[1].sample.timestamp, T0 + 5000);

  // Web publish tracker rejects impossible spike & never outputs interpolated coordinates
  const now = T0 + 10_000;
  const tracker = createPublishSampleTrackerState();
  const s0 = sample(0, 59.9100, 10.7500, 8, 5);
  const d0 = evaluatePublishSample(tracker, s0, now);
  assert.equal(d0.kind, 'publish');
  if (d0.kind === 'publish') {
    recordPublishedSample(tracker, s0, d0.normalizedSample, now);
  }

  // Spike: 10 km jump in 6 seconds -> rejected cleanly
  const spike = sample(6, 60.0000, 10.7500, 8, 5);
  const dSpike = evaluatePublishSample(tracker, spike, now + 6_000);
  assert.deepEqual(dSpike, { kind: 'drop', reason: 'kinematic_spike' });

  // Normal movement 6s later (~80m at ~13 m/s) publishes exact raw coordinates and derives bearing
  const move = sample(6, 59.91072, 10.7500, 8, 13.3);
  const dMove = evaluatePublishSample(tracker, move, now + 6_000);
  assert.equal(dMove.kind, 'publish');
  if (dMove.kind === 'publish') {
    assert.equal(dMove.normalizedSample.latitude, 59.91072);
    assert.equal(dMove.normalizedSample.longitude, 10.7500);
    assert.equal(dMove.normalizedSample.timestamp, T0 + 6_000);
    assert.ok(dMove.normalizedSample.heading !== null);
  }
});
