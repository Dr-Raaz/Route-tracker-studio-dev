import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GROUP_RIDE_INDEXED_DB_NAME,
  GroupRideLocalHistoryStore,
  buildFilteredGroupRidePoints,
  computeRecordStatsFromSamples,
  type GroupRideLocalRecord,
  type GroupRideLocalSample,
  type WebIdbBackend,
} from '../../services/groupRide/groupRideLocalHistoryStore';
import { IndexedDbService } from './../../services/storage/IndexedDbService';

function createMemoryPort(): WebIdbBackend & { seedLegacy(record: GroupRideLocalRecord): void } {
  const records = new Map<string, GroupRideLocalRecord>();
  const samples = new Map<string, GroupRideLocalSample[]>();
  let nextId = 1;

  return {
    seedLegacy(record) {
      records.set(record.localRecordId, { ...record });
    },
    async putRecord(record) {
      records.set(record.localRecordId, { ...record });
    },
    async getRecord(localRecordId) {
      const found = records.get(localRecordId);
      return found ? { ...found } : null;
    },
    async getAllRecords() {
      return [...records.values()].sort((a, b) => b.startedAtMs - a.startedAtMs);
    },
    async deleteRecord(localRecordId) {
      samples.delete(localRecordId);
      return records.delete(localRecordId);
    },
    async addSample(sample) {
      const created: GroupRideLocalSample = { ...sample, id: nextId++ };
      const list = samples.get(sample.localRecordId) ?? [];
      list.push(created);
      samples.set(sample.localRecordId, list);
      return created;
    },
    async getSamples(localRecordId) {
      return [...(samples.get(localRecordId) ?? [])].sort(
        (a, b) => a.timestampMs - b.timestampMs || a.id - b.id
      );
    },
  };
}

test('Group Ride local history IndexedDB name is strictly isolated from solo Journey History IndexedDB', () => {
  assert.ok(IndexedDbService);
  assert.equal(GROUP_RIDE_INDEXED_DB_NAME, 'wayline-group-ride-db');
  assert.notEqual(GROUP_RIDE_INDEXED_DB_NAME, 'wayline-gps-db');
});

test('GroupRideLocalHistoryStore lifecycle records, computes stats, finalizes, lists, and deletes isolated records cleanly', async () => {
  const store = new GroupRideLocalHistoryStore(createMemoryPort());
  const startMs = 1_766_000_000_000;

  const started = await store.startRecording({
    rideId: 'ride-alpha-1',
    name: 'Sunday Coastal Run',
    groupUsername: 'sunday_coast',
    destination: 'Half Moon Bay',
    transportCategory: 'motorcycle',
    role: 'leader',
    participantCount: 4,
    participantNames: ['Alex', 'Maya', 'Sam', 'Kai'],
    startedAtMs: startMs,
    participantUserId: 'user-a',
    trackingSessionId: 'grs-alpha-a',
  });
  assert.equal(started.started, true);
  assert.equal(started.localRecordId, 'grr:grs-alpha-a');

  await store.appendTrackPoint(
    'ride-alpha-1',
    {
      latitude: 37.7749,
      longitude: -122.4194,
      timestampMs: startMs + 1000,
      accuracyMeters: 5,
      speedMps: 12.5,
      headingDegrees: 180,
    },
    'user-a',
    started.localRecordId
  );

  await store.appendTrackPoint(
    'ride-alpha-1',
    {
      latitude: 37.7839,
      longitude: -122.4194,
      timestampMs: startMs + 61_000,
      accuracyMeters: 4,
      speedMps: 16.5,
      headingDegrees: 0,
    },
    'user-a',
    started.localRecordId
  );

  await store.updateMetadata(
    'ride-alpha-1',
    {
      participantCount: 5,
      participantNames: ['Alex', 'Maya', 'Sam', 'Kai', 'Noah'],
    },
    'user-a'
  );

  const summary = await store.finalizeRideRecording(
    'ride-alpha-1',
    new Date(startMs + 120_000).toISOString(),
    'user-a'
  );

  assert.ok(summary);
  assert.equal(summary.id, 'ride-alpha-1');
  assert.equal(summary.participantCount, 5);
  assert.ok(summary.distanceMeters > 900 && summary.distanceMeters < 1100);
  assert.equal(summary.durationMs, 120_000);
  assert.equal(summary.routeCoordinates.length, 2);

  const record = await store.getRecord('ride-alpha-1', 'user-a');
  assert.ok(record);
  assert.equal(record.status, 'completed');
  assert.equal(record.role, 'leader');
  assert.equal(record.groupUsername, 'sunday_coast');
  assert.equal(record.sampleCount, 2);
  assert.equal(record.maxSpeedMps, 16.5);
  assert.equal(record.participantNames.length, 5);
  assert.equal(record.localRecordId, 'grr:grs-alpha-a');
  assert.equal(record.participantUserId, 'user-a');

  const savedSamples = await store.getSamples('ride-alpha-1', 'user-a');
  assert.equal(savedSamples.length, 2);

  // User B and signed-out callers cannot view or delete User A's record.
  assert.equal(await store.getRecord('ride-alpha-1', 'user-b'), null);
  assert.equal(await store.getRecord('ride-alpha-1', null), null);
  assert.equal((await store.getSamples('ride-alpha-1', 'user-b')).length, 0);
  assert.equal(await store.deleteRecord('ride-alpha-1', 'user-b'), false);

  const deleted = await store.deleteRecord('ride-alpha-1', 'user-a');
  assert.equal(deleted, true);
  assert.equal(await store.getRecord('ride-alpha-1', 'user-a'), null);
  assert.equal((await store.getSamples('ride-alpha-1', 'user-a')).length, 0);
});

test('same rideId under two accounts stays isolated and legacy NULL-owner rows remain hidden', async () => {
  const port = createMemoryPort();
  const startMs = 1_766_000_000_000;
  port.seedLegacy({
    localRecordId: 'legacy:shared-ride-1',
    rideId: 'shared-ride-1',
    participantUserId: null,
    trackingSessionId: 'legacy-session:shared-ride-1',
    name: 'Legacy Unknown Ride',
    groupUsername: null,
    destination: null,
    transportCategory: 'car',
    role: 'rider',
    status: 'recording',
    participantCount: 2,
    participantNames: [],
    createdAtMs: startMs,
    startedAtMs: startMs,
    endedAtMs: null,
    updatedAtMs: startMs,
    durationMs: 0,
    distanceMeters: 0,
    averageSpeedMps: null,
    maxSpeedMps: null,
    sampleCount: 0,
    previewCoordinates: [],
  });

  const store = new GroupRideLocalHistoryStore(port);

  const recA = await store.startRecording({
    rideId: 'shared-ride-1',
    name: 'Shared Ride',
    transportCategory: 'motorcycle',
    role: 'leader',
    participantCount: 2,
    participantNames: ['Alex', 'Maya'],
    startedAtMs: startMs,
    participantUserId: 'user-a',
    trackingSessionId: 'grs-shared-a',
  });
  const recB = await store.startRecording({
    rideId: 'shared-ride-1',
    name: 'Shared Ride',
    transportCategory: 'motorcycle',
    role: 'rider',
    participantCount: 2,
    participantNames: ['Alex', 'Maya'],
    startedAtMs: startMs,
    participantUserId: 'user-b',
    trackingSessionId: 'grs-shared-b',
  });

  assert.notEqual(recA.localRecordId, recB.localRecordId);
  await store.appendTrackPoint(
    'shared-ride-1',
    { latitude: 37.77, longitude: -122.41, timestampMs: startMs + 1000, accuracyMeters: 5, speedMps: 10, headingDegrees: 0 },
    'user-a',
    recA.localRecordId
  );
  await store.appendTrackPoint(
    'shared-ride-1',
    { latitude: 37.79, longitude: -122.43, timestampMs: startMs + 1000, accuracyMeters: 5, speedMps: 14, headingDegrees: 90 },
    'user-b',
    recB.localRecordId
  );

  // Legacy NULL-owner row is excluded from both users and signed-out lists.
  assert.deepEqual((await store.listRecords('user-a')).map((r) => r.localRecordId), [recA.localRecordId]);
  assert.deepEqual((await store.listRecords('user-b')).map((r) => r.localRecordId), [recB.localRecordId]);
  assert.deepEqual(await store.listRecords(null), []);

  assert.equal((await store.getSamples('shared-ride-1', 'user-a'))[0].latitude, 37.77);
  assert.equal((await store.getSamples('shared-ride-1', 'user-b'))[0].latitude, 37.79);
});

test('computeRecordStatsFromSamples rejects impossible telemetry spikes when computing distance', () => {
  const startMs = 1_766_000_000_000;
  const stats = computeRecordStatsFromSamples(startMs, startMs + 10_000, [
    {
      id: 1,
      localRecordId: 'grr:r1',
      rideId: 'r1',
      latitude: 37.7749,
      longitude: -122.4194,
      timestampMs: startMs,
      accuracyMeters: 5,
      speedMps: 10,
      headingDegrees: 0,
    },
    {
      id: 2,
      localRecordId: 'grr:r1',
      rideId: 'r1',
      latitude: 40.7128,
      longitude: -74.006,
      timestampMs: startMs + 2000,
      accuracyMeters: 5,
      speedMps: 10,
      headingDegrees: 0,
    },
  ]);

  assert.equal(stats.distanceMeters, 0);
  assert.equal(stats.durationMs, 10_000);
});

test('buildFilteredGroupRidePoints and computeRecordStatsFromSamples block dt<=0 teleports and keep lastAccepted anchor across spikes', () => {
  const startMs = 1_766_000_000_000;
  const samples: GroupRideLocalSample[] = [
    {
      id: 1,
      localRecordId: 'grr:r2',
      rideId: 'r2',
      latitude: 37.7749,
      longitude: -122.4194,
      timestampMs: startMs,
      accuracyMeters: 5,
      speedMps: 8,
      headingDegrees: 0,
    },
    // Duplicate/non-increasing timestamp far away -> must NOT add teleport distance!
    {
      id: 2,
      localRecordId: 'grr:r2',
      rideId: 'r2',
      latitude: 37.85,
      longitude: -122.5,
      timestampMs: startMs,
      accuracyMeters: 5,
      speedMps: 150,
      headingDegrees: 0,
    },
    // Degraded accuracy spatial jump -> excluded from polyline & anchor
    {
      id: 3,
      localRecordId: 'grr:r2',
      rideId: 'r2',
      latitude: 40.7128,
      longitude: -74.006,
      timestampMs: startMs + 4_000,
      accuracyMeters: 450,
      speedMps: 120,
      headingDegrees: 0,
    },
    // Normal subsequent point 5s later (~111m north of point 1) -> must compare from point 1, not point 3!
    {
      id: 4,
      localRecordId: 'grr:r2',
      rideId: 'r2',
      latitude: 37.7759,
      longitude: -122.4194,
      timestampMs: startMs + 8_000,
      accuracyMeters: 5,
      speedMps: 14,
      headingDegrees: 0,
    },
  ];

  const filtered = buildFilteredGroupRidePoints(samples);
  assert.equal(filtered.length, 2);
  assert.equal(filtered[0].rawIndex, 0);
  assert.equal(filtered[1].rawIndex, 3);
  assert.ok(filtered[1].cumulativeDistanceMeters > 90 && filtered[1].cumulativeDistanceMeters < 130);

  const stats = computeRecordStatsFromSamples(startMs, startMs + 8_000, samples);
  assert.equal(stats.distanceMeters, filtered[1].cumulativeDistanceMeters);
  assert.equal(stats.maxSpeedMps, 14);
  assert.equal(stats.previewCoordinates.length, 2);
});

test('appendTrackPoint performs single prior getSamples read per appended fix', async () => {
  const basePort = createMemoryPort();
  let getSamplesCalls = 0;
  const countedPort: WebIdbBackend = {
    ...basePort,
    async getSamples(localRecordId) {
      getSamplesCalls += 1;
      return basePort.getSamples(localRecordId);
    },
  };
  const store = new GroupRideLocalHistoryStore(countedPort);
  const startMs = 1_766_000_000_000;
  await store.startRecording({
    rideId: 'ride-perf-1',
    name: 'Perf Test Ride',
    transportCategory: 'bicycle',
    role: 'rider',
    participantCount: 1,
    participantNames: ['Alex'],
    startedAtMs: startMs,
    participantUserId: 'user-a',
    trackingSessionId: 'grs-perf-1',
  });

  await store.appendTrackPoint(
    'ride-perf-1',
    { latitude: 37.7749, longitude: -122.4194, timestampMs: startMs + 1000, accuracyMeters: 5, speedMps: 5, headingDegrees: 0 },
    'user-a'
  );
  assert.equal(getSamplesCalls, 1);

  await store.appendTrackPoint(
    'ride-perf-1',
    { latitude: 37.7755, longitude: -122.4194, timestampMs: startMs + 5000, accuracyMeters: 5, speedMps: 8, headingDegrees: 0 },
    'user-a'
  );
  assert.equal(getSamplesCalls, 2);

  const record = await store.getRecord('ride-perf-1', 'user-a');
  assert.equal(record?.sampleCount, 2);
  assert.ok((record?.distanceMeters ?? 0) > 50);
  assert.deepEqual(record?.startLocation, { latitude: 37.7749, longitude: -122.4194 });
  assert.deepEqual(record?.endLocation, { latitude: 37.7755, longitude: -122.4194 });
});

test('finalizeInterruptedRecord marks orphaned recording interrupted without losing samples or touching active rides', async () => {
  const store = new GroupRideLocalHistoryStore(createMemoryPort());
  const startMs = 1_766_000_000_000;

  await store.startRecording({
    rideId: 'ride-active-1',
    name: 'Still Active',
    transportCategory: 'motorcycle',
    role: 'leader',
    participantCount: 2,
    participantNames: ['Alex', 'Maya'],
    startedAtMs: startMs,
    participantUserId: 'user-a',
    trackingSessionId: 'grs-active-1',
  });
  await store.startRecording({
    rideId: 'ride-orphan-1',
    name: 'Interrupted Run',
    transportCategory: 'motorcycle',
    role: 'rider',
    participantCount: 2,
    participantNames: ['Alex', 'Maya'],
    startedAtMs: startMs,
    participantUserId: 'user-a',
    trackingSessionId: 'grs-orphan-1',
  });
  await store.appendTrackPoint(
    'ride-orphan-1',
    { latitude: 37.7749, longitude: -122.4194, timestampMs: startMs + 5_000, accuracyMeters: 5, speedMps: 10, headingDegrees: 0 },
    'user-a'
  );
  await store.appendTrackPoint(
    'ride-orphan-1',
    { latitude: 37.7769, longitude: -122.4194, timestampMs: startMs + 25_000, accuracyMeters: 5, speedMps: 12, headingDegrees: 0 },
    'user-a'
  );

  // Active recording must be excluded from recoverable drafts and protected from finalization
  const drafts = await store.listRecoverableDrafts('user-a', 'ride-active-1');
  assert.deepEqual(drafts.map((d) => d.rideId), ['ride-orphan-1']);
  await assert.rejects(
    () => store.finalizeInterruptedRecord('ride-active-1', 'user-a', 'ride-active-1'),
    /currently recording/i
  );

  // Orphaned recording finalizes honestly as interrupted, anchored at last sample timestamp
  const firstFinal = await store.finalizeInterruptedRecord('ride-orphan-1', 'user-a', 'ride-active-1');
  assert.ok(firstFinal);
  const rec = await store.getRecord('ride-orphan-1', 'user-a');
  assert.equal(rec?.status, 'interrupted');
  assert.equal(rec?.endedAtMs, startMs + 25_000);
  assert.equal(rec?.sampleCount, 2);
  assert.equal((await store.getSamples('ride-orphan-1', 'user-a')).length, 2);
  assert.deepEqual(rec?.startLocation, { latitude: 37.7749, longitude: -122.4194 });
  assert.deepEqual(rec?.endLocation, { latitude: 37.7769, longitude: -122.4194 });

  // Second finalization is idempotent and preserves original interrupted endedAtMs
  await store.finalizeInterruptedRecord('ride-orphan-1', 'user-a', 'ride-active-1');
  const recAfter = await store.getRecord('ride-orphan-1', 'user-a');
  assert.equal(recAfter?.status, 'interrupted');
  assert.equal(recAfter?.endedAtMs, startMs + 25_000);
});
