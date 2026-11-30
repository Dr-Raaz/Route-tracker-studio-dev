import test from 'node:test';
import assert from 'node:assert/strict';
import type { JourneyMetadata } from '../types/journey';
import {
  formatRecoveryError,
  mergeRecoveredJourneys,
  shouldReconcileOnResume,
} from './journeyRecoverySync';

function makeMeta(id: string, startedAt: number, name = `Journey ${id}`): JourneyMetadata {
  return {
    id,
    name,
    createdAt: startedAt,
    startedAt,
    endedAt: startedAt + 10_000,
    durationMs: 10_000,
    distanceMeters: 250,
    averageSpeedMps: 2.5,
    maxSpeedMps: 3.1,
    sampleCount: 3,
    filteredPointCount: 3,
    startLocation: null,
    endLocation: null,
    status: 'interrupted',
    source: 'gps',
    providerKind: 'android-fused-service',
    previewCoordinates: [],
    sampleRevision: 3,
    statisticsVersion: 1,
    finalizationToken: null,
  };
}

test('formatRecoveryError prioritizes explicit error strings and formats failure counts', () => {
  assert.equal(formatRecoveryError(0, []), null);
  assert.equal(formatRecoveryError(2, ['Bridge unavailable', 'Other']), 'Bridge unavailable');
  assert.equal(
    formatRecoveryError(1, []),
    '1 interrupted journey could not be recovered automatically and was preserved untouched.'
  );
  assert.equal(
    formatRecoveryError(3, []),
    '3 interrupted journeys could not be recovered automatically and were preserved untouched.'
  );
});

test('mergeRecoveredJourneys deduplicates by id and keeps descending chronological order', () => {
  const existing = [makeMeta('a', 1000, 'Old A'), makeMeta('b', 3000)];
  const incoming = [makeMeta('a', 1000, 'Updated A'), makeMeta('c', 2000)];
  const merged = mergeRecoveredJourneys(existing, incoming);

  assert.deepEqual(
    merged.map((m) => [m.id, m.name]),
    [
      ['b', 'Journey b'],
      ['c', 'Journey c'],
      ['a', 'Updated A'],
    ]
  );
});

test('shouldReconcileOnResume triggers for native Android idle sessions or prior recovery errors only', () => {
  assert.equal(
    shouldReconcileOnResume({
      isNativeAndroid: true,
      currentPhase: 'idle',
      hasRecoveryError: false,
    }),
    true
  );
  assert.equal(
    shouldReconcileOnResume({
      isNativeAndroid: true,
      currentPhase: 'recording',
      hasRecoveryError: false,
    }),
    false
  );
  assert.equal(
    shouldReconcileOnResume({
      isNativeAndroid: false,
      currentPhase: 'idle',
      hasRecoveryError: false,
    }),
    false
  );
  assert.equal(
    shouldReconcileOnResume({
      isNativeAndroid: false,
      currentPhase: 'error',
      hasRecoveryError: true,
    }),
    true
  );
});
