import test from 'node:test';
import assert from 'node:assert/strict';
import type { GpsSample } from '../types/gps';
import { clampFutureToleranceSample, validateLiveGpsSample } from './liveGpsValidation';

const now = 1_800_000_000_000;
const sample: GpsSample = {
  latitude: 59.91, longitude: 10.75, timestamp: now - 5_000,
  accuracy: 12, altitude: null, speed: 1.2, heading: 90,
};

test('accepts a fresh, valid GPS measurement', () => {
  assert.equal(validateLiveGpsSample(sample, now), null);
});

test('rejects invalid coordinates', () => {
  assert.match(validateLiveGpsSample({ ...sample, latitude: 91 }, now) ?? '', /invalid coordinates/i);
});

test('rejects stale measurements older than two minutes', () => {
  assert.match(validateLiveGpsSample({ ...sample, timestamp: now - 120_001 }, now) ?? '', /stale/i);
});

test('rejects timestamps too far in the future', () => {
  assert.match(validateLiveGpsSample({ ...sample, timestamp: now + 30_001 }, now) ?? '', /ahead of device time/i);
});

test('rejects missing or invalid accuracy', () => {
  assert.match(validateLiveGpsSample({ ...sample, accuracy: Number.NaN }, now) ?? '', /accuracy is unavailable/i);
});

test('rejects extremely inaccurate measurements but accepts approximate GPS under the limit', () => {
  assert.equal(validateLiveGpsSample({ ...sample, accuracy: 900 }, now), null);
  assert.match(validateLiveGpsSample({ ...sample, accuracy: 5_001 }, now) ?? '', /too weak/i);
});

test('rejects invalid heading and speed', () => {
  assert.match(validateLiveGpsSample({ ...sample, heading: 361 }, now) ?? '', /invalid heading/i);
  assert.match(validateLiveGpsSample({ ...sample, speed: -1 }, now) ?? '', /invalid speed/i);
});

test('clampFutureToleranceSample clamps only timestamps within +30s tolerance', () => {
  assert.strictEqual(clampFutureToleranceSample(sample, now), sample);

  const atNow = { ...sample, timestamp: now };
  assert.strictEqual(clampFutureToleranceSample(atNow, now), atNow);

  const slightlyAhead = { ...sample, timestamp: now + 20_000 };
  const clamped = clampFutureToleranceSample(slightlyAhead, now);
  assert.equal(clamped.timestamp, now);
  assert.equal(clamped.latitude, slightlyAhead.latitude);

  const beyondTolerance = { ...sample, timestamp: now + 30_001 };
  assert.strictEqual(clampFutureToleranceSample(beyondTolerance, now), beyondTolerance);
});
