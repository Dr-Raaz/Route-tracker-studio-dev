import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GROUP_RIDE_INDEXED_DB_NAME,
  GroupRideLocalHistoryStore,
  computeRecordStatsFromSamples,
  type GroupRideLocalRecord,
  type GroupRideLocalSample,
} from '../../services/groupRide/groupRideLocalHistoryStore';
import { IndexedDbService } from './../../services/storage/IndexedDbService';

function createMemoryPort() {
  const records = new Map<string, GroupRideLocalRecord>();
  const samples = new Map<string, GroupRideLocalSample[]>();
  let nextId = 1;

  return {
    async putRecord(record: GroupRideLocalRecord) {
      records.set(record.rideId, { ...record });
    },
    async getRecord(rideId: string) {
      const found = records.get(rideId);
      return found ? { ...found } : null;
    },
    async getAllRecords() {
      return [...records.values()].sort((a, b) => b.startedAtMs - a.startedAtMs);
    },
    async deleteRecord(rideId: string) {
      samples.delete(rideId);
      return records.delete(rideId);
    },
    async addSample(sample: Omit<GroupRideLocalSample, 'id'>) {
      const created: GroupRideLocalSample = { ...sample, id: nextId++ };
      const list = samples.get(sample.rideId) ?? [];
      list.push(created);
      samples.set(sample.rideId, list);
      return created;
    },
    async getSamples(rideId: string) {
      return [...(samples.get(rideId) ?? [])].sort(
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

  await store.startRecording({
    rideId: 'ride-alpha-1',
    name: 'Sunday Coastal Run',
    groupUsername: 'sunday_coast',
    destination: 'Half Moon Bay',
    transportCategory: 'motorcycle',
    role: 'leader',
    participantCount: 4,
    participantNames: ['Alex', 'Maya', 'Sam', 'Kai'],
    startedAtMs: startMs,
  });

  await store.appendTrackPoint('ride-alpha-1', {
    latitude: 37.7749,
    longitude: -122.4194,
    timestampMs: startMs + 1000,
    accuracyMeters: 5,
    speedMps: 12.5,
    headingDegrees: 180,
  });

  await store.appendTrackPoint('ride-alpha-1', {
    latitude: 37.7839,
    longitude: -122.4194,
    timestampMs: startMs + 61_000,
    accuracyMeters: 4,
    speedMps: 16.5,
    headingDegrees: 0,
  });

  await store.updateMetadata('ride-alpha-1', {
    participantCount: 5,
    participantNames: ['Alex', 'Maya', 'Sam', 'Kai', 'Noah'],
  });

  const summary = await store.finalizeRideRecording(
    'ride-alpha-1',
    new Date(startMs + 120_000).toISOString()
  );

  assert.ok(summary);
  assert.equal(summary.id, 'ride-alpha-1');
  assert.equal(summary.participantCount, 5);
  assert.ok(summary.distanceMeters > 900 && summary.distanceMeters < 1100);
  assert.equal(summary.durationMs, 120_000);
  assert.equal(summary.routeCoordinates.length, 2);

  const record = await store.getRecord('ride-alpha-1');
  assert.ok(record);
  assert.equal(record.status, 'completed');
  assert.equal(record.role, 'leader');
  assert.equal(record.groupUsername, 'sunday_coast');
  assert.equal(record.sampleCount, 2);
  assert.equal(record.maxSpeedMps, 16.5);
  assert.equal(record.participantNames.length, 5);

  const savedSamples = await store.getSamples('ride-alpha-1');
  assert.equal(savedSamples.length, 2);

  const deleted = await store.deleteRecord('ride-alpha-1');
  assert.equal(deleted, true);
  assert.equal(await store.getRecord('ride-alpha-1'), null);
  assert.equal((await store.getSamples('ride-alpha-1')).length, 0);
});

test('computeRecordStatsFromSamples rejects impossible telemetry spikes when computing distance', () => {
  const startMs = 1_766_000_000_000;
  const stats = computeRecordStatsFromSamples(startMs, startMs + 10_000, [
    {
      id: 1,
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
      rideId: 'r1',
      // >5000 km in 2 seconds -> rejected spike (> 90 m/s threshold)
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
