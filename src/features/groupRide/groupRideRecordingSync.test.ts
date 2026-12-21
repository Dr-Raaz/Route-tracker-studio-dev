import test from 'node:test';
import assert from 'node:assert/strict';
import type { GroupRideSession } from './groupRideTypes';
import {
  classifyGeolocationError,
  createGroupRideRecordingSyncController,
  type GroupRideRecordingSyncPort,
} from './groupRideRecordingSync';
import {
  GroupRideLocalHistoryStore,
  isDuplicateGroupRideTrackPoint,
  isValidGroupRideTrackPoint,
  type GroupRideLocalRecord,
  type GroupRideLocalSample,
} from '../../services/groupRide/groupRideLocalHistoryStore';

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

function createMemoryWebBackend() {
  const records = new Map<string, GroupRideLocalRecord>();
  const samples = new Map<string, GroupRideLocalSample[]>();
  let nextId = 1;

  return {
    async putRecord(record: GroupRideLocalRecord) {
      records.set(record.localRecordId, { ...record });
    },
    async getRecord(localRecordId: string) {
      const r = records.get(localRecordId);
      return r ? { ...r } : null;
    },
    async getAllRecords() {
      return [...records.values()];
    },
    async deleteRecord(localRecordId: string) {
      samples.delete(localRecordId);
      return records.delete(localRecordId);
    },
    async addSample(sample: Omit<GroupRideLocalSample, 'id'>) {
      const list = samples.get(sample.localRecordId) ?? [];
      const row: GroupRideLocalSample = { ...sample, id: nextId++ };
      list.push(row);
      samples.set(sample.localRecordId, list);
      return row;
    },
    async getSamples(localRecordId: string) {
      return [...(samples.get(localRecordId) ?? [])];
    },
  };
}

test('failed recording startup leaves activeRecordingId unset, surfaces error, and allows clean retry without duplicates', async () => {
  let startCalls = 0;
  let shouldFail = true;
  const startedRideIds: string[] = [];
  const startedLocalIds: Array<string | null | undefined> = [];
  const metadataCalls: string[] = [];
  const finalizedRideIds: Array<{ rideId: string; userId?: string | null }> = [];

  const port: GroupRideRecordingSyncPort = {
    async startRecording(input) {
      startCalls++;
      if (shouldFail) {
        throw new Error('Location permission is required to record this Group Ride.');
      }
      startedRideIds.push(input.rideId);
      startedLocalIds.push(input.localRecordId);
      return {
        started: true,
        localRecordId: input.localRecordId ?? undefined,
        trackingSessionId: input.trackingSessionId ?? undefined,
      };
    },
    async updateMetadata(rideId) {
      metadataCalls.push(rideId);
    },
    async finalizeRideRecording(rideId, _endedAtIso, participantUserId) {
      finalizedRideIds.push({ rideId, userId: participantUserId });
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
  assert.equal(first.activeLocalRecordId, null);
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
  assert.ok(second.activeLocalRecordId?.startsWith('grr:grs-ride-101-user-1-'));
  assert.equal(second.recordingError, null);
  assert.deepEqual(startedRideIds, ['ride-101']);
  assert.equal(startedLocalIds[0], second.activeLocalRecordId);

  // Subsequent sync for same active ride only updates metadata (no duplicate start)
  const third = await controller.sync({
    liveActiveRide: buildActiveRide({ name: 'Sunday Coastal Loop v2' }),
    userId: 'user-1',
  });
  assert.equal(third.startedNow, false);
  assert.equal(third.isRecordingActive, true);
  assert.equal(startCalls, 2);
  assert.deepEqual(metadataCalls, ['ride-101']);

  // Ride leaves activeRides while user stays signed in -> finalizes cleanly with user scope
  const fourth = await controller.sync({
    liveActiveRide: null,
    userId: 'user-1',
  });
  assert.equal(fourth.isRecordingActive, false);
  assert.equal(fourth.activeRecordingId, null);
  assert.deepEqual(finalizedRideIds, [{ rideId: 'ride-101', userId: 'user-1' }]);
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
  const store = new GroupRideLocalHistoryStore(createMemoryWebBackend());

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
    participantUserId: 'user-1',
    trackingSessionId: 'grs-local-1',
  });
  assert.equal(startRes.started, true);

  await store.appendTrackPoint(
    'ride-local-1',
    {
      latitude: 37.7749,
      longitude: -122.4194,
      timestampMs: Date.parse('2026-12-19T08:01:00.000Z'),
      accuracyMeters: 5,
      speedMps: 4.5,
      headingDegrees: 90,
    },
    'user-1',
    startRes.localRecordId
  );
  await store.appendTrackPoint(
    'ride-local-1',
    {
      latitude: 37.7759,
      longitude: -122.4184,
      timestampMs: Date.parse('2026-12-19T08:02:00.000Z'),
      accuracyMeters: 4,
      speedMps: 5.0,
      headingDegrees: 45,
    },
    'user-1',
    startRes.localRecordId
  );

  const firstEndIso = '2026-12-19T08:10:00.000Z';
  const summary1 = await store.finalizeRideRecording('ride-local-1', firstEndIso, 'user-1');
  assert.ok(summary1);
  assert.equal(summary1.endedAtIso, firstEndIso);
  assert.equal(summary1.routeCoordinates.length, 2);
  assert.ok(summary1.distanceMeters > 100);

  // Calling finalize again later must NOT overwrite original endedAtIso or erase samples
  const summary2 = await store.finalizeRideRecording(
    'ride-local-1',
    '2026-12-19T09:00:00.000Z',
    'user-1'
  );
  assert.ok(summary2);
  assert.equal(summary2.endedAtIso, firstEndIso);
  assert.equal(summary2.routeCoordinates.length, 2);
  assert.equal(summary2.distanceMeters, summary1.distanceMeters);

  // Attempting to reopen a completed ride must fail and preserve completed state/samples
  await assert.rejects(
    () =>
      store.startRecording({
        rideId: 'ride-local-1',
        name: 'Ridge Ride',
        transportCategory: 'bicycle',
        role: 'rider',
        participantCount: 4,
        participantNames: ['Alex', 'Sam'],
        participantUserId: 'user-1',
      }),
    /already ended/i
  );
  const afterRejectedReopen = await store.getRecord('ride-local-1', 'user-1');
  assert.equal(afterRejectedReopen?.status, 'completed');
  assert.equal(afterRejectedReopen?.sampleCount, 2);
});

test('passive browsing does not auto-start a brand-new recording, while explicit entry and active recovery reuse localRecordId', async () => {
  const startedInputs: Array<{
    rideId: string;
    userId?: string | null;
    sessionId?: string | null;
    localRecordId?: string | null;
  }> = [];
  const controller = createGroupRideRecordingSyncController({
    async startRecording(input) {
      startedInputs.push({
        rideId: input.rideId,
        userId: input.participantUserId,
        sessionId: input.trackingSessionId,
        localRecordId: input.localRecordId,
      });
      return {
        started: true,
        localRecordId: input.localRecordId ?? undefined,
        trackingSessionId: input.trackingSessionId ?? undefined,
      };
    },
    async updateMetadata() {},
    async finalizeRideRecording() {
      return null;
    },
  });

  const ride = buildActiveRide();

  // Passive dashboard load without existing local recording -> must NOT start
  const passive = await controller.sync({
    liveActiveRide: ride,
    userId: 'user-1',
    shouldStartNew: false,
    hasExistingLocalRecording: false,
  });
  assert.equal(passive.startedNow, false);
  assert.equal(passive.isRecordingActive, false);
  assert.equal(startedInputs.length, 0);

  // Explicit entry into tracking experience -> starts with distinct trackingSessionId + localRecordId
  const explicit = await controller.sync({
    liveActiveRide: ride,
    userId: 'user-1',
    shouldStartNew: true,
    hasExistingLocalRecording: false,
  });
  assert.equal(explicit.startedNow, true);
  assert.equal(explicit.isRecordingActive, true);
  assert.equal(startedInputs.length, 1);
  assert.equal(startedInputs[0].userId, 'user-1');
  assert.ok(startedInputs[0].sessionId?.startsWith('grs-ride-101-user-1-'));
  assert.equal(startedInputs[0].localRecordId, `grr:${startedInputs[0].sessionId}`);

  // Returning to dashboard keeps recording active without duplicate start
  const navigatedBack = await controller.sync({
    liveActiveRide: ride,
    userId: 'user-1',
    shouldStartNew: false,
    hasExistingLocalRecording: true,
  });
  assert.equal(navigatedBack.startedNow, false);
  assert.equal(navigatedBack.isRecordingActive, true);
  assert.equal(startedInputs.length, 1);

  // Fresh controller recovering an already-active local recording reuses existing localRecordId & sessionId
  const recoveredController = createGroupRideRecordingSyncController({
    async startRecording(input) {
      startedInputs.push({
        rideId: input.rideId,
        userId: input.participantUserId,
        sessionId: input.trackingSessionId,
        localRecordId: input.localRecordId,
      });
      return {
        started: true,
        localRecordId: input.localRecordId ?? undefined,
        trackingSessionId: input.trackingSessionId ?? undefined,
      };
    },
    async updateMetadata() {},
    async finalizeRideRecording() {
      return null;
    },
  });
  const recovered = await recoveredController.sync({
    liveActiveRide: ride,
    userId: 'user-1',
    shouldStartNew: false,
    hasExistingLocalRecording: true,
    existingLocalRecordId: 'grr:persisted-session-9',
    existingTrackingSessionId: 'persisted-session-9',
  });
  assert.equal(recovered.startedNow, true);
  assert.equal(recovered.isRecordingActive, true);
  assert.equal(startedInputs[1].localRecordId, 'grr:persisted-session-9');
  assert.equal(startedInputs[1].sessionId, 'persisted-session-9');
});

test('account switch isolates recording ownership and avoids carrying previous user active state', async () => {
  const startedUsers: Array<string | null | undefined> = [];
  const controller = createGroupRideRecordingSyncController({
    async startRecording(input) {
      startedUsers.push(input.participantUserId);
      return { started: true };
    },
    async updateMetadata() {},
    async finalizeRideRecording() {
      return null;
    },
  });

  await controller.sync({ liveActiveRide: buildActiveRide(), userId: 'user-a', shouldStartNew: true });
  assert.equal(controller.getState().activeRecordingUserId, 'user-a');

  // Switching to user-b passively does NOT inherit user-a's active recording state
  const afterSwitchPassive = await controller.sync({
    liveActiveRide: buildActiveRide({ id: 'ride-202' }),
    userId: 'user-b',
    shouldStartNew: false,
    hasExistingLocalRecording: false,
  });
  assert.equal(afterSwitchPassive.isRecordingActive, false);
  assert.equal(controller.getState().activeRecordingId, null);
  assert.equal(controller.getState().activeLocalRecordId, null);
  assert.equal(controller.getState().activeRecordingUserId, null);
  assert.deepEqual(startedUsers, ['user-a']);
});

test('web track point validation rejects invalid coordinates and suppresses duplicates and post-end points', async () => {
  const store = new GroupRideLocalHistoryStore(createMemoryWebBackend());

  assert.equal(
    isValidGroupRideTrackPoint({
      latitude: 95,
      longitude: -122.4,
      timestampMs: 1000,
      accuracyMeters: 5,
      speedMps: null,
      headingDegrees: null,
    }),
    false
  );
  assert.equal(
    isValidGroupRideTrackPoint({
      latitude: 37.7,
      longitude: Number.NaN,
      timestampMs: 1000,
      accuracyMeters: 5,
      speedMps: null,
      headingDegrees: null,
    }),
    false
  );
  assert.equal(
    isValidGroupRideTrackPoint({
      latitude: 37.7,
      longitude: -122.4,
      timestampMs: 0,
      accuracyMeters: 5,
      speedMps: null,
      headingDegrees: null,
    }),
    false
  );
  assert.equal(
    isDuplicateGroupRideTrackPoint(
      [{ timestampMs: 1000, latitude: 37.7749, longitude: -122.4194 }],
      { timestampMs: 1000, latitude: 37.7749001, longitude: -122.4194001 }
    ),
    true
  );

  const startRes = await store.startRecording({
    rideId: 'ride-val-1',
    name: 'City Loop',
    transportCategory: 'car',
    role: 'leader',
    participantCount: 2,
    participantNames: ['Alex'],
    startedAtMs: 1_760_000_000_000,
    participantUserId: 'user-1',
    trackingSessionId: 'grs-ride-val-1-test',
  });

  const basePoint = {
    latitude: 37.7749,
    longitude: -122.4194,
    timestampMs: 1_760_000_005_000,
    accuracyMeters: 6,
    speedMps: 8,
    headingDegrees: 180,
  };
  await store.appendTrackPoint('ride-val-1', basePoint, 'user-1', startRes.localRecordId);
  await store.appendTrackPoint('ride-val-1', basePoint, 'user-1', startRes.localRecordId);
  await store.appendTrackPoint(
    'ride-val-1',
    { ...basePoint, latitude: -120, timestampMs: 1_760_000_010_000 },
    'user-1',
    startRes.localRecordId
  );
  await store.appendTrackPoint(
    'ride-val-1',
    { ...basePoint, longitude: 200, timestampMs: 1_760_000_011_000 },
    'user-1',
    startRes.localRecordId
  );

  assert.equal((await store.getSamples('ride-val-1', 'user-1')).length, 1);

  await store.finalizeRideRecording('ride-val-1', new Date(1_760_000_020_000).toISOString(), 'user-1');
  await store.appendTrackPoint(
    'ride-val-1',
    {
      ...basePoint,
      latitude: 37.78,
      timestampMs: 1_760_000_025_000,
    },
    'user-1',
    startRes.localRecordId
  );
  assert.equal((await store.getSamples('ride-val-1', 'user-1')).length, 1);
  const rec = await store.getRecord('ride-val-1', 'user-1');
  assert.equal(rec?.trackingSessionId, 'grs-ride-val-1-test');
  assert.equal(rec?.participantUserId, 'user-1');
  assert.equal(rec?.localRecordId, 'grr:grs-ride-val-1-test');
});

test('classifyGeolocationError maps browser error codes to honest Phase 3 states', () => {
  const denied = classifyGeolocationError({ code: 1 });
  assert.equal(denied.phase, 'permission_missing');
  assert.equal(denied.isLocationAvailable, false);
  assert.match(denied.message, /permission/i);

  const unavailable = classifyGeolocationError({ code: 2 });
  assert.equal(unavailable.phase, 'signal_unavailable');
  assert.equal(unavailable.isLocationAvailable, false);

  const timeout = classifyGeolocationError({ code: 3 });
  assert.equal(timeout.phase, 'signal_unavailable');
  assert.equal(timeout.isLocationAvailable, false);
});

test('concurrent finalizeExplicitly calls coalesce and surface finalization failures honestly', async () => {
  let resolveFinalize!: () => void;
  let finalizeCalls = 0;

  const controller = createGroupRideRecordingSyncController({
    async startRecording() {
      return { started: true };
    },
    async updateMetadata() {},
    finalizeRideRecording() {
      finalizeCalls += 1;
      return new Promise<void>((resolve) => {
        resolveFinalize = resolve;
      });
    },
  });

  await controller.sync({ liveActiveRide: buildActiveRide(), userId: 'user-1' });
  const p1 = controller.finalizeExplicitly('ride-101', '2026-12-19T09:00:00.000Z', 'user-1');
  const p2 = controller.finalizeExplicitly('ride-101', '2026-12-19T09:00:05.000Z', 'user-1');
  resolveFinalize();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(finalizeCalls, 1);
  assert.equal(r1.finalized, true);
  assert.equal(r2.finalized, true);
  assert.equal(r1.error, null);

  const failingController = createGroupRideRecordingSyncController({
    async startRecording() {
      return { started: true };
    },
    async updateMetadata() {},
    async finalizeRideRecording() {
      throw new Error('Disk write failed while finalizing.');
    },
  });
  await failingController.sync({ liveActiveRide: buildActiveRide(), userId: 'user-1' });
  const failed = await failingController.finalizeExplicitly(
    'ride-101',
    '2026-12-19T09:00:00.000Z',
    'user-1'
  );
  assert.equal(failed.finalized, false);
  assert.equal(failed.error, 'Disk write failed while finalizing.');
  assert.equal(
    failingController.getState().recordingError,
    'Disk write failed while finalizing.'
  );
});

