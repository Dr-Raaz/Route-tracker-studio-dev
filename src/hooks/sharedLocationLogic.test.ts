import test from 'node:test';
import assert from 'node:assert/strict';
import type { GpsSample } from '../types/gps';
import {
  createPublishSampleTrackerState,
  evaluatePublishSample,
  recordPublishedSample,
  shouldPollPauseStates,
  shouldPollSharedLocationViewer,
  shouldPublishSharedLocation,
} from './sharedLocationLogic';

const BASE_NOW = 1_800_000_000_000;

function makeSample(timestamp: number, overrides: Partial<GpsSample> = {}): GpsSample {
  return {
    latitude: 59.9139,
    longitude: 10.7522,
    timestamp,
    accuracy: 10,
    altitude: null,
    speed: 1.5,
    heading: 90,
    ...overrides,
  };
}

test('clamps +20s slightly future fix to wall-clock now so subsequent real-time samples continue publishing', () => {
  const tracker = createPublishSampleTrackerState();

  const futureFix = makeSample(BASE_NOW + 20_000, { latitude: 59.914 });
  const firstDecision = evaluatePublishSample(tracker, futureFix, BASE_NOW);
  assert.equal(firstDecision.kind, 'publish');
  assert.equal(firstDecision.normalizedSample.timestamp, BASE_NOW);
  assert.equal(firstDecision.capturedAtIso, new Date(BASE_NOW).toISOString());

  recordPublishedSample(tracker, futureFix, firstDecision.normalizedSample, BASE_NOW);

  // Duplicate delivery of the exact same +20s raw timestamp 5s later is dropped cleanly
  const dupDecision = evaluatePublishSample(tracker, futureFix, BASE_NOW + 5_000);
  assert.deepEqual(dupDecision, { kind: 'drop', reason: 'duplicate_ahead' });

  // A normal real-time GPS fix arriving 5s later (timestamp = BASE_NOW + 5_000 < BASE_NOW + 20_000 raw!)
  // is accepted because the ahead sample was clamped to BASE_NOW.
  const realtimeFix = makeSample(BASE_NOW + 5_000, { latitude: 59.915 });
  const secondDecision = evaluatePublishSample(tracker, realtimeFix, BASE_NOW + 5_000);
  assert.equal(secondDecision.kind, 'publish');
  assert.equal(secondDecision.normalizedSample.timestamp, BASE_NOW + 5_000);
});

test('preserves +30s future and -120s stale validation thresholds, throttling, and non-monotonic checks', () => {
  const tracker = createPublishSampleTrackerState();

  const tooFarFuture = makeSample(BASE_NOW + 30_001);
  const futureErr = evaluatePublishSample(tracker, tooFarFuture, BASE_NOW);
  assert.equal(futureErr.kind, 'invalid');
  assert.match(futureErr.error, /ahead of device time/i);

  const stale = makeSample(BASE_NOW - 120_001);
  const staleErr = evaluatePublishSample(tracker, stale, BASE_NOW);
  assert.equal(staleErr.kind, 'invalid');
  assert.match(staleErr.error, /stale/i);

  const validFirst = makeSample(BASE_NOW - 1_000);
  const d1 = evaluatePublishSample(tracker, validFirst, BASE_NOW);
  assert.equal(d1.kind, 'publish');
  recordPublishedSample(tracker, validFirst, d1.normalizedSample, BASE_NOW);

  // Out-of-order / duplicate timestamp rejected
  const olderFix = makeSample(BASE_NOW - 1_000);
  assert.deepEqual(evaluatePublishSample(tracker, olderFix, BASE_NOW + 6_000), {
    kind: 'drop',
    reason: 'non_monotonic',
  });

  // Throttled under 5000ms even with newer sample timestamp
  const fastFix = makeSample(BASE_NOW + 2_000);
  assert.deepEqual(evaluatePublishSample(tracker, fastFix, BASE_NOW + 4_999), {
    kind: 'drop',
    reason: 'throttled',
  });

  // Accepted once >= 5000ms elapsed
  const d2 = evaluatePublishSample(tracker, fastFix, BASE_NOW + 5_000);
  assert.equal(d2.kind, 'publish');
});

test('viewer polling is gated to open visible map while publishing remains active independently', () => {
  // User switched tab away from chat/map (refreshEnabled: false), active unpaused session exists
  assert.equal(
    shouldPollSharedLocationViewer({ refreshEnabled: false, isPageVisible: true, hasActiveSession: true }),
    false
  );
  assert.equal(
    shouldPollPauseStates({ refreshEnabled: false, isPageVisible: true, publishableSessionCount: 1 }),
    false
  );
  assert.equal(
    shouldPublishSharedLocation({ hasCurrentUser: true, unpausedSessionCount: 1 }),
    true
  );

  // Page hidden in background
  assert.equal(
    shouldPollSharedLocationViewer({ refreshEnabled: true, isPageVisible: false, hasActiveSession: true }),
    false
  );
  assert.equal(
    shouldPollPauseStates({ refreshEnabled: true, isPageVisible: false, publishableSessionCount: 1 }),
    false
  );

  // Shared map open & visible -> viewer and pause polling enabled
  assert.equal(
    shouldPollSharedLocationViewer({ refreshEnabled: true, isPageVisible: true, hasActiveSession: true }),
    true
  );
  assert.equal(
    shouldPollPauseStates({ refreshEnabled: true, isPageVisible: true, publishableSessionCount: 1 }),
    true
  );

  // Own location paused -> stop publishing
  assert.equal(
    shouldPublishSharedLocation({ hasCurrentUser: true, unpausedSessionCount: 0 }),
    false
  );
});
