import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import type { GpsSample, NativeSampleIdentity } from '../../types/gps';
import type { Journey, JourneyMetadata } from '../../types/journey';
import { IndexedDbService } from './IndexedDbService';
import { RecordingOwnership, type WebLockManagerLike } from '../gps/RecordingOwnership';
import { applyJourneyStatistics, calculateJourneyStatistics, CURRENT_STATISTICS_VERSION } from '../../utils/journeyStats';

const start = 1_760_000_000_000;
let databaseCounter = 0;
const nextDbName = () => `route-tracker-test-${Date.now()}-${++databaseCounter}`;

function makeSample(offset: number, longitude = -122.45): GpsSample {
  return {
    latitude: 37.8,
    longitude,
    timestamp: start + offset,
    accuracy: 5,
    altitude: 10,
    speed: 2,
    heading: 90,
  };
}

function makeMetadata(id: string, status: JourneyMetadata['status'] = 'recording'): JourneyMetadata {
  return {
    id, name: `Journey ${id}`, createdAt: start, startedAt: start, endedAt: null,
    durationMs: 0, distanceMeters: 0, averageSpeedMps: null, maxSpeedMps: null,
    sampleCount: 0, filteredPointCount: 0, startLocation: null, endLocation: null,
    status, source: 'gps', providerKind: 'browser-geolocation', previewCoordinates: [],
    sampleRevision: 0, statisticsVersion: CURRENT_STATISTICS_VERSION, finalizationToken: null,
  };
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted.'));
  });
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed.'));
  });
}

async function seedVersionOne(name: string, metadata: JourneyMetadata, samples: GpsSample[]): Promise<void> {
  const open = indexedDB.open(name, 1);
  open.onupgradeneeded = () => {
    const db = open.result;
    const journeys = db.createObjectStore('journeys', { keyPath: 'id' });
    journeys.createIndex('by_startedAt', 'startedAt', { unique: false });
    const records = db.createObjectStore('samples', { keyPath: 'id', autoIncrement: true });
    records.createIndex('by_journey', 'journeyId', { unique: false });
    db.createObjectStore('settings');
  };
  const db = await requestResult(open);
  const tx = db.transaction(['journeys', 'samples'], 'readwrite');
  const done = transactionDone(tx);
  tx.objectStore('journeys').put(metadata);
  for (const sample of samples) {
    tx.objectStore('samples').add({ journeyId: metadata.id, timestamp: sample.timestamp, sample });
  }
  await done;
  db.close();
}

function checkpoint(meta: JourneyMetadata, samples: GpsSample[], boundary: number): JourneyMetadata {
  return applyJourneyStatistics(
    meta,
    calculateJourneyStatistics(samples, meta.startedAt, boundary, meta.statisticsVersion)
  );
}

function testService(name = nextDbName()): IndexedDbService {
  return new IndexedDbService(name);
}

class TestLockManager implements WebLockManagerLike {
  private held = false;
  async request<T>(_name: string, _options: { mode: 'exclusive'; ifAvailable: true }, callback: (lock: Lock | null) => T | PromiseLike<T>): Promise<T> {
    if (this.held) return callback(null);
    this.held = true;
    try { return await callback({} as Lock); }
    finally { this.held = false; }
  }
}

test('v1 migration preserves samples and assigns legacy keys, ordinals and revision', async () => {
  const name = nextDbName();
  const service = testService(name);
  const original = { ...makeMetadata('legacy'), sampleRevision: undefined, statisticsVersion: undefined };
  const duplicateMeasurements = [makeSample(0), makeSample(0)];
  await seedVersionOne(name, original, duplicateMeasurements);

  const journeys = await service.listJourneys();
  const snapshot = await service.getJourneySnapshot(original.id);
  assert.equal(journeys[0].sampleCount, 2);
  assert.equal(journeys[0].sampleRevision, 2);
  assert.equal(journeys[0].statisticsVersion, 0);
  assert.equal(snapshot?.records.length, 2);
  assert.deepEqual(snapshot?.records.map(({ ordinal }) => ordinal), [0, 1]);
  assert.deepEqual(snapshot?.records.map(({ sampleKey }) => sampleKey), ['legacy:1', 'legacy:2']);
  assert.deepEqual(snapshot?.rawSamples, duplicateMeasurements);

  const db = await (service as unknown as { openDb(): Promise<IDBDatabase> }).openDb();
  assert.equal(db.transaction('samples').objectStore('samples').index('by_sampleKey').unique, true);
  const conflictTx = db.transaction('samples', 'readwrite');
  const conflictDone = transactionDone(conflictTx);
  conflictTx.objectStore('samples').add({
    journeyId: original.id, ordinal: 2, sampleKey: 'legacy:1', capturedAt: start,
    timestamp: start, sample: makeSample(2000),
  });
  await assert.rejects(conflictDone, { name: 'ConstraintError' });
  service.close();
});

test('aborted v1-to-v2 upgrade rolls back cursor changes and schema changes', async () => {
  const name = nextDbName();
  const legacyMeta = makeMetadata('rollback');
  await seedVersionOne(name, legacyMeta, [makeSample(0)]);
  const originalContinue = IDBCursor.prototype.continue;
  let abortedAfterFirstCursorUpdate = false;
  IDBCursor.prototype.continue = function (...args: []) {
    const cursor = this as IDBCursorWithValue;
    if (!abortedAfterFirstCursorUpdate && cursor.source instanceof IDBObjectStore && cursor.source.transaction.db.name === name) {
      abortedAfterFirstCursorUpdate = true;
      cursor.source.transaction.abort();
      return;
    }
    return originalContinue.apply(cursor, args);
  };
  const service = testService(name);
  try {
    await assert.rejects(service.listJourneys());
  } finally {
    IDBCursor.prototype.continue = originalContinue;
    service.close();
  }

  const db = await requestResult(indexedDB.open(name, 1));
  assert.equal(db.version, 1);
  assert.equal(db.transaction('samples').objectStore('samples').indexNames.contains('by_sampleKey'), false);
  const tx = db.transaction(['journeys', 'samples'], 'readonly');
  const metaReq = tx.objectStore('journeys').get('rollback');
  const recordsReq = tx.objectStore('samples').getAll();
  const [metadata, records] = await Promise.all([requestResult(metaReq), requestResult(recordsReq)]);
  assert.equal((metadata as JourneyMetadata).sampleRevision, 0);
  assert.equal((records as unknown[]).length, 1);
  db.close();
});

test('blocked database upgrade rejects visibly, then succeeds after the old connection closes', async () => {
  const name = nextDbName();
  await seedVersionOne(name, makeMetadata('blocked'), []);
  const blocker = await requestResult(indexedDB.open(name, 1));
  const service = testService(name);
  await assert.rejects(service.listJourneys(), /blocked by another open Route Tracker tab/);
  blocker.close();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const journeys = await service.listJourneys();
  assert.equal(journeys[0]?.id, 'blocked');
  assert.equal(journeys[0]?.sampleRevision, 0);
  service.close();
});

test('sample insert, checkpoint and revision commit atomically; exact retry is a no-op', async () => {
  const service = testService();
  const meta = makeMetadata('append');
  const sample = makeSample(0);
  await service.createRecording(meta);
  assert.equal(await service.appendSampleAndMeta(meta.id, 0, start, sample, checkpoint(meta, [sample], start)), 'committed');
  assert.equal(await service.appendSampleAndMeta(meta.id, 0, start, sample, checkpoint(meta, [sample], start)), 'already-committed');

  const snapshot = await service.getJourneySnapshot(meta.id);
  assert.equal(snapshot?.records.length, 1);
  assert.equal(snapshot?.metadata.sampleRevision, 1);
  assert.equal(snapshot?.metadata.sampleCount, 1);
  assert.equal(snapshot?.metadata.distanceMeters, 0);
  service.close();
});

test('a retry after a lost caller acknowledgement reconciles to the committed sample', async () => {
  const service = testService();
  const meta = makeMetadata('uncertain-ack');
  const sample = makeSample(0);
  await service.createRecording(meta);
  const firstResult = await service.appendSampleAndMeta(meta.id, 0, start, sample, checkpoint(meta, [sample], start));
  assert.equal(firstResult, 'committed');
  // Simulate the caller losing the first result after the transaction committed.
  const retryResult = await service.appendSampleAndMeta(meta.id, 0, start, sample, checkpoint(meta, [sample], start));
  assert.equal(retryResult, 'already-committed');
  assert.equal((await service.getJourneySnapshot(meta.id))?.metadata.sampleRevision, 1);
  service.close();
});

test('transaction abort after sample add rolls back sample and metadata revision', async () => {
  const service = testService();
  const meta = makeMetadata('atomic-abort');
  const sample = makeSample(0);
  await service.createRecording(meta);
  const originalAdd = IDBObjectStore.prototype.add;
  IDBObjectStore.prototype.add = function (value: unknown, key?: IDBValidKey) {
    const request = originalAdd.call(this, value, key);
    const record = value as { sampleKey?: string };
    if (this.name === 'samples' && record.sampleKey === 'journey:atomic-abort:0') {
      request.onsuccess = () => this.transaction.abort();
    }
    return request;
  };
  try {
    await assert.rejects(service.appendSampleAndMeta(meta.id, 0, start, sample, checkpoint(meta, [sample], start)));
  } finally {
    IDBObjectStore.prototype.add = originalAdd;
  }
  const snapshot = await service.getJourneySnapshot(meta.id);
  assert.equal(snapshot?.records.length, 0);
  assert.equal(snapshot?.metadata.sampleRevision, 0);
  service.close();
});

test('conflicting payload with an existing stable key is rejected without changing revision', async () => {
  const service = testService();
  const meta = makeMetadata('conflict');
  const sample = makeSample(0);
  await service.createRecording(meta);
  await service.appendSampleAndMeta(meta.id, 0, start, sample, checkpoint(meta, [sample], start));
  const conflicting = { ...sample, longitude: -122.4 };
  await assert.rejects(
    service.appendSampleAndMeta(meta.id, 0, start, conflicting, checkpoint(meta, [conflicting], start)),
    /different payload/
  );
  assert.equal((await service.getJourneySnapshot(meta.id))?.metadata.sampleRevision, 1);
  service.close();
});

test('concurrent writes for one ordinal cannot create duplicate samples or revisions', async () => {
  const service = testService();
  const meta = makeMetadata('concurrent');
  const first = makeSample(0);
  const second = makeSample(1000, -122.449);
  await service.createRecording(meta);
  const results = await Promise.allSettled([
    service.appendSampleAndMeta(meta.id, 0, start, first, checkpoint(meta, [first], start)),
    service.appendSampleAndMeta(meta.id, 0, start + 100, second, checkpoint(meta, [second], start + 100)),
  ]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  const snapshot = await service.getJourneySnapshot(meta.id);
  assert.equal(snapshot?.records.length, 1);
  assert.equal(snapshot?.metadata.sampleRevision, 1);
  service.close();
});

test('recording and finalizing status are enforced at the storage boundary', async () => {
  const service = testService();
  const meta = makeMetadata('statuses');
  const first = makeSample(0);
  await service.createRecording(meta);
  await service.appendSampleAndMeta(meta.id, 0, start, first, checkpoint(meta, [first], start));
  await service.beginFinalization(meta.id, 'token', 1, start + 100);
  const second = makeSample(1000);
  await assert.rejects(
    service.appendSampleAndMeta(meta.id, 1, start + 100, second, checkpoint(meta, [first, second], start + 100)),
    /finalizing journey/
  );
  await assert.rejects(service.deleteJourney(meta.id), /active recording cannot be deleted/);
  assert.equal((await service.getJourneySnapshot(meta.id))?.records.length, 1);
  service.close();
});

test('finalization retries after completion without duplicating or altering the journey', async () => {
  const service = testService();
  const meta = makeMetadata('finalize');
  const sample = makeSample(0);
  await service.createRecording(meta);
  await service.appendSampleAndMeta(meta.id, 0, start, sample, checkpoint(meta, [sample], start));
  const token = 'stable-final-token';
  const boundary = start + 5000;
  await service.beginFinalization(meta.id, token, 1, boundary);
  const snapshot = await service.getJourneySnapshot(meta.id);
  assert.ok(snapshot);
  const completed = {
    ...checkpoint(snapshot.metadata, snapshot.rawSamples, boundary),
    status: 'completed' as const,
    endedAt: boundary,
    sampleCount: 1,
    sampleRevision: 1,
    finalizationToken: token,
    finalizationBoundary: boundary,
  };
  await service.finalizeJourney(completed, token, 1);
  await service.beginFinalization(meta.id, token, 1, boundary);
  await service.finalizeJourney(completed, token, 1);
  const result = await service.getJourneySnapshot(meta.id);
  assert.equal(result?.metadata.status, 'completed');
  assert.equal(result?.records.length, 1);
  service.close();
});

test('finalization aborts with a storage conflict when journey metadata is missing', async () => {
  const service = testService();
  const meta = makeMetadata('missing-finalize-meta');
  const sample = makeSample(0);
  const token = 'missing-meta-token';
  const boundary = start + 5000;
  await service.createRecording(meta);
  await service.appendSampleAndMeta(meta.id, 0, start, sample, checkpoint(meta, [sample], start));
  await service.beginFinalization(meta.id, token, 1, boundary);

  const db = await (service as unknown as { openDb(): Promise<IDBDatabase> }).openDb();
  const removeTx = db.transaction('journeys', 'readwrite');
  const removeDone = transactionDone(removeTx);
  removeTx.objectStore('journeys').delete(meta.id);
  await removeDone;

  const finalMeta = {
    ...checkpoint(meta, [sample], boundary),
    status: 'completed' as const,
    endedAt: boundary,
    sampleCount: 1,
    sampleRevision: 1,
    finalizationToken: token,
    finalizationBoundary: boundary,
  };
  await assert.rejects(
    service.finalizeJourney(finalMeta, token, 1),
    /Journey disappeared during finalization/
  );
  assert.equal(await service.getJourney(meta.id), null);
  service.close();
});

test('recovery serializes and coalesces repeated calls and marks abandoned recording interrupted', async () => {
  const ownership = new RecordingOwnership(() => new TestLockManager());
  const service = new IndexedDbService(nextDbName(), ownership);
  const meta = makeMetadata('recovery');
  const sample = makeSample(0);
  await service.createRecording(meta);
  await service.appendSampleAndMeta(meta.id, 0, start, sample, checkpoint(meta, [sample], start));
  const firstCall = service.recoverInterruptedJourneys();
  const secondCall = service.recoverInterruptedJourneys();
  assert.equal(firstCall, secondCall);
  const outcome = await firstCall;
  assert.equal(outcome.recoveredJourneys[0]?.status, 'interrupted');
  assert.equal((await service.getJourneySnapshot(meta.id))?.records.length, 1);
  service.close();
});

test('finalizing journey recovers with its frozen finalization boundary', async () => {
  const ownership = new RecordingOwnership(() => new TestLockManager());
  const service = new IndexedDbService(nextDbName(), ownership);
  const meta = makeMetadata('recover-finalizing');
  const sample = makeSample(0);
  await service.createRecording(meta);
  await service.appendSampleAndMeta(meta.id, 0, start, sample, checkpoint(meta, [sample], start));
  await service.beginFinalization(meta.id, 'pending-token', 1, start + 9000);
  const outcome = await service.recoverInterruptedJourneys();
  assert.equal(outcome.recoveredJourneys[0]?.endedAt, start + 9000);
  assert.equal(outcome.recoveredJourneys[0]?.status, 'interrupted');
  service.close();
});

test('simultaneous recovery calls across services allow one recovery owner', async () => {
  const name = nextDbName();
  const lockManager = new TestLockManager();
  const first = new IndexedDbService(name, new RecordingOwnership(() => lockManager));
  const second = new IndexedDbService(name, new RecordingOwnership(() => lockManager));
  const meta = makeMetadata('simultaneous-recovery');
  const sample = makeSample(0);
  await first.createRecording(meta);
  await first.appendSampleAndMeta(meta.id, 0, start, sample, checkpoint(meta, [sample], start));
  const results = await Promise.all([first.recoverInterruptedJourneys(), second.recoverInterruptedJourneys()]);
  assert.equal(results.filter((result) => result.anotherContextOwnsRecording).length, 1);
  assert.equal(results.reduce((count, result) => count + result.recoveredJourneys.length, 0), 1);
  first.close();
  second.close();
});

test('GPX import uses fresh identity on collision and atomically stores ordered samples', async () => {
  const service = testService();
  const existing = makeMetadata('import-id', 'completed');
  await service.upsertJourneyMetadata(existing);
  const samples = [makeSample(0), makeSample(5000, -122.449)];
  const stats = calculateJourneyStatistics(samples, start, start + 5000);
  const journey: Journey = {
    ...applyJourneyStatistics({ ...existing, sampleCount: 2, sampleRevision: 2 }, stats),
    source: 'gpx', status: 'completed', sampleCount: 2, sampleRevision: 2,
    rawSamples: samples,
  };
  const saved = await service.saveCompleteJourney(journey);
  assert.notEqual(saved.id, journey.id);
  const snapshot = await service.getJourneySnapshot(saved.id);
  assert.deepEqual(snapshot?.records.map(({ ordinal }) => ordinal), [0, 1]);
  assert.deepEqual(snapshot?.records.map(({ sampleKey }) => sampleKey), [
    `journey:${saved.id}:0`, `journey:${saved.id}:1`,
  ]);
  service.close();
});

test('failed imported sample insertion rolls back newly added metadata', async () => {
  const service = testService();
  const candidate = { ...makeMetadata('orphan'), status: 'completed' as const };
  const db = await (service as unknown as { openDb(): Promise<IDBDatabase> }).openDb();
  const seed = db.transaction('samples', 'readwrite');
  const seedDone = transactionDone(seed);
  seed.objectStore('samples').add({
    journeyId: candidate.id, ordinal: 0, sampleKey: 'journey:orphan:0',
    capturedAt: start, timestamp: start, sample: makeSample(0),
  });
  await seedDone;
  const samples = [makeSample(0)];
  const stats = calculateJourneyStatistics(samples, start, start);
  const journey: Journey = {
    ...applyJourneyStatistics({ ...candidate, sampleCount: 1 }, stats),
    status: 'completed', source: 'gpx', rawSamples: samples,
  };
  await assert.rejects(service.saveCompleteJourney(journey), /Import transaction failed|ConstraintError/);
  assert.equal(await service.getJourney(candidate.id), null);
  service.close();
});

test('active journey cannot be modified or deleted', async () => {
  const service = testService();
  const meta = makeMetadata('protected');
  await service.createRecording(meta);
  await assert.rejects(service.deleteJourney(meta.id), /active recording cannot be deleted/);
  await assert.rejects(service.upsertJourneyMetadata({ ...meta, name: 'changed' }), /cannot be edited/);
  await assert.rejects(service.clearAllJourneys(), /Stop active recordings/);
  service.close();
});

test('journey ID conflict uses a new ID and never overwrites prior metadata', async () => {
  const service = testService();
  const existing = makeMetadata('collision', 'completed');
  await service.upsertJourneyMetadata(existing);
  const samples = [makeSample(0)];
  const stats = calculateJourneyStatistics(samples, start, start);
  const journey: Journey = {
    ...applyJourneyStatistics({ ...existing, sampleCount: 1 }, stats),
    status: 'completed', source: 'gpx', rawSamples: samples,
  };
  const saved = await service.saveCompleteJourney(journey);
  assert.notEqual(saved.id, existing.id);
  assert.equal((await service.getJourney(existing.id))?.sampleCount, 0);
  assert.equal((await service.getJourney(saved.id))?.sampleCount, 1);
  service.close();
});

test('recovery isolates a corrupted journey between valid interrupted journeys without deleting data or holding ownership', async () => {
  const ownership = new RecordingOwnership(() => new TestLockManager());
  const service = new IndexedDbService(nextDbName(), ownership);

  // Ordered newest -> oldest in listJourneys(), so corrupted-middle runs between valid-first and valid-last.
  const validFirst: JourneyMetadata = {
    ...makeMetadata('valid-first', 'recording'),
    createdAt: start + 20_000,
    startedAt: start + 20_000,
  };
  const corruptedMiddle: JourneyMetadata = {
    ...makeMetadata('corrupted-middle', 'recording'),
    createdAt: start + 10_000,
    startedAt: start + 10_000,
  };
  const validLast: JourneyMetadata = {
    ...makeMetadata('valid-last', 'recording'),
    createdAt: start,
    startedAt: start,
  };

  await service.createRecording(validFirst);
  await service.appendSampleAndMeta(
    validFirst.id,
    0,
    start + 20_000,
    makeSample(20_000),
    checkpoint(validFirst, [makeSample(20_000)], start + 20_000)
  );

  await service.createRecording(corruptedMiddle);
  const middleSample = makeSample(10_000, -122.448);
  await service.appendSampleAndMeta(
    corruptedMiddle.id,
    0,
    start + 10_000,
    middleSample,
    checkpoint(corruptedMiddle, [middleSample], start + 10_000)
  );
  // Corrupt metadata sampleRevision so stored records (1) no longer match expected revision (3).
  const db = await (service as unknown as { openDb(): Promise<IDBDatabase> }).openDb();
  const corruptTx = db.transaction('journeys', 'readwrite');
  const corruptDone = transactionDone(corruptTx);
  const middleStored = await requestResult(corruptTx.objectStore('journeys').get(corruptedMiddle.id)) as JourneyMetadata;
  corruptTx.objectStore('journeys').put({ ...middleStored, sampleRevision: 3, sampleCount: 3 });
  await corruptDone;

  await service.createRecording(validLast);
  await service.appendSampleAndMeta(
    validLast.id,
    0,
    start,
    makeSample(0),
    checkpoint(validLast, [makeSample(0)], start)
  );
  await service.beginFinalization(validLast.id, 'final-token-last', 1, start + 4_000);

  const outcome = await service.recoverInterruptedJourneys();
  assert.equal(outcome.anotherContextOwnsRecording, false);
  assert.deepEqual(
    outcome.recoveredJourneys.map((j) => j.id),
    ['valid-first', 'valid-last']
  );
  assert.ok(outcome.recoveredJourneys.every((j) => j.status === 'interrupted'));
  assert.equal(outcome.recoveredJourneys[1]?.endedAt, start + 4_000);

  assert.equal(outcome.failedRecoveries.length, 1);
  assert.equal(outcome.failedRecoveries[0]?.journeyId, 'corrupted-middle');
  assert.equal(outcome.failedRecoveries[0]?.status, 'recording');
  assert.match(outcome.failedRecoveries[0]?.error ?? '', /inconsistent sample revision/);

  // Original corrupted metadata and sample record must be preserved untouched, not deleted or marked completed.
  const preservedCorrupted = await service.getJourneySnapshot('corrupted-middle');
  assert.ok(preservedCorrupted);
  assert.equal(preservedCorrupted.metadata.status, 'recording');
  assert.equal(preservedCorrupted.metadata.sampleRevision, 3);
  assert.equal(preservedCorrupted.records.length, 1);
  assert.deepEqual(preservedCorrupted.rawSamples[0], middleSample);

  // Ownership lock must be released after recovery finishes.
  const leaseAfterRecovery = await ownership.tryAcquire();
  assert.ok(leaseAfterRecovery);
  await leaseAfterRecovery.release();

  // Re-running recovery is idempotent: valid journeys are not re-recovered and corrupted record stays preserved.
  const secondOutcome = await service.recoverInterruptedJourneys();
  assert.equal(secondOutcome.anotherContextOwnsRecording, false);
  assert.deepEqual(secondOutcome.recoveredJourneys, []);
  assert.equal(secondOutcome.failedRecoveries.length, 1);
  assert.equal(secondOutcome.failedRecoveries[0]?.journeyId, 'corrupted-middle');
  assert.equal((await service.getJourneySnapshot('valid-first'))?.metadata.status, 'interrupted');
  assert.equal((await service.getJourneySnapshot('valid-last'))?.metadata.status, 'interrupted');
  assert.equal((await service.getJourneySnapshot('corrupted-middle'))?.metadata.status, 'recording');
  service.close();
});

test('recovery isolates journeys with corrupted sample payloads or sequences while recovering valid neighbors', async () => {
  const ownership = new RecordingOwnership(() => new TestLockManager());
  const service = new IndexedDbService(nextDbName(), ownership);

  const first: JourneyMetadata = { ...makeMetadata('neighbor-1', 'recording'), startedAt: start + 20_000 };
  const brokenPayload: JourneyMetadata = { ...makeMetadata('broken-payload', 'recording'), startedAt: start + 10_000 };
  const last: JourneyMetadata = { ...makeMetadata('neighbor-2', 'recording'), startedAt: start };

  await service.createRecording(first);
  await service.appendSampleAndMeta(first.id, 0, start + 20_000, makeSample(20_000), checkpoint(first, [makeSample(20_000)], start + 20_000));

  await service.createRecording(brokenPayload);
  await service.appendSampleAndMeta(brokenPayload.id, 0, start + 10_000, makeSample(10_000), checkpoint(brokenPayload, [makeSample(10_000)], start + 10_000));
  const db = await (service as unknown as { openDb(): Promise<IDBDatabase> }).openDb();
  const tx = db.transaction('samples', 'readwrite');
  const done = transactionDone(tx);
  const existingRecord = await requestResult(tx.objectStore('samples').index('by_journey').get(brokenPayload.id));
  tx.objectStore('samples').put({
    ...(existingRecord as Record<string, unknown>),
    sample: { ...makeSample(10_000), latitude: Number.NaN },
  });
  await done;

  await service.createRecording(last);
  await service.appendSampleAndMeta(last.id, 0, start, makeSample(0), checkpoint(last, [makeSample(0)], start));

  const outcome = await service.recoverInterruptedJourneys();
  assert.deepEqual(
    outcome.recoveredJourneys.map((j) => j.id),
    ['neighbor-1', 'neighbor-2']
  );
  assert.equal(outcome.failedRecoveries.length, 1);
  assert.equal(outcome.failedRecoveries[0]?.journeyId, 'broken-payload');
  assert.match(outcome.failedRecoveries[0]?.error ?? '', /corrupted GPS sample data/);

  const preserved = await service.getJourneySnapshot('broken-payload');
  assert.equal(preserved?.metadata.status, 'recording');
  assert.equal(preserved?.records.length, 1);
  assert.ok(Number.isNaN(preserved?.rawSamples[0]?.latitude));
  service.close();
});

test('notification mute preference defaults to false and persists across IndexedDB reopen', async () => {
  const dbName = nextDbName();
  const service1 = testService(dbName);

  const initial = await service1.loadSettings();
  assert.equal(initial.muteNotificationSounds, false);

  await service1.saveSettings({
    ...initial,
    muteNotificationSounds: true,
  });
  service1.close();

  const service2 = testService(dbName);
  const reloaded = await service2.loadSettings();
  assert.equal(reloaded.muteNotificationSounds, true);
  service2.close();
});

test('recovery succeeds and computes chronological statistics for v1 journeys with out-of-order persisted samples', async () => {
  const lockManager = new TestLockManager();
  const ownership = new RecordingOwnership(() => lockManager);
  const service = new IndexedDbService(nextDbName(), ownership);

  const meta = makeMetadata('ooo-recovery', 'recording');
  const s0 = makeSample(0, -122.45);
  const s2 = makeSample(10_000, -122.448);
  const s1Late = makeSample(5_000, -122.449);

  await service.createRecording(meta);
  await service.appendSampleAndMeta(meta.id, 0, start, s0, checkpoint(meta, [s0], start));
  await service.appendSampleAndMeta(
    meta.id,
    1,
    start + 10_000,
    s2,
    checkpoint(meta, [s0, s2], start + 10_000)
  );
  await service.appendSampleAndMeta(
    meta.id,
    2,
    start + 12_000,
    s1Late,
    checkpoint(meta, [s0, s1Late, s2], start + 12_000)
  );

  const outcome = await service.recoverInterruptedJourneys();
  assert.equal(outcome.failedRecoveries.length, 0);
  assert.equal(outcome.recoveredJourneys.length, 1);

  const recovered = outcome.recoveredJourneys[0];
  assert.equal(recovered.status, 'interrupted');
  assert.equal(recovered.sampleCount, 3);
  assert.equal(recovered.endedAt, start + 12_000);

  const expected = calculateJourneyStatistics(
    [s0, s1Late, s2],
    start,
    start + 12_000,
    CURRENT_STATISTICS_VERSION
  );
  assert.equal(recovered.distanceMeters, expected.distanceMeters);
  assert.equal(recovered.filteredPointCount, expected.filteredPointCount);

  const snapshot = await service.getJourneySnapshot(meta.id);
  assert.deepEqual(snapshot?.rawSamples, [s0, s1Late, s2]);
  service.close();
});

test('IndexedDbService retains and orders same-timestamp native records deterministically by native ordinal and id across snapshot and recovery', async () => {
  const lockManager = new TestLockManager();
  const ownership = new RecordingOwnership(() => lockManager);
  const service = new IndexedDbService(nextDbName(), ownership);

  const meta = makeMetadata('same-ts-native-tiebreak', 'recording');
  const sInitial = { ...makeSample(0, -122.45), speed: 1.0 };
  // Native records at t+10s arrived out of ordinal order (nativeOrdinal 2 then nativeOrdinal 0, then nativeOrdinal 1 with null->id tie)
  const sOrd2 = { ...makeSample(10_000, -122.448), speed: 3.2 };
  const sOrd0 = { ...makeSample(10_000, -122.449), speed: 2.1 };
  const sIdNullTieA = { ...makeSample(10_000, -122.447), speed: 4.5 };
  const sIdNullTieB = { ...makeSample(10_000, -122.446), speed: 5.4 };

  const metaOrd2: NativeSampleIdentity = { nativeSampleId: 20, nativeOrdinal: 2, nativeSampleKey: 'k-20' };
  const metaOrd0: NativeSampleIdentity = { nativeSampleId: 21, nativeOrdinal: 0, nativeSampleKey: 'k-21' };
  const metaNullA: NativeSampleIdentity = { nativeSampleId: 25, nativeOrdinal: null, nativeSampleKey: 'k-25' };
  const metaNullB: NativeSampleIdentity = { nativeSampleId: 22, nativeOrdinal: null, nativeSampleKey: 'k-22' };

  await service.createRecording(meta);
  await service.appendSampleAndMeta(meta.id, 0, start, sInitial, checkpoint(meta, [sInitial], start));
  await service.appendSampleAndMeta(meta.id, 1, start + 10_000, sOrd2, checkpoint(meta, [sInitial, sOrd2], start + 10_000), metaOrd2);
  await service.appendSampleAndMeta(meta.id, 2, start + 11_000, sOrd0, checkpoint(meta, [sInitial, sOrd0, sOrd2], start + 11_000), metaOrd0);
  await service.appendSampleAndMeta(meta.id, 3, start + 12_000, sIdNullTieA, checkpoint(meta, [sInitial, sOrd0, sOrd2, sIdNullTieA], start + 12_000), metaNullA);
  await service.appendSampleAndMeta(meta.id, 4, start + 13_000, sIdNullTieB, checkpoint(meta, [sInitial, sOrd0, sOrd2, sIdNullTieB, sIdNullTieA], start + 13_000), metaNullB);

  const outcome = await service.recoverInterruptedJourneys();
  assert.equal(outcome.failedRecoveries.length, 0);
  assert.equal(outcome.recoveredJourneys.length, 1);

  const expectedOrdered = [sInitial, sOrd0, sOrd2, sIdNullTieB, sIdNullTieA];
  const snapshot = await service.getJourneySnapshot(meta.id);
  assert.equal(snapshot?.records.length, 5);
  assert.deepEqual(snapshot?.rawSamples, expectedOrdered);

  const expectedStats = calculateJourneyStatistics(
    expectedOrdered,
    start,
    start + 13_000,
    CURRENT_STATISTICS_VERSION
  );
  assert.equal(outcome.recoveredJourneys[0].sampleCount, 5);
  assert.equal(outcome.recoveredJourneys[0].distanceMeters, expectedStats.distanceMeters);
  assert.equal(outcome.recoveredJourneys[0].maxSpeedMps, 5.4);
  service.close();
});

test('deleteJourney and clearAllJourneys record dismissed native-backed session IDs without dismissing browser journeys', async () => {
  const service = testService();
  const nativeInterrupted: JourneyMetadata = {
    ...makeMetadata('native-int-1', 'interrupted'),
    providerKind: 'android-fused-service',
  };
  const nativeCompleted: JourneyMetadata = {
    ...makeMetadata('native-comp-2', 'completed'),
    providerKind: 'capacitor-native',
  };
  const browserCompleted = makeMetadata('browser-comp-3', 'completed');

  await service.saveCompleteJourney({ ...nativeInterrupted, rawSamples: [makeSample(0)] });
  await service.saveCompleteJourney({ ...nativeCompleted, rawSamples: [makeSample(1000)] });
  await service.saveCompleteJourney({ ...browserCompleted, rawSamples: [makeSample(2000)] });

  await service.deleteJourney(browserCompleted.id);
  assert.deepEqual(await service.getDismissedNativeSessionIds(), []);

  await service.deleteJourney(nativeInterrupted.id);
  assert.deepEqual(await service.getDismissedNativeSessionIds(), [nativeInterrupted.id]);

  await service.clearAllJourneys();
  assert.deepEqual(
    (await service.getDismissedNativeSessionIds()).sort(),
    [nativeCompleted.id, nativeInterrupted.id].sort()
  );
  assert.equal((await service.listJourneys()).length, 0);
  service.close();
});



