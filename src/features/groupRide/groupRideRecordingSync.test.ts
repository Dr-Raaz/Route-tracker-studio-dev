import test from 'node:test';
import assert from 'node:assert/strict';
import type { GroupRideSession } from './groupRideTypes';
import {
  createGroupRideRecordingSyncController,
  type GroupRideRecordingSyncPort,
} from './groupRideRecordingSync';
import { GroupRideLocalHistoryStore } from '../../services/groupRide/groupRideLocalHistoryStore';

function buildActiveRide(overrides: Partial<GroupRideSession> = {}): GroupRideSession {
  return {
    id: 'ride-101',
    name: 'Sunday Coastal Loop',
    destination: 'Half Moon Bay',
    description: null,
    transportCategory: 'motorcycle',
    status: 'active',
    maxParticipants: 20,
    joiningPolicy: 'restricted',
    isServerBacked: true,
    ownerUserId: 'user-1',
    leaderUserId: 'user-1',
    sweepUserId: null,
    groupUsername: 'sunday_loop',
    hasPassword: true,
    allowCredentialJoining: true,
    allowFriendInvitations: true,
    participants: [
      {
        userId: 'user-1',
        displayName: 'Alex Rider',
        username: 'alex',
        role: 'leader',
        transportCategory: 'motorcycle',
        readiness: 'ready',
        isCurrentUser: true,
      },
    ],
    createdAtIso: '2026-12-19T08:00:00.000Z',
    startedAtIso: '2026-12-19T08:05:00.000Z',
    endedAtIso: null,
    ...overrides,
  };
}

test('failed recording startup leaves activeRecordingId unset, surfaces error, and allows clean retry without duplicates', async () => {
  let startCalls = 0;
  let shouldFail = true;
  const startedRideIds: string[] = [];
  const metadataCalls: string[] = [];
  const finalizedRideIds: string[] = [];

  const port: GroupRideRecordingSyncPort = {
    async startRecording(input) {
      startCalls++;
      if (shouldFail) {
        throw new Error('Location permission is required to record this Group Ride.');
      }
      startedRideIds.push(input.rideId);
      return { started: true };
    },
    async updateMetadata(rideId) {
      metadataCalls.push(rideId);
    },
    async finalizeRideRecording(rideId) {
      finalizedRideIds.push(rideId);
      return null;
    },
  };

  const controller = createGroupRideRecordingSyncController(port);
  const ride = buildActiveRide();

  // First attempt fails -> must NOT set activeRecordingId
  const first = await controller.sync({
    liveActiveRide: ride,
    userId: 'user-1',
    auth: {
      supabaseUrl: 'https://example.supabase.co',
      publishableKey: 'anon-key',
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
    },
  });
  assert.equal(first.startedNow, false);
  assert.equal(first.isRecordingActive, false);
  assert.equal(first.activeRecordingId, null);
  assert.equal(
    first.recordingError,
    'Location permission is required to record this Group Ride.'
  );
  assert.equal(controller.getState().activeRecordingId, null);

  // Retry succeeds -> confirms active and clears error
  shouldFail = false;
  const second = await controller.sync({
    liveActiveRide: ride,
    userId: 'user-1',
    forceRetry: true,
  });
  assert.equal(second.startedNow, true);
  assert.equal(second.isRecordingActive, true);
  assert.equal(second.activeRecordingId, 'ride-101');
  assert.equal(second.recordingError, null);
  assert.deepEqual(startedRideIds, ['ride-101']);

  // Subsequent sync for same active ride only updates metadata (no duplicate start)
  const third = await controller.sync({
    liveActiveRide: buildActiveRide({ name: 'Sunday Coastal Loop v2' }),
    userId: 'user-1',
  });
  assert.equal(third.startedNow, false);
  assert.equal(third.isRecordingActive, true);
  assert.equal(startCalls, 2);
  assert.deepEqual(metadataCalls, ['ride-101']);

  // Ride leaves activeRides while user stays signed in -> finalizes cleanly
  const fourth = await controller.sync({
    liveActiveRide: null,
    userId: 'user-1',
  });
  assert.equal(fourth.isRecordingActive, false);
  assert.equal(fourth.activeRecordingId, null);
  assert.deepEqual(finalizedRideIds, ['ride-101']);
});

test('startRecording returning started: false is treated as failure and never marks ride active', async () => {
  const controller = createGroupRideRecordingSyncController({
    async startRecording() {
      return { started: false };
    },
    async updateMetadata() {},
    async finalizeRideRecording() {
      return null;
    },
  });

  const outcome = await controller.sync({
    liveActiveRide: buildActiveRide(),
    userId: 'user-1',
  });

  assert.equal(outcome.isRecordingActive, false);
  assert.equal(outcome.activeRecordingId, null);
  assert.match(outcome.recordingError ?? '', /did not confirm startup/i);
});

test('concurrent start syncs for the same ride suppress duplicate startRecording calls', async () => {
  let resolveStart!: (value: { started: boolean }) => void;
  let startCalls = 0;

  const controller = createGroupRideRecordingSyncController({
    startRecording() {
      startCalls++;
      return new Promise((resolve) => {
        resolveStart = resolve;
      });
    },
    async updateMetadata() {},
    async finalizeRideRecording() {
      return null;
    },
  });

  const ride = buildActiveRide();
  const p1 = controller.sync({ liveActiveRide: ride, userId: 'user-1' });
  const p2 = controller.sync({ liveActiveRide: ride, userId: 'user-1' });

  resolveStart({ started: true });
  const [r1, r2] = await Promise.all([p1, p2]);

  assert.equal(startCalls, 1);
  assert.equal(r1.isRecordingActive, true);
  assert.equal(r2.isRecordingActive, false);
  assert.equal(controller.getState().activeRecordingId, 'ride-101');
});

test('signing out (userId null) clears in-memory state without falsely finalizing persisted ride record', async () => {
  const finalized: string[] = [];
  const controller = createGroupRideRecordingSyncController({
    async startRecording() {
      return { started: true };
    },
    async updateMetadata() {},
    async finalizeRideRecording(rideId) {
      finalized.push(rideId);
      return null;
    },
  });

  await controller.sync({ liveActiveRide: buildActiveRide(), userId: 'user-1' });
  assert.equal(controller.getState().activeRecordingId, 'ride-101');

  const signedOut = await controller.sync({ liveActiveRide: null, userId: null });
  assert.equal(signedOut.activeRecordingId, null);
  assert.equal(signedOut.isRecordingActive, false);
  assert.deepEqual(finalized, []);
});

test('GroupRideLocalHistoryStore finalization is idempotent and preserves samples when ride ends or participant leaves early', async () => {
  const records = new Map<string, any>();
  const samples = new Map<string, any[]>();
  let nextId = 1;

  const store = new GroupRideLocalHistoryStore({
    async putRecord(record) {
      records.set(record.rideId, { ...record });
    },
    async getRecord(rideId) {
      const r = records.get(rideId);
      return r ? { ...r } : null;
    },
    async getAllRecords() {
      return [...records.values()];
    },
    async deleteRecord(rideId) {
      samples.delete(rideId);
      return records.delete(rideId);
    },
    async addSample(sample) {
      const list = samples.get(sample.rideId) ?? [];
      const row = { ...sample, id: nextId++ };
      list.push(row);
      samples.set(sample.rideId, list);
      return row;
    },
    async getSamples(rideId) {
      return [...(samples.get(rideId) ?? [])];
    },
  });

  const startRes = await store.startRecording({
    rideId: 'ride-local-1',
    name: 'Ridge Ride',
    groupUsername: 'ridge_ride',
    destination: 'Summit',
    transportCategory: 'bicycle',
    role: 'rider',
    participantCount: 4,
    participantNames: ['Alex', 'Sam'],
    startedAtMs: Date.parse('2026-12-19T08:00:00.000Z'),
  });
  assert.equal(startRes.started, true);

  await store.appendTrackPoint('ride-local-1', {
    latitude: 37.7749,
    longitude: -122.4194,
    timestampMs: Date.parse('2026-12-19T08:01:00.000Z'),
    accuracyMeters: 5,
    speedMps: 4.5,
    headingDegrees: 90,
  });
  await store.appendTrackPoint('ride-local-1', {
    latitude: 37.7759,
    longitude: -122.4184,
    timestampMs: Date.parse('2026-12-19T08:02:00.000Z'),
    accuracyMeters: 4,
    speedMps: 5.0,
    headingDegrees: 45,
  });

  const firstEndIso = '2026-12-19T08:10:00.000Z';
  const summary1 = await store.finalizeRideRecording('ride-local-1', firstEndIso);
  assert.ok(summary1);
  assert.equal(summary1.endedAtIso, firstEndIso);
  assert.equal(summary1.routeCoordinates.length, 2);
  assert.ok(summary1.distanceMeters > 100);

  // Calling finalize again later must NOT overwrite original endedAtIso or erase samples
  const summary2 = await store.finalizeRideRecording(
    'ride-local-1',
    '2026-12-19T09:00:00.000Z'
  );
  assert.ok(summary2);
  assert.equal(summary2.endedAtIso, firstEndIso);
  assert.equal(summary2.routeCoordinates.length, 2);
  assert.equal(summary2.distanceMeters, summary1.distanceMeters);
});
