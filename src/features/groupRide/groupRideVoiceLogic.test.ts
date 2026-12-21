import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_GROUP_RIDE_VOICE_SETTINGS,
  VOICE_PRIORITY,
  VOICE_STALE_TTL_MS,
  buildGroupRideAlertVoiceEventId,
  buildRideStartedVoiceEventId,
  createGroupRideVoiceCoordinator,
  formatGroupRideAnnouncementText,
  getVoiceEventPriority,
  isVoiceEventAllowedBySettings,
  sanitizeSpokenRiderName,
  type GroupRideVoiceSpeakRequest,
  type GroupRideVoiceSpeakerPort,
} from './groupRideVoiceLogic';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createMockSpeaker(opts?: {
  manual?: boolean;
  failWith?: Error | null;
}) {
  const spoken: GroupRideVoiceSpeakRequest[] = [];
  const pending = new Map<string, Deferred<void>>();
  const clearedRides: string[] = [];
  const externalMarks: Array<{ eventId: string; rideId: string; createdAtMs: number }> = [];
  let stopCalls = 0;

  const speaker: GroupRideVoiceSpeakerPort = {
    async speak(request) {
      spoken.push(request);
      if (opts?.failWith) {
        throw opts.failWith;
      }
      if (opts?.manual) {
        const d = createDeferred<void>();
        pending.set(request.utteranceId, d);
        return d.promise;
      }
    },
    async stop() {
      stopCalls += 1;
      if (opts?.manual) {
        for (const [, d] of pending) {
          d.resolve();
        }
        pending.clear();
      }
    },
    onExternalAnnounced(eventId, rideId, createdAtMs) {
      externalMarks.push({ eventId, rideId, createdAtMs });
    },
    onClearRide(rideId) {
      clearedRides.push(rideId);
    },
  };

  return {
    speaker,
    spoken,
    pending,
    clearedRides,
    externalMarks,
    getStopCalls: () => stopCalls,
    finishFirst() {
      const entry = pending.entries().next().value as [string, Deferred<void>] | undefined;
      if (entry) {
        pending.delete(entry[0]);
        entry[1].resolve();
      }
    },
  };
}

const ACTIVE_CONTEXT = {
  rideId: 'ride-1',
  status: 'active' as const,
  currentUserId: 'me',
  activeParticipantIds: new Set(['me', 'alex', 'sam', 'priya']),
};

const ALL_ON = {
  enabled: true,
  alertsEnabled: true,
  statusEnabled: true,
};

test('DEFAULT_GROUP_RIDE_VOICE_SETTINGS defaults master toggle to OFF for privacy', () => {
  assert.equal(DEFAULT_GROUP_RIDE_VOICE_SETTINGS.enabled, false);
  assert.equal(DEFAULT_GROUP_RIDE_VOICE_SETTINGS.alertsEnabled, true);
  assert.equal(DEFAULT_GROUP_RIDE_VOICE_SETTINGS.statusEnabled, true);
});

test('formats exact spoken phrasing for all 7 Group Ride voice announcement types', () => {
  const now = 1_700_000_000_000;

  assert.equal(
    formatGroupRideAnnouncementText({
      eventId: 'e1',
      rideId: 'ride-1',
      kind: 'ride_started',
      riderCount: 5,
      createdAtMs: now,
    }),
    'Ride started with 5 riders.'
  );

  assert.equal(
    formatGroupRideAnnouncementText({
      eventId: 'e1b',
      rideId: 'ride-1',
      kind: 'ride_started',
      riderCount: 1,
      createdAtMs: now,
    }),
    'Ride started with 1 rider.'
  );

  assert.equal(
    formatGroupRideAnnouncementText({
      eventId: 'e2',
      rideId: 'ride-1',
      kind: 'rider_falling_behind',
      riderName: 'Alex',
      distanceBehindKm: 1.24,
      createdAtMs: now,
    }),
    'Alex is 1.2 kilometers behind the group.'
  );

  assert.equal(
    formatGroupRideAnnouncementText({
      eventId: 'e2b',
      rideId: 'ride-1',
      kind: 'rider_falling_behind',
      riderName: 'Alex',
      distanceBehindKm: 2,
      createdAtMs: now,
    }),
    'Alex is 2 kilometers behind the group.'
  );

  assert.equal(
    formatGroupRideAnnouncementText({
      eventId: 'e3',
      rideId: 'ride-1',
      kind: 'rider_stopped',
      riderName: 'Sam',
      createdAtMs: now,
    }),
    'Sam has stopped.'
  );

  assert.equal(
    formatGroupRideAnnouncementText({
      eventId: 'e4',
      rideId: 'ride-1',
      kind: 'fuel',
      riderName: 'Priya',
      createdAtMs: now,
    }),
    'Priya needs fuel.'
  );

  assert.equal(
    formatGroupRideAnnouncementText({
      eventId: 'e5',
      rideId: 'ride-1',
      kind: 'break',
      riderName: 'Alex',
      createdAtMs: now,
    }),
    'Alex is taking a break.'
  );

  assert.equal(
    formatGroupRideAnnouncementText({
      eventId: 'e6',
      rideId: 'ride-1',
      kind: 'help',
      riderName: 'Sam',
      createdAtMs: now,
    }),
    'Sam needs help.'
  );

  assert.equal(
    formatGroupRideAnnouncementText({
      eventId: 'e7',
      rideId: 'ride-1',
      kind: 'sos',
      riderName: 'Priya',
      createdAtMs: now,
    }),
    'S O S from Priya.'
  );
});

test('never speaks coordinates, emails, URLs, or missing invalid values', () => {
  assert.equal(sanitizeSpokenRiderName('Alex 37.7749, -122.4194'), 'Alex');
  assert.equal(sanitizeSpokenRiderName('37.7749, -122.4194'), 'A rider');
  assert.equal(sanitizeSpokenRiderName('rider@example.com'), 'A rider');
  assert.equal(sanitizeSpokenRiderName('https://example.com/secret'), 'A rider');
  assert.equal(sanitizeSpokenRiderName('@sam_rider'), 'sam_rider');
  assert.equal(sanitizeSpokenRiderName('   '), 'A rider');
  assert.equal(
    formatGroupRideAnnouncementText({
      eventId: 'bad-count',
      rideId: 'ride-1',
      kind: 'ride_started',
      riderCount: 0,
      createdAtMs: 1000,
    }),
    null
  );
  assert.equal(
    formatGroupRideAnnouncementText({
      eventId: 'bad-dist',
      rideId: 'ride-1',
      kind: 'rider_falling_behind',
      riderName: 'Alex',
      distanceBehindKm: Number.NaN,
      createdAtMs: 1000,
    }),
    null
  );
});

test('respects master toggle and independent alert/status category toggles', async () => {
  const nowMs = 1_700_000_000_000;
  const mock = createMockSpeaker();
  const coordinator = createGroupRideVoiceCoordinator(mock.speaker, { now: () => nowMs });
  coordinator.setActiveRideContext(ACTIVE_CONTEXT);

  // Master OFF blocks everything including SOS.
  assert.equal(isVoiceEventAllowedBySettings('sos', DEFAULT_GROUP_RIDE_VOICE_SETTINGS), false);
  const masterOffResult = await coordinator.announce({
    eventId: buildGroupRideAlertVoiceEventId('ride-1', 'a1'),
    rideId: 'ride-1',
    kind: 'sos',
    subjectUserId: 'alex',
    riderName: 'Alex',
    status: 'active',
    createdAtMs: nowMs,
  });
  assert.equal(masterOffResult.announced, false);
  assert.equal(masterOffResult.reason, 'master_disabled');
  assert.equal(mock.spoken.length, 0);

  // Alerts OFF blocks Fuel/Break/Help/SOS but allows status.
  coordinator.updateSettings({ enabled: true, alertsEnabled: false, statusEnabled: true });
  const alertBlocked = await coordinator.announce({
    eventId: buildGroupRideAlertVoiceEventId('ride-1', 'a2'),
    rideId: 'ride-1',
    kind: 'fuel',
    subjectUserId: 'alex',
    riderName: 'Alex',
    status: 'active',
    createdAtMs: nowMs,
  });
  assert.equal(alertBlocked.announced, false);
  assert.equal(alertBlocked.reason, 'category_disabled');

  const statusAllowed = await coordinator.announce({
    eventId: buildRideStartedVoiceEventId('ride-1'),
    rideId: 'ride-1',
    kind: 'ride_started',
    riderCount: 4,
    allowSelf: true,
    createdAtMs: nowMs,
  });
  assert.equal(statusAllowed.announced, true);
  assert.equal(mock.spoken[0]?.text, 'Ride started with 4 riders.');

  // Status OFF blocks rider_stopped / ride_started but allows Fuel.
  coordinator.updateSettings({ enabled: true, alertsEnabled: true, statusEnabled: false });
  const statusBlocked = await coordinator.announce({
    eventId: 'stopped-1',
    rideId: 'ride-1',
    kind: 'rider_stopped',
    subjectUserId: 'sam',
    riderName: 'Sam',
    createdAtMs: nowMs,
  });
  assert.equal(statusBlocked.announced, false);
  assert.equal(statusBlocked.reason, 'category_disabled');

  const alertAllowed = await coordinator.announce({
    eventId: buildGroupRideAlertVoiceEventId('ride-1', 'a3'),
    rideId: 'ride-1',
    kind: 'break',
    subjectUserId: 'sam',
    riderName: 'Sam',
    status: 'active',
    createdAtMs: nowMs,
  });
  assert.equal(alertAllowed.announced, true);
  assert.equal(mock.spoken[1]?.text, 'Sam is taking a break.');
});

test('deduplicates repeated Realtime and FCM deliveries with the same stable event ID', async () => {
  const nowMs = 1_700_000_000_000;
  const mock = createMockSpeaker();
  const coordinator = createGroupRideVoiceCoordinator(mock.speaker, { now: () => nowMs });
  coordinator.updateSettings(ALL_ON);
  coordinator.setActiveRideContext(ACTIVE_CONTEXT);

  const eventId = buildGroupRideAlertVoiceEventId('ride-1', 'alert-99');
  const first = await coordinator.announce({
    eventId,
    rideId: 'ride-1',
    kind: 'help',
    subjectUserId: 'priya',
    riderName: 'Priya',
    status: 'active',
    createdAtMs: nowMs,
  });
  const duplicate = await coordinator.announce({
    eventId,
    rideId: 'ride-1',
    kind: 'help',
    subjectUserId: 'priya',
    riderName: 'Priya',
    status: 'active',
    createdAtMs: nowMs,
  });

  assert.equal(first.announced, true);
  assert.equal(duplicate.announced, false);
  assert.equal(duplicate.reason, 'duplicate_event');
  assert.equal(mock.spoken.length, 1);
  assert.equal(mock.externalMarks[0]?.eventId, eventId);

  // Reconnect/hydration pre-marks an already seen event so it is never spoken again.
  const preSeenId = buildGroupRideAlertVoiceEventId('ride-1', 'alert-preseen');
  coordinator.markEventAnnounced(preSeenId, 'ride-1', nowMs);
  const replayed = await coordinator.announce({
    eventId: preSeenId,
    rideId: 'ride-1',
    kind: 'sos',
    subjectUserId: 'alex',
    riderName: 'Alex',
    status: 'active',
    createdAtMs: nowMs,
  });
  assert.equal(replayed.announced, false);
  assert.equal(replayed.reason, 'duplicate_event');
});

test('suppresses ongoing rider_stopped and rider_falling_behind until recovered and recurred', async () => {
  const nowMs = 1_700_000_000_000;
  const mock = createMockSpeaker();
  const coordinator = createGroupRideVoiceCoordinator(mock.speaker, { now: () => nowMs });
  coordinator.updateSettings(ALL_ON);
  coordinator.setActiveRideContext(ACTIVE_CONTEXT);

  const firstStop = await coordinator.announce({
    eventId: 'stop-event-1',
    rideId: 'ride-1',
    kind: 'rider_stopped',
    subjectUserId: 'alex',
    riderName: 'Alex',
    createdAtMs: nowMs,
  });
  const repeatedStop = await coordinator.announce({
    eventId: 'stop-event-2',
    rideId: 'ride-1',
    kind: 'rider_stopped',
    subjectUserId: 'alex',
    riderName: 'Alex',
    createdAtMs: nowMs + 1000,
  });
  assert.equal(firstStop.announced, true);
  assert.equal(repeatedStop.announced, false);
  assert.equal(repeatedStop.reason, 'ongoing_condition_active');

  // After rider recovers and moves again, a genuinely new stop can be announced.
  coordinator.clearRiderCondition('ride-1', 'alex', 'rider_stopped');
  const recurredStop = await coordinator.announce({
    eventId: 'stop-event-3',
    rideId: 'ride-1',
    kind: 'rider_stopped',
    subjectUserId: 'alex',
    riderName: 'Alex',
    createdAtMs: nowMs + 2000,
  });
  assert.equal(recurredStop.announced, true);
  assert.equal(mock.spoken.length, 2);

  // Same recovery gating for falling behind.
  const firstBehind = await coordinator.announce({
    eventId: 'behind-1',
    rideId: 'ride-1',
    kind: 'rider_falling_behind',
    subjectUserId: 'sam',
    riderName: 'Sam',
    distanceBehindKm: 1.5,
    createdAtMs: nowMs,
  });
  const secondBehind = await coordinator.announce({
    eventId: 'behind-2',
    rideId: 'ride-1',
    kind: 'rider_falling_behind',
    subjectUserId: 'sam',
    riderName: 'Sam',
    distanceBehindKm: 2.0,
    createdAtMs: nowMs + 1000,
  });
  assert.equal(firstBehind.announced, true);
  assert.equal(secondBehind.announced, false);
  assert.equal(secondBehind.reason, 'ongoing_condition_active');
});

test('SOS interrupts lower-priority speech immediately and drops lower-priority queued items', async () => {
  const nowMs = 1_700_000_000_000;
  const mock = createMockSpeaker({ manual: true });
  const coordinator = createGroupRideVoiceCoordinator(mock.speaker, { now: () => nowMs });
  coordinator.updateSettings(ALL_ON);
  coordinator.setActiveRideContext(ACTIVE_CONTEXT);

  assert.ok(getVoiceEventPriority('sos') > getVoiceEventPriority('help'));
  assert.ok(getVoiceEventPriority('help') > getVoiceEventPriority('fuel'));
  assert.equal(VOICE_PRIORITY.fuel, VOICE_PRIORITY.break);
  assert.ok(getVoiceEventPriority('fuel') > getVoiceEventPriority('rider_stopped'));

  // Start speaking a Fuel alert.
  const fuelPromise = coordinator.announce({
    eventId: 'fuel-1',
    rideId: 'ride-1',
    kind: 'fuel',
    subjectUserId: 'alex',
    riderName: 'Alex',
    status: 'active',
    createdAtMs: nowMs,
  });
  assert.equal(mock.spoken.length, 1);
  assert.equal(mock.spoken[0]?.text, 'Alex needs fuel.');

  // Queue a lower-priority Break alert while Fuel is active.
  const breakResult = await coordinator.announce({
    eventId: 'break-1',
    rideId: 'ride-1',
    kind: 'break',
    subjectUserId: 'sam',
    riderName: 'Sam',
    status: 'active',
    createdAtMs: nowMs + 100,
  });
  assert.equal(breakResult.queued, true);
  assert.equal(coordinator.getDebugSnapshot().queueLength, 1);

  // Now SOS arrives: must interrupt Fuel immediately and clear lower-priority Break.
  const sosPromise = coordinator.announce({
    eventId: 'sos-1',
    rideId: 'ride-1',
    kind: 'sos',
    subjectUserId: 'priya',
    riderName: 'Priya',
    status: 'active',
    createdAtMs: nowMs + 200,
  });

  // Allow microtask after speaker.stop() to fire SOS speak().
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(mock.getStopCalls(), 1);
  assert.equal(mock.spoken.length, 2);
  assert.equal(mock.spoken[1]?.text, 'S O S from Priya.');
  assert.equal(mock.spoken[1]?.interrupt, true);
  assert.equal(coordinator.getDebugSnapshot().queueLength, 0);

  mock.finishFirst();
  await Promise.all([fuelPromise, sosPromise]);
});

test('rejects stale events, wrong ride, departed participants, self events, and inactive alerts', async () => {
  const nowMs = 1_700_000_000_000;
  const mock = createMockSpeaker();
  const coordinator = createGroupRideVoiceCoordinator(mock.speaker, { now: () => nowMs });
  coordinator.updateSettings(ALL_ON);
  coordinator.setActiveRideContext(ACTIVE_CONTEXT);

  const stale = await coordinator.announce({
    eventId: 'stale-1',
    rideId: 'ride-1',
    kind: 'fuel',
    subjectUserId: 'alex',
    riderName: 'Alex',
    status: 'active',
    createdAtMs: nowMs - VOICE_STALE_TTL_MS.fuel - 1,
  });
  assert.equal(stale.reason, 'stale_event');

  const wrongRide = await coordinator.announce({
    eventId: 'wrong-1',
    rideId: 'ride-other',
    kind: 'sos',
    subjectUserId: 'alex',
    riderName: 'Alex',
    status: 'active',
    createdAtMs: nowMs,
  });
  assert.equal(wrongRide.reason, 'wrong_ride');

  const departed = await coordinator.announce({
    eventId: 'departed-1',
    rideId: 'ride-1',
    kind: 'help',
    subjectUserId: 'ghost-rider',
    riderName: 'Ghost',
    status: 'active',
    createdAtMs: nowMs,
  });
  assert.equal(departed.reason, 'participant_not_active');

  const ownAlert = await coordinator.announce({
    eventId: 'self-1',
    rideId: 'ride-1',
    kind: 'sos',
    subjectUserId: 'me',
    riderName: 'Me',
    status: 'active',
    createdAtMs: nowMs,
  });
  assert.equal(ownAlert.reason, 'self_event');

  const cancelledAlert = await coordinator.announce({
    eventId: 'cancelled-1',
    rideId: 'ride-1',
    kind: 'sos',
    subjectUserId: 'alex',
    riderName: 'Alex',
    status: 'cancelled',
    createdAtMs: nowMs,
  });
  assert.equal(cancelledAlert.reason, 'inactive_status');

  assert.equal(mock.spoken.length, 0);
});

test('cancels active speech and clears queue when ride terminates', async () => {
  const nowMs = 1_700_000_000_000;
  const mock = createMockSpeaker({ manual: true });
  const coordinator = createGroupRideVoiceCoordinator(mock.speaker, { now: () => nowMs });
  coordinator.updateSettings(ALL_ON);
  coordinator.setActiveRideContext(ACTIVE_CONTEXT);

  const speakPromise = coordinator.announce({
    eventId: 'help-end',
    rideId: 'ride-1',
    kind: 'help',
    subjectUserId: 'alex',
    riderName: 'Alex',
    status: 'active',
    createdAtMs: nowMs,
  });
  assert.equal(mock.spoken.length, 1);

  coordinator.setActiveRideContext({
    rideId: 'ride-1',
    status: 'ended',
    currentUserId: 'me',
    activeParticipantIds: new Set(),
  });

  await speakPromise;
  assert.equal(mock.getStopCalls(), 1);
  assert.deepEqual(mock.clearedRides, ['ride-1']);

  const afterEnd = await coordinator.announce({
    eventId: 'sos-after-end',
    rideId: 'ride-1',
    kind: 'sos',
    subjectUserId: 'alex',
    riderName: 'Alex',
    status: 'active',
    createdAtMs: nowMs,
  });
  assert.equal(afterEnd.announced, false);
  assert.equal(afterEnd.reason, 'no_active_ride');
});

test('isolates TTS initialization and playback failures without throwing', async () => {
  const nowMs = 1_700_000_000_000;
  const mock = createMockSpeaker({ failWith: new Error('missing_language_data') });
  const coordinator = createGroupRideVoiceCoordinator(mock.speaker, { now: () => nowMs });
  coordinator.updateSettings(ALL_ON);
  coordinator.setActiveRideContext(ACTIVE_CONTEXT);

  const result = await coordinator.announce({
    eventId: 'sos-tts-fail',
    rideId: 'ride-1',
    kind: 'sos',
    subjectUserId: 'alex',
    riderName: 'Alex',
    status: 'active',
    createdAtMs: nowMs,
  });

  assert.equal(result.announced, false);
  assert.equal(result.reason, 'tts_error');
  assert.match(result.error ?? '', /missing_language_data/);
});
