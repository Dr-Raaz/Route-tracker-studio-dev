import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import type { GpsProvider, GpsSample, GpsWatchCallbacks } from '../../types/gps';
import { IndexedDbService } from '../storage/IndexedDbService';
import { RecordingOwnership, type WebLockManagerLike } from './RecordingOwnership';
import { TrackingEngine } from './TrackingEngine';
import { calculateJourneyStatistics, CURRENT_STATISTICS_VERSION } from '../../utils/journeyStats';

let dbCounter = 0;
const nextDbName = () => `tracking-engine-test-${Date.now()}-${++dbCounter}`;

class TestLockManager implements WebLockManagerLike {
  private held = false;

  async request<T>(
    _name: string,
    _options: { mode: 'exclusive'; ifAvailable: true },
    callback: (lock: Lock | null) => T | PromiseLike<T>
  ): Promise<T> {
    if (this.held) return callback(null);
    this.held = true;
    try {
      return await callback({} as Lock);
    } finally {
      this.held = false;
    }
  }
}

class ControllableGpsProvider implements GpsProvider {
  readonly kind = 'browser-geolocation' as const;
  readonly supportsReliableBackgroundTracking = false;
  private callbacks: GpsWatchCallbacks | null = null;
  private readonly initial: GpsSample;

  constructor(initial: GpsSample) {
    this.initial = initial;
  }

  async checkPermission() {
    return 'granted' as const;
  }

  async requestInitialPosition() {
    return this.initial;
  }

  startWatching(_options: unknown, callbacks: GpsWatchCallbacks): () => void {
    this.callbacks = callbacks;
    return () => {
      this.callbacks = null;
    };
  }

  emitSample(sample: GpsSample): void {
    this.callbacks?.onSample(sample);
  }
}

function makeSample(index: number, baseTime = Date.now(), intervalMs = 5000): GpsSample {
  return {
    latitude: 37.8 + index * 0.00005,
    longitude: -122.45 + index * 0.00005,
    timestamp: baseTime + index * intervalMs,
    accuracy: 5,
    altitude: 12,
    speed: 2 + (index % 4),
    heading: 45,
  };
}

test('TrackingEngine records a long journey incrementally with exact canonical final statistics', async () => {
  // Keep simulated timestamps recent while preserving strict sample ordering.
  // A 1 ms interval models a compressed long run without tripping the live freshness guard.
  const baseTime = Date.now() - 5000;
  const totalSamples = 1200;
  const locks = new TestLockManager();
  const storage = new IndexedDbService(nextDbName(), new RecordingOwnership(() => locks));
  const ownership = new RecordingOwnership(() => locks);
  const provider = new ControllableGpsProvider(makeSample(0, baseTime));
  const engine = new TrackingEngine({ storage, ownership, liveProvider: provider });

  const started = await engine.startTracking({ useTestMode: false, customName: 'Long Endurance Run' });
  assert.equal(started, true);

  for (let i = 1; i < totalSamples; i++) {
    if (i === 400) {
      // Out-of-order timestamp rejected by route filter but preserved in rawSamples
      provider.emitSample(makeSample(200, baseTime, 1));
    } else if (i === 800) {
      // Implausible accuracy jump rejected by route filter
      provider.emitSample({ ...makeSample(i, baseTime), latitude: 38.9, accuracy: 450 });
    } else {
      provider.emitSample(makeSample(i, baseTime, 1));
    }
  }

  const liveSnapshot = engine.getSnapshot();
  assert.equal(liveSnapshot.rawSamples.length, totalSamples);
  assert.equal(liveSnapshot.filteredPoints.length, totalSamples - 2);

  const saved = await engine.stopTracking();
  assert.ok(saved);
  assert.equal(saved.status, 'completed');
  assert.equal(saved.name, 'Long Endurance Run');
  assert.equal(saved.sampleCount, totalSamples);
  assert.equal(saved.filteredPointCount, totalSamples - 2);
  assert.equal(saved.rawSamples.length, totalSamples);

  const canonical = calculateJourneyStatistics(
    saved.rawSamples,
    saved.startedAt,
    saved.endedAt!,
    CURRENT_STATISTICS_VERSION
  );
  assert.equal(saved.distanceMeters, canonical.distanceMeters);
  assert.equal(saved.maxSpeedMps, canonical.maxSpeedMps);
  assert.deepEqual(saved.previewCoordinates, canonical.previewCoordinates);
  assert.ok(Math.abs(liveSnapshot.distanceMeters - canonical.distanceMeters) < 1e-9);

  // Verify ownership lock was released and persisted data matches
  const stored = await storage.getJourneySnapshot(saved.id);
  assert.equal(stored?.records.length, totalSamples);
  assert.equal(stored?.metadata.sampleRevision, totalSamples);
  const nextLease = await ownership.tryAcquire();
  assert.ok(nextLease);
  await nextLease.release();

  engine.cleanup();
  storage.close();
});

test('TrackingEngine retries failed persistence and lost acknowledgements without duplicating samples', async () => {
  // Keep all retry-test samples within the live 120-second freshness window.
  const baseTime = Date.now() - 20_000;
  const locks = new TestLockManager();
  const realStorage = new IndexedDbService(nextDbName(), new RecordingOwnership(() => locks));
  const ownership = new RecordingOwnership(() => locks);
  const provider = new ControllableGpsProvider(makeSample(0, baseTime));

  let failSecondAppendOnce = true;
  let loseThirdAckOnce = true;
  let failFinalizationOnce = true;

  const flakyStorage: typeof realStorage = Object.create(realStorage);
  flakyStorage.appendSampleAndMeta = async (journeyId, ordinal, capturedAt, sample, checkpoint) => {
    if (ordinal === 1 && failSecondAppendOnce) {
      failSecondAppendOnce = false;
      throw new Error('Simulated transient IndexedDB write failure');
    }
    const result = await realStorage.appendSampleAndMeta(journeyId, ordinal, capturedAt, sample, checkpoint);
    if (ordinal === 2 && loseThirdAckOnce) {
      loseThirdAckOnce = false;
      // Commit succeeded in IndexedDB, but caller lost the acknowledgement
      throw new Error('Simulated lost caller acknowledgement');
    }
    return result;
  };
  flakyStorage.finalizeJourney = async (meta, token, revision) => {
    if (failFinalizationOnce) {
      failFinalizationOnce = false;
      throw new Error('Simulated transient finalization failure');
    }
    return realStorage.finalizeJourney(meta, token, revision);
  };

  const engine = new TrackingEngine({ storage: flakyStorage, ownership, liveProvider: provider });
  assert.equal(await engine.startTracking({ useTestMode: false }), true);

  provider.emitSample(makeSample(1, baseTime));
  provider.emitSample(makeSample(2, baseTime));

  // Wait for async drainWrites queue to hit the simulated failure
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.match(engine.getSnapshot().persistenceError ?? '', /Simulated transient IndexedDB write failure/);
  assert.equal(engine.getSnapshot().persistedSampleCount, 1);

  // Additional sample arrives while persistence error is present
  provider.emitSample(makeSample(3, baseTime));

  // Retry persistence during recording: fails on ordinal 2's lost ack after committing ordinal 1 & 2
  await assert.rejects(() => engine.retryPersistence(), /Simulated lost caller acknowledgement/);
  assert.equal(engine.getSnapshot().persistedSampleCount, 2);

  // Second retry reconciles ordinal 2 ('already-committed') and drains ordinal 3 without duplication
  await engine.retryPersistence();
  assert.equal(engine.getSnapshot().persistedSampleCount, 4);
  assert.equal(engine.getSnapshot().persistenceError, null);

  // Stop fails once during finalization, keeping lock and pending state
  await assert.rejects(() => engine.stopTracking(), /Simulated transient finalization failure/);
  assert.equal(engine.getSnapshot().phase, 'error');
  assert.equal(engine.getSnapshot().finalizationPending, true);
  assert.equal(await ownership.tryAcquire(), null);

  // Retry finalization succeeds, returns complete journey, and releases lock
  const saved = await engine.retryPersistence();
  assert.ok(saved);
  assert.equal(saved.status, 'completed');
  assert.equal(saved.sampleCount, 4);
  assert.equal(saved.rawSamples.length, 4);

  const snapshot = await realStorage.getJourneySnapshot(saved.id);
  assert.equal(snapshot?.records.length, 4);
  assert.deepEqual(snapshot?.records.map((r) => r.ordinal), [0, 1, 2, 3]);

  const lease = await ownership.tryAcquire();
  assert.ok(lease);
  await lease.release();

  engine.cleanup();
  realStorage.close();
});
