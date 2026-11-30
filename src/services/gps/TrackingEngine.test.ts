import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import type { GpsError, GpsProvider, GpsSample, GpsWatchCallbacks } from '../../types/gps';
import { IndexedDbService } from '../storage/IndexedDbService';
import { RecordingOwnership, type WebLockManagerLike } from './RecordingOwnership';
import { TrackingEngine } from './TrackingEngine';
import { createNativeSampleDeliverer, DevTestGpsProvider } from './GpsProvider';
import { calculateJourneyStatistics, CURRENT_STATISTICS_VERSION } from '../../utils/journeyStats';
import { LIVE_GPS_FUTURE_TOLERANCE_MS, LIVE_GPS_MAX_AGE_MS } from '../../utils/liveGpsValidation';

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
  private initial: GpsSample;

  constructor(initial: GpsSample) {
    this.initial = initial;
  }

  setInitial(sample: GpsSample): void {
    this.initial = sample;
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

  emitAvailability(available: boolean): void {
    this.callbacks?.onAvailabilityChanged?.(available);
  }

  emitError(error: GpsError): void {
    this.callbacks?.onError(error);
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

function waitForState(
  engine: TrackingEngine,
  predicate: (snapshot: ReturnType<TrackingEngine['getSnapshot']>) => boolean,
  timeoutMs = 2000
): Promise<ReturnType<TrackingEngine['getSnapshot']>> {
  const current = engine.getSnapshot();
  if (predicate(current)) return Promise.resolve(current);

  return new Promise((resolve, reject) => {
    let settled = false;
    let unsubscribe = () => {};
    const timer = globalThis.setTimeout(() => {
      if (settled) return;
      settled = true;
      unsubscribe();
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for expected TrackingEngine state.`));
    }, timeoutMs);

    unsubscribe = engine.subscribe((snapshot) => {
      if (settled || !predicate(snapshot)) return;
      settled = true;
      globalThis.clearTimeout(timer);
      unsubscribe();
      resolve(snapshot);
    });
  });
}

test('TrackingEngine records a long journey incrementally with exact canonical final statistics', async (t) => {
  // Keep simulated timestamps recent while preserving strict sample ordering.
  // A 1 ms interval models a compressed long run without tripping the live freshness guard.
  const baseTime = Date.now() - 5000;
  const totalSamples = 1200;
  const expectedRawSamples = totalSamples - 1;
  const expectedFilteredPoints = totalSamples - 2;
  const locks = new TestLockManager();
  const storage = new IndexedDbService(nextDbName(), new RecordingOwnership(() => locks));
  const ownership = new RecordingOwnership(() => locks);
  const provider = new ControllableGpsProvider(makeSample(0, baseTime));
  const engine = new TrackingEngine({ storage, ownership, liveProvider: provider });
  t.after(() => {
    engine.cleanup();
    storage.close();
  });

  const started = await engine.startTracking({ useTestMode: false, customName: 'Long Endurance Run' });
  assert.equal(started, true);

  for (let i = 1; i < totalSamples; i++) {
    if (i === 400) {
      // Out-of-order timestamp is rejected at live ingestion before entering rawSamples
      provider.emitSample(makeSample(200, baseTime, 1));
    } else if (i === 800) {
      // Implausible accuracy jump is recorded in rawSamples but rejected by route filter
      provider.emitSample({ ...makeSample(i, baseTime, 1), latitude: 38.9, accuracy: 450 });
    } else {
      provider.emitSample(makeSample(i, baseTime, 1));
    }
  }

  const liveSnapshot = engine.getSnapshot();
  assert.equal(liveSnapshot.rawSamples.length, expectedRawSamples);
  assert.equal(liveSnapshot.filteredPoints.length, expectedFilteredPoints);

  const saved = await engine.stopTracking();
  assert.ok(saved);
  assert.equal(saved.status, 'completed');
  assert.equal(saved.name, 'Long Endurance Run');
  assert.equal(saved.sampleCount, expectedRawSamples);
  assert.equal(saved.filteredPointCount, expectedFilteredPoints);
  assert.equal(saved.rawSamples.length, expectedRawSamples);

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
  assert.equal(stored?.records.length, expectedRawSamples);
  assert.equal(stored?.metadata.sampleRevision, expectedRawSamples);
  const nextLease = await ownership.tryAcquire();
  assert.ok(nextLease);
  await nextLease.release();
});

test('TrackingEngine retries failed persistence and lost acknowledgements without duplicating samples', async (t) => {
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
  t.after(() => {
    engine.cleanup();
    realStorage.close();
  });

  assert.equal(await engine.startTracking({ useTestMode: false }), true);

  provider.emitSample(makeSample(1, baseTime));
  provider.emitSample(makeSample(2, baseTime));

  // Wait deterministically for async drainWrites queue to emit the simulated failure
  const failedSnapshot = await waitForState(engine, (snapshot) => snapshot.persistenceError !== null);
  assert.match(failedSnapshot.persistenceError ?? '', /Simulated transient IndexedDB write failure/);
  assert.equal(failedSnapshot.persistedSampleCount, 1);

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
});

test('TrackingEngine rejects stale or future initial GPS fixes in locateOnce and startTracking while retaining last valid location', async (t) => {
  const locks = new TestLockManager();
  const storage = new IndexedDbService(nextDbName(), new RecordingOwnership(() => locks));
  const ownership = new RecordingOwnership(() => locks);
  const validInitial = makeSample(0, Date.now() - 10_000);
  const provider = new ControllableGpsProvider(validInitial);
  const engine = new TrackingEngine({ storage, ownership, liveProvider: provider });
  t.after(() => {
    engine.cleanup();
    storage.close();
  });

  // Establish a valid initial position first
  const located = await engine.locateOnce(false);
  assert.deepEqual(located, validInitial);
  assert.deepEqual(engine.getSnapshot().latestSample, validInitial);

  // Stale initial fix (>120s) is rejected by locateOnce and retains previous latestSample
  provider.setInitial(makeSample(0, Date.now() - LIVE_GPS_MAX_AGE_MS - 5000));
  assert.equal(await engine.locateOnce(false), null);
  assert.equal(engine.getSnapshot().error?.code, 'INVALID_SAMPLE');
  assert.deepEqual(engine.getSnapshot().latestSample, validInitial);

  // Future initial fix (>30s) is rejected by locateOnce and retains previous latestSample
  provider.setInitial(makeSample(0, Date.now() + LIVE_GPS_FUTURE_TOLERANCE_MS + 5000));
  assert.equal(await engine.locateOnce(false), null);
  assert.equal(engine.getSnapshot().error?.code, 'INVALID_SAMPLE');
  assert.deepEqual(engine.getSnapshot().latestSample, validInitial);

  // Stale initial fix (>120s) is rejected by startTracking, retains latestSample, and releases ownership lock
  provider.setInitial(makeSample(0, Date.now() - LIVE_GPS_MAX_AGE_MS - 5000));
  assert.equal(await engine.startTracking({ useTestMode: false }), false);
  assert.equal(engine.getSnapshot().phase, 'error');
  assert.equal(engine.getSnapshot().error?.code, 'INVALID_SAMPLE');
  assert.equal(engine.getSnapshot().activeJourneyId, null);
  assert.deepEqual(engine.getSnapshot().latestSample, validInitial);
  assert.equal((await storage.listJourneys()).length, 0);
  const leaseAfterStaleStart = await ownership.tryAcquire();
  assert.ok(leaseAfterStaleStart);
  await leaseAfterStaleStart.release();

  // Future initial fix (>30s) is rejected by startTracking, retains latestSample, and releases ownership lock
  provider.setInitial(makeSample(0, Date.now() + LIVE_GPS_FUTURE_TOLERANCE_MS + 5000));
  assert.equal(await engine.startTracking({ useTestMode: false }), false);
  assert.equal(engine.getSnapshot().phase, 'error');
  assert.equal(engine.getSnapshot().error?.code, 'INVALID_SAMPLE');
  assert.equal(engine.getSnapshot().activeJourneyId, null);
  assert.deepEqual(engine.getSnapshot().latestSample, validInitial);
  assert.equal((await storage.listJourneys()).length, 0);
  const leaseAfterFutureStart = await ownership.tryAcquire();
  assert.ok(leaseAfterFutureStart);
  await leaseAfterFutureStart.release();

  // Ownership lock was released so retrying startTracking with a fresh sample succeeds
  const freshStartSample = makeSample(1, Date.now() - 5000);
  provider.setInitial(freshStartSample);
  assert.equal(await engine.startTracking({ useTestMode: false }), true);
  assert.equal(engine.getSnapshot().phase, 'recording');
  assert.deepEqual(engine.getSnapshot().latestSample, freshStartSample);
  const saved = await engine.stopTracking();
  assert.ok(saved);
  assert.equal(saved.sampleCount, 1);
});

test('TrackingEngine retains last valid location during GPS/network interruptions and recovers on fresh monotonic fix', async (t) => {
  const baseTime = Date.now() - 25_000;
  const locks = new TestLockManager();
  const storage = new IndexedDbService(nextDbName(), new RecordingOwnership(() => locks));
  const ownership = new RecordingOwnership(() => locks);
  const s0 = makeSample(0, baseTime);
  const s1 = makeSample(1, baseTime); // baseTime + 5000 = now - 20_000
  const provider = new ControllableGpsProvider(s0);
  const engine = new TrackingEngine({ storage, ownership, liveProvider: provider });
  t.after(() => {
    engine.cleanup();
    storage.close();
  });

  assert.equal(await engine.startTracking({ useTestMode: false }), true);
  provider.emitSample(s1);
  assert.deepEqual(engine.getSnapshot().latestSample, s1);
  assert.equal(engine.getSnapshot().rawSamples.length, 2);
  assert.equal(engine.getSnapshot().isSignalLost, false);

  // 1. Transient watch error sets signal lost while retaining s1
  provider.emitError({
    code: 'POSITION_UNAVAILABLE',
    message: 'GPS signal temporarily unavailable.',
    timestamp: Date.now(),
  });
  assert.equal(engine.getSnapshot().isSignalLost, true);
  assert.equal(engine.getSnapshot().error?.code, 'POSITION_UNAVAILABLE');
  assert.deepEqual(engine.getSnapshot().latestSample, s1);

  // 2. Stale (>120s), future (>30s), duplicate, and out-of-order samples are all rejected while retaining s1
  provider.emitSample(makeSample(0, Date.now() - LIVE_GPS_MAX_AGE_MS - 10_000));
  assert.equal(engine.getSnapshot().error?.code, 'INVALID_SAMPLE');
  assert.equal(engine.getSnapshot().isSignalLost, true);
  assert.equal(engine.getSnapshot().rawSamples.length, 2);
  assert.deepEqual(engine.getSnapshot().latestSample, s1);

  provider.emitSample(makeSample(0, Date.now() + LIVE_GPS_FUTURE_TOLERANCE_MS + 10_000));
  assert.equal(engine.getSnapshot().error?.code, 'INVALID_SAMPLE');
  assert.equal(engine.getSnapshot().isSignalLost, true);
  assert.equal(engine.getSnapshot().rawSamples.length, 2);
  assert.deepEqual(engine.getSnapshot().latestSample, s1);

  provider.emitSample({ ...s1, latitude: 37.99 }); // duplicate timestamp
  provider.emitSample(s0); // out-of-order timestamp
  assert.equal(engine.getSnapshot().rawSamples.length, 2);
  assert.deepEqual(engine.getSnapshot().latestSample, s1);
  assert.equal(engine.getSnapshot().isSignalLost, true);

  // 3. Recovery with fresh monotonic sample clears signal loss and errors and resumes recording
  const s2 = makeSample(2, baseTime); // baseTime + 10_000 = now - 15_000
  provider.emitSample(s2);
  const recovered = engine.getSnapshot();
  assert.equal(recovered.isSignalLost, false);
  assert.equal(recovered.error, null);
  assert.deepEqual(recovered.latestSample, s2);
  assert.equal(recovered.rawSamples.length, 3);

  const saved = await engine.stopTracking();
  assert.ok(saved);
  assert.equal(saved.sampleCount, 3);
  assert.deepEqual(saved.rawSamples, [s0, s1, s2]);
});

test('TrackingEngine records DevTestGpsProvider stream past 12 samples without future-timestamp rejections', async (t) => {
  const locks = new TestLockManager();
  const storage = new IndexedDbService(nextDbName(), new RecordingOwnership(() => locks));
  const ownership = new RecordingOwnership(() => locks);
  const testProvider = new DevTestGpsProvider(5);
  const engine = new TrackingEngine({ storage, ownership, testProvider });
  t.after(() => {
    engine.cleanup();
    storage.close();
  });

  assert.equal(await engine.startTracking({ useTestMode: true }), true);
  const recorded = await waitForState(engine, (snap) => snap.rawSamples.length >= 12);
  assert.equal(recorded.isSignalLost, false);
  assert.equal(recorded.error, null);

  const saved = await engine.stopTracking();
  assert.ok(saved);
  assert.ok(saved.sampleCount >= 12);
});

test('TrackingEngine continues recording normal real-time samples after receiving +20s within-tolerance samples', async (t) => {
  let fakeNow = 1_800_000_000_000;
  const locks = new TestLockManager();
  const storage = new IndexedDbService(nextDbName(), new RecordingOwnership(() => locks));
  const ownership = new RecordingOwnership(() => locks);

  // 1. Initial fix 20s ahead of wall clock in locateOnce() & startTracking()
  const aheadInitialRaw = makeSample(0, fakeNow + 20_000);
  const provider = new ControllableGpsProvider(aheadInitialRaw);
  const engine = new TrackingEngine({
    storage,
    ownership,
    liveProvider: provider,
    now: () => fakeNow,
  });
  t.after(() => {
    engine.cleanup();
    storage.close();
  });

  // locateOnce clamps +20s sample to fakeNow and still rejects >+30s samples
  const located = await engine.locateOnce(false);
  assert.equal(located?.timestamp, fakeNow);
  assert.equal(engine.getSnapshot().latestSample?.timestamp, fakeNow);

  provider.setInitial(makeSample(0, fakeNow + LIVE_GPS_FUTURE_TOLERANCE_MS + 1000));
  assert.equal(await engine.locateOnce(false), null);
  assert.equal(engine.getSnapshot().error?.code, 'INVALID_SAMPLE');
  assert.equal(engine.getSnapshot().latestSample?.timestamp, fakeNow);

  // startTracking accepts +20s initial fix and normalizes it to fakeNow
  provider.setInitial(aheadInitialRaw);
  assert.equal(await engine.startTracking({ useTestMode: false }), true);
  assert.equal(engine.getSnapshot().latestSample?.timestamp, fakeNow);

  // Re-emitting exact cached +20s initial fix is suppressed as a duplicate
  fakeNow += 5000;
  provider.emitSample(aheadInitialRaw);
  assert.equal(engine.getSnapshot().rawSamples.length, 1);

  // Normal real-time sample arrives 5s later (timestamp is earlier than aheadInitialRaw.timestamp)
  const realTime1 = makeSample(1, fakeNow - 5000); // timestamp = fakeNow
  provider.emitSample(realTime1);
  assert.equal(engine.getSnapshot().rawSamples.length, 2);
  assert.equal(engine.getSnapshot().filteredPoints.length, 2);
  assert.deepEqual(engine.getSnapshot().latestSample, realTime1);

  // Older out-of-order sample before realTime1 is still rejected
  provider.emitSample(makeSample(1, fakeNow - 10_000));
  assert.equal(engine.getSnapshot().rawSamples.length, 2);

  // Incoming sample through native deliverer arrives +20s ahead of wall clock
  const nativeDeliver = createNativeSampleDeliverer(
    5000,
    {
      onSample: (sample) => provider.emitSample(sample),
      onError: (err) => provider.emitError(err),
    },
    () => fakeNow
  );
  fakeNow += 5000;
  const aheadWatchRaw = makeSample(2, fakeNow + 20_000 - 10_000); // timestamp = fakeNow + 20_000
  nativeDeliver(aheadWatchRaw);
  assert.equal(engine.getSnapshot().rawSamples.length, 3);
  assert.equal(engine.getSnapshot().latestSample?.timestamp, fakeNow);

  // Exact duplicate of aheadWatchRaw through native deliverer is suppressed
  fakeNow += 5000;
  nativeDeliver(aheadWatchRaw);
  assert.equal(engine.getSnapshot().rawSamples.length, 3);

  // Subsequent normal real-time sample (earlier than aheadWatchRaw.timestamp) continues recording
  const realTime2 = makeSample(3, fakeNow - 15_000); // timestamp = fakeNow
  nativeDeliver(realTime2);
  assert.equal(engine.getSnapshot().rawSamples.length, 4);
  assert.equal(engine.getSnapshot().filteredPoints.length, 4);
  assert.deepEqual(engine.getSnapshot().latestSample, realTime2);
  assert.ok(engine.getSnapshot().distanceMeters > 0);

  const saved = await engine.stopTracking();
  assert.ok(saved);
  assert.equal(saved.sampleCount, 4);
  assert.equal(saved.filteredPointCount, 4);
  assert.deepEqual(
    saved.rawSamples.map((s) => s.timestamp),
    [1_800_000_000_000, 1_800_000_005_000, 1_800_000_010_000, 1_800_000_015_000]
  );
});

test('TrackingEngine ignores poor-accuracy/invalid measurements during unavailability, expires availability grace without fixes, and flags genuine prolonged silence', async (t) => {
  let fakeNow = 1_800_000_000_000;
  const locks = new TestLockManager();
  const storage = new IndexedDbService(nextDbName(), new RecordingOwnership(() => locks));
  const ownership = new RecordingOwnership(() => locks);
  const s0 = makeSample(0, fakeNow);
  const provider = new ControllableGpsProvider(s0);
  const engine = new TrackingEngine({
    storage,
    ownership,
    liveProvider: provider,
    now: () => fakeNow,
    signalWatchdogIntervalMs: 20,
  });
  t.after(() => {
    engine.cleanup();
    storage.close();
  });

  assert.equal(await engine.startTracking({ useTestMode: false }), true);
  assert.equal(engine.getSnapshot().isSignalLost, false);

  // 1. Transient availability(false) right after valid fix stays suppressed during 12s grace window
  provider.emitAvailability(false);
  assert.equal(engine.getSnapshot().isSignalLost, false);

  // 2. If no valid fixes arrive before 12s grace expires (still < 18s watchdog), watchdog activates warning and keeps it active
  fakeNow += 13_000;
  await waitForState(engine, (snap) => snap.isSignalLost === true, 1000);
  assert.equal(engine.getSnapshot().isSignalLost, true);

  // 3. Poor accuracy (> 5000m), NaN coordinates, stale, and out-of-window future samples must NOT clear unavailable state
  provider.emitSample({ ...makeSample(1, fakeNow - 5_000), accuracy: 9_999 });
  assert.equal(engine.getSnapshot().error?.code, 'INVALID_SAMPLE');
  assert.equal(engine.getSnapshot().isSignalLost, true);
  assert.equal(engine.getSnapshot().rawSamples.length, 1);

  provider.emitSample({ ...makeSample(1, fakeNow - 5_000), latitude: Number.NaN });
  assert.equal(engine.getSnapshot().isSignalLost, true);
  assert.equal(engine.getSnapshot().rawSamples.length, 1);

  provider.emitSample(makeSample(1, fakeNow - 200_000));
  assert.equal(engine.getSnapshot().isSignalLost, true);
  assert.equal(engine.getSnapshot().rawSamples.length, 1);

  provider.emitSample(makeSample(1, fakeNow + 60_000));
  assert.equal(engine.getSnapshot().isSignalLost, true);
  assert.equal(engine.getSnapshot().rawSamples.length, 1);

  // 4. Valid fresh accurate measurement recovers availability and clears error
  const s1 = makeSample(1, fakeNow - 5_000); // timestamp === fakeNow
  provider.emitSample(s1);
  assert.equal(engine.getSnapshot().isSignalLost, false);
  assert.equal(engine.getSnapshot().error, null);
  assert.equal(engine.getSnapshot().rawSamples.length, 2);

  // 5. Genuine prolonged location interruption (> 18s silence without any availability=false event) still triggers warning
  provider.emitAvailability(true);
  fakeNow += 19_000;
  await waitForState(engine, (snap) => snap.isSignalLost === true, 1000);
  assert.equal(engine.getSnapshot().isSignalLost, true);

  const saved = await engine.stopTracking();
  assert.ok(saved);
  assert.equal(saved.sampleCount, 2);
});

