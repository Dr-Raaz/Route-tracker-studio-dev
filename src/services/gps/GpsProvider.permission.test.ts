import test from 'node:test';
import assert from 'node:assert/strict';
import type { GpsError, GpsSample } from '../../types/gps';
import { LIVE_GPS_FUTURE_TOLERANCE_MS } from '../../utils/liveGpsValidation';
import {
  createNativeSampleDeliverer,
  DevTestGpsProvider,
  resolveNativeGpsPermissionStatus,
} from './GpsProvider';

test('native GPS permission distinguishes precise location', () => {
  assert.equal(resolveNativeGpsPermissionStatus({ location: 'granted', coarseLocation: 'granted' }), 'granted');
});

test('native GPS permission distinguishes approximate-only location', () => {
  assert.equal(resolveNativeGpsPermissionStatus({ location: 'denied', coarseLocation: 'granted' }), 'approximate');
});

test('native GPS permission reports denied when both permissions are denied', () => {
  assert.equal(resolveNativeGpsPermissionStatus({ location: 'denied', coarseLocation: 'denied' }), 'denied');
});

test('native GPS permission remains prompt when permission has not been requested', () => {
  assert.equal(resolveNativeGpsPermissionStatus({ location: 'prompt', coarseLocation: 'prompt' }), 'prompt');
});

test('native sample deliverer does not advance lastDeliveredAt for future or invalid timestamps', () => {
  let fakeNow = 1_800_000_000_000;
  const delivered: GpsSample[] = [];
  const errors: GpsError[] = [];

  const deliver = createNativeSampleDeliverer(
    5000,
    {
      onSample: (sample) => delivered.push(sample),
      onError: (error) => errors.push(error),
    },
    () => fakeNow
  );

  const make = (timestamp: number, latOffset = 0): GpsSample => ({
    latitude: 37.8 + latOffset,
    longitude: -122.45,
    timestamp,
    accuracy: 5,
    altitude: 10,
    speed: 2,
    heading: 90,
  });

  // Initial valid sample latches lastDeliveredAt = fakeNow
  deliver(make(fakeNow, 0));
  assert.equal(delivered.length, 1);

  // Invalid non-positive timestamp emits error and does not advance lastDeliveredAt
  deliver(make(0, 0.0001));
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, 'INVALID_SAMPLE');

  // Invalid future timestamp (> now + 30s) is forwarded without latching lastDeliveredAt
  fakeNow += 5000;
  const futureSample = make(fakeNow + LIVE_GPS_FUTURE_TOLERANCE_MS + 60_000, 0.0002);
  deliver(futureSample);
  assert.equal(delivered.length, 2);
  assert.equal(delivered[1].timestamp, futureSample.timestamp);

  // Next valid current-time sample is NOT blocked by the earlier future timestamp
  const validNext = make(fakeNow, 0.0003);
  deliver(validNext);
  assert.equal(delivered.length, 3);
  assert.equal(delivered[2].timestamp, fakeNow);

  // Duplicate and sub-interval valid samples are still suppressed
  deliver(make(fakeNow, 0.0004));
  fakeNow += 1000;
  deliver(make(fakeNow, 0.0005));
  assert.equal(delivered.length, 3);
});

test('native sample deliverer does not drop real-time samples after a sample within the +30s future tolerance', () => {
  let fakeNow = 1_800_000_000_000;
  const delivered: GpsSample[] = [];
  const errors: GpsError[] = [];

  const deliver = createNativeSampleDeliverer(
    5000,
    {
      onSample: (sample) => delivered.push(sample),
      onError: (error) => errors.push(error),
    },
    () => fakeNow
  );

  const make = (timestamp: number, latOffset = 0): GpsSample => ({
    latitude: 37.8 + latOffset,
    longitude: -122.45,
    timestamp,
    accuracy: 5,
    altitude: 10,
    speed: 2,
    heading: 90,
  });

  // Initial valid sample at fakeNow
  deliver(make(fakeNow, 0));
  assert.equal(delivered.length, 1);

  // Sample 20s ahead of wall clock (within +30s tolerance) is delivered with timestamp clamped to fakeNow
  fakeNow += 5000;
  const aheadWithinTolerance = make(fakeNow + 20_000, 0.0001);
  deliver(aheadWithinTolerance);
  assert.equal(delivered.length, 2);
  assert.equal(delivered[1].timestamp, fakeNow);
  assert.equal(delivered[1].latitude, aheadWithinTolerance.latitude);

  // Sub-interval sample 1s later is still throttled in wall-clock time
  fakeNow += 1000;
  deliver(make(fakeNow, 0.0002));
  assert.equal(delivered.length, 2);

  // Exact duplicate of the ahead sample after 5s wall time is suppressed
  fakeNow += 4000;
  deliver(aheadWithinTolerance);
  assert.equal(delivered.length, 2);

  // Subsequent real-time sample (fakeNow, earlier than aheadWithinTolerance.timestamp) is NOT dropped
  deliver(make(fakeNow, 0.0003));
  assert.equal(delivered.length, 3);
  assert.equal(delivered[2].timestamp, fakeNow);
  assert.equal(errors.length, 0);
});

test('DevTestGpsProvider keeps emitted timestamps synchronized with real wall-clock time across cycles', async (t) => {
  const provider = new DevTestGpsProvider(2);
  let stop = () => {};
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  t.after(() => {
    if (timeoutId !== undefined) {
      globalThis.clearTimeout(timeoutId);
      timeoutId = undefined;
    }
    stop();
  });

  const initial = await provider.requestInitialPosition();
  const samples: GpsSample[] = [initial];

  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        if (timeoutId !== undefined) {
          globalThis.clearTimeout(timeoutId);
          timeoutId = undefined;
        }
        stop();
        if (error) reject(error);
        else resolve();
      };

      timeoutId = globalThis.setTimeout(() => {
        finish(new Error(`Timed out waiting for 20 DevTestGpsProvider samples (received ${samples.length}).`));
      }, 2000);

      stop = provider.startWatching(
        { targetIntervalMs: 5000, highAccuracy: true, background: false },
        {
          onSample: (sample) => {
            samples.push(sample);
            if (samples.length >= 20) {
              finish();
            }
          },
          onError: (err) => {
            finish(new Error(`Unexpected DevTestGpsProvider error: ${err.message}`));
          },
        }
      );
    });
  } finally {
    stop();
  }

  assert.equal(samples.length, 20);
  const nowAfter = Date.now();
  for (let i = 0; i < samples.length; i++) {
    assert.ok(samples[i].timestamp <= nowAfter + 1000, `sample ${i} drifted into the future`);
    assert.ok(nowAfter - samples[i].timestamp < 10_000, `sample ${i} is unexpectedly stale`);
    if (i > 0) {
      assert.ok(samples[i].timestamp > samples[i - 1].timestamp, `sample ${i} must be strictly monotonic`);
    }
  }
});
