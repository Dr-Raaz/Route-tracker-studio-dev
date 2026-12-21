import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_GROUP_RIDE_VOICE_SETTINGS,
  VOICE_MAX_FUTURE_SKEW_MS,
  VOICE_MAX_PLAYBACK_ATTEMPTS,
  VOICE_PRIORITY,
  VOICE_RETRY_COOLDOWN_MS,
  VOICE_STALE_TTL_MS,
  buildGroupRideAlertVoiceEventId,
  buildRideStartedVoiceEventId,
  createGroupRideVoiceCoordinator,
  formatGroupRideAnnouncementText,
  getVoiceEventPriority,
  isValidVoiceEventTimestamp,
  isVoiceEventAllowedBySettings,
  sanitizeSpokenRiderName,
  type GroupRideVoiceSpeakRequest,
  type GroupRideVoiceSpeakerOutcome,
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
  outcomeHandler?: (request: GroupRideVoiceSpeakRequest) => void | GroupRideVoiceSpeakerOutcome | Promise<void | GroupRideVoiceSpeakerOutcome>;
  trackSeparatedRideLifecycle?: boolean;
  targetedCancelReturnsTrue?: boolean;
}) {
  const spoken: GroupRideVoiceSpeakRequest[] = [];
  const pending = new Map<string, Deferred<void | GroupRideVoiceSpeakerOutcome>>();
  const clearedRides: string[] = [];
  const cancelledRideSpeeches: string[] = [];
  const endedRides: string[] = [];
  const cancelledEvents: string[] = [];
  const externalMarks: Array<{ eventId: string; rideId: string; createdAtMs: number }> = [];
  let stopCalls = 0;
  let signOutCalls = 0;

  const speaker: GroupRideVoiceSpeakerPort = {
    async speak(request) {
      spoken.push(request);
      if (opts?.outcomeHandler) {
        return opts.outcomeHandler(request);
      }
      if (opts?.failWith) {
        throw opts.failWith;
      }
      if (opts?.manual) {
        const d = createDeferred<void | GroupRideVoiceSpeakerOutcome>();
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
    ...(opts?.trackSeparatedRideLifecycle
      ? {
          onCancelRideSpeech(rideId: string) {
            cancelledRideSpeeches.push(rideId);
            return opts.targetedCancelReturnsTrue === true;
          },
          onMarkRideEnded(rideId: string) {
            endedRides.push(rideId);
            return opts.targetedCancelReturnsTrue === true;
          },
          onCancelEvent(eventId: string) {
            cancelledEvents.push(eventId);
            return opts.targetedCancelReturnsTrue === true;
          },
          onSignOut() {
            signOutCalls += 1;
          },
        }
      : {
          onClearRide(rideId: string) {
            clearedRides.push(rideId);
          },
        }),
  };

  return {
    speaker,
    spoken,
    pending,
    clearedRides,
    cancelledRideSpeeches,
    endedRides,
    cancelledEvents,
    externalMarks,
    getStopCalls: () => stopCalls,
    getSignOutCalls: () => signOutCalls,
    finishFirst(outcome?: GroupRideVoiceSpeakerOutcome) {
      const entry = pending.entries().next().value as [string, Deferred<void | GroupRideVoiceSpeakerOutcome>] | undefined;
      if (entry) {
        pending.delete(entry[0]);
        entry[1].resolve(outcome);
      }
    },
    finishByUtteranceId(utteranceId: string, outcome?: GroupRideVoiceSpeakerOutcome) {
      const entry = pending.get(utteranceId);
      if (entry) {
        pending.delete(utteranceId);
        entry.resolve(outcome);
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
  // announce() delegates authoritative dedup to native speak() instead of pre-marking
  // external dedup before playback succeeds (which would cause self-suppression on native).
  assert.equal(mock.externalMarks.length, 0);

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

  // Atomic preemption: single speak({ interrupt: true }) call with NO separate stop() beforehand.
  assert.equal(mock.getStopCalls(), 0);
  assert.equal(mock.spoken.length, 2);
  assert.equal(mock.spoken[1]?.text, 'S O S from Priya.');
  assert.equal(mock.spoken[1]?.interrupt, true);
  assert.equal(coordinator.getDebugSnapshot().queueLength, 0);

  mock.finishFirst();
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

test('Phase 7: treats native authoritative dedup/suppression outcomes as non-error without double-speaking', async () => {
  const nowMs = 1_700_000_000_000;
  // Simulate FCM having already spoken/claimed alerts on the native side.
  const mock = createMockSpeaker({
    outcomeHandler: (req) => {
      if (req.eventId === 'alert:ride-1:fcm-done') {
        return { spoken: false, reason: 'duplicate_event' };
      }
      if (req.eventId === 'alert:ride-1:fcm-active') {
        return { spoken: false, reason: 'in_progress' };
      }
      if (req.eventId === 'alert:ride-1:recording') {
        return { spoken: false, reason: 'chat_recording_active' };
      }
      if (req.eventId === 'alert:ride-1:focus') {
        return { spoken: false, reason: 'audio_focus_lost' };
      }
      return { spoken: true };
    },
  });
  const coordinator = createGroupRideVoiceCoordinator(mock.speaker, { now: () => nowMs });
  coordinator.updateSettings(ALL_ON);
  coordinator.setActiveRideContext(ACTIVE_CONTEXT);

  const dup = await coordinator.announce({
    eventId: 'alert:ride-1:fcm-done',
    rideId: 'ride-1',
    kind: 'sos',
    subjectUserId: 'alex',
    riderName: 'Alex',
    status: 'active',
    createdAtMs: nowMs,
  });
  assert.equal(dup.announced, false);
  assert.equal(dup.reason, 'duplicate_event');
  assert.equal(dup.error, undefined);

  const inProgress = await coordinator.announce({
    eventId: 'alert:ride-1:fcm-active',
    rideId: 'ride-1',
    kind: 'help',
    subjectUserId: 'sam',
    riderName: 'Sam',
    status: 'active',
    createdAtMs: nowMs,
  });
  assert.equal(inProgress.announced, false);
  assert.equal(inProgress.reason, 'in_progress');
  assert.equal(inProgress.error, undefined);

  const recording = await coordinator.announce({
    eventId: 'alert:ride-1:recording',
    rideId: 'ride-1',
    kind: 'fuel',
    subjectUserId: 'priya',
    riderName: 'Priya',
    status: 'active',
    createdAtMs: nowMs,
  });
  assert.equal(recording.announced, false);
  assert.equal(recording.reason, 'chat_recording_active');
  assert.equal(recording.error, undefined);

  const focusLost = await coordinator.announce({
    eventId: 'alert:ride-1:focus',
    rideId: 'ride-1',
    kind: 'break',
    subjectUserId: 'alex',
    riderName: 'Alex',
    status: 'active',
    createdAtMs: nowMs,
  });
  assert.equal(focusLost.announced, false);
  assert.equal(focusLost.reason, 'audio_focus_lost');
  assert.equal(focusLost.error, undefined);
});

test('Phase 7: deselecting or switching active rides cancels in-memory speech without marking ride ended', async () => {
  const nowMs = 1_700_000_000_000;
  const mock = createMockSpeaker({ trackSeparatedRideLifecycle: true });
  const coordinator = createGroupRideVoiceCoordinator(mock.speaker, { now: () => nowMs });
  coordinator.updateSettings(ALL_ON);
  coordinator.setActiveRideContext(ACTIVE_CONTEXT);

  // Switch active Ride 1 -> Ride 2: must call onCancelRideSpeech, NOT onMarkRideEnded.
  coordinator.setActiveRideContext({
    rideId: 'ride-2',
    status: 'active',
    currentUserId: 'me',
    activeParticipantIds: new Set(['me', 'alex']),
  });
  assert.deepEqual(mock.cancelledRideSpeeches, ['ride-1']);
  assert.deepEqual(mock.endedRides, []);

  // Deselect Ride 2 (null): must call onCancelRideSpeech, NOT onMarkRideEnded.
  coordinator.setActiveRideContext({
    rideId: null,
    status: null,
    currentUserId: 'me',
    activeParticipantIds: new Set(),
  });
  assert.deepEqual(mock.cancelledRideSpeeches, ['ride-1', 'ride-2']);
  assert.deepEqual(mock.endedRides, []);

  // Returning to still-active Ride 1 must still announce alerts normally.
  coordinator.setActiveRideContext(ACTIVE_CONTEXT);
  const backOnRide1 = await coordinator.announce({
    eventId: 'alert:ride-1:back',
    rideId: 'ride-1',
    kind: 'sos',
    subjectUserId: 'alex',
    riderName: 'Alex',
    status: 'active',
    createdAtMs: nowMs,
  });
  assert.equal(backOnRide1.announced, true);
  assert.equal(mock.spoken.length, 1);

  // Genuine terminal status marks the ride ended persistently.
  coordinator.setActiveRideContext({
    rideId: 'ride-1',
    status: 'ended',
    currentUserId: 'me',
    activeParticipantIds: new Set(),
  });
  assert.deepEqual(mock.endedRides, ['ride-1']);

  await coordinator.markRideEnded('ride-2');
  assert.deepEqual(mock.endedRides, ['ride-1', 'ride-2']);
});

test('Phase 7: allows bounded retry after transient TTS failure within TTL, suppresses after completion or exhaustion', async () => {
  let nowMs = 1_700_000_000_000;
  let attempts = 0;
  const mock = createMockSpeaker({
    outcomeHandler: () => {
      attempts += 1;
      if (attempts === 1) {
        return { spoken: false, reason: 'tts_error_transient' };
      }
      return { spoken: true };
    },
  });
  const coordinator = createGroupRideVoiceCoordinator(mock.speaker, { now: () => nowMs });
  coordinator.updateSettings(ALL_ON);
  coordinator.setActiveRideContext(ACTIVE_CONTEXT);

  const event = {
    eventId: 'alert:ride-1:retry-1',
    rideId: 'ride-1',
    kind: 'help' as const,
    subjectUserId: 'alex',
    riderName: 'Alex',
    status: 'active',
    createdAtMs: nowMs,
  };

  // First attempt fails transiently.
  const first = await coordinator.announce(event);
  assert.equal(first.announced, false);
  assert.equal(first.reason, 'tts_error');

  // Immediate retry during cooldown is throttled (no retry storm).
  const throttled = await coordinator.announce(event);
  assert.equal(throttled.announced, false);
  assert.equal(throttled.reason, 'in_progress');
  assert.equal(attempts, 1);

  // Retry after cooldown succeeds.
  nowMs += VOICE_RETRY_COOLDOWN_MS + 100;
  const second = await coordinator.announce(event);
  assert.equal(second.announced, true);
  assert.equal(attempts, 2);

  // Once completed, it stays suppressed permanently within dedup TTL.
  nowMs += 10_000;
  const afterComplete = await coordinator.announce(event);
  assert.equal(afterComplete.announced, false);
  assert.equal(afterComplete.reason, 'duplicate_event');
  assert.equal(attempts, 2);

  // Exhausted failure stops retrying after VOICE_MAX_PLAYBACK_ATTEMPTS.
  let alwaysFailCalls = 0;
  const failMock = createMockSpeaker({
    outcomeHandler: () => {
      alwaysFailCalls += 1;
      return { spoken: false, reason: 'tts_speak_failed' };
    },
  });
  const failCoord = createGroupRideVoiceCoordinator(failMock.speaker, { now: () => nowMs });
  failCoord.updateSettings(ALL_ON);
  failCoord.setActiveRideContext(ACTIVE_CONTEXT);
  const badEvent = { ...event, eventId: 'alert:ride-1:always-fail', createdAtMs: nowMs };

  for (let i = 0; i < VOICE_MAX_PLAYBACK_ATTEMPTS; i += 1) {
    const res = await failCoord.announce(badEvent);
    assert.equal(res.reason, 'tts_error');
    nowMs += VOICE_RETRY_COOLDOWN_MS + 100;
  }
  const exhausted = await failCoord.announce(badEvent);
  assert.equal(exhausted.announced, false);
  assert.equal(exhausted.reason, 'retry_exhausted');
  assert.equal(alwaysFailCalls, VOICE_MAX_PLAYBACK_ATTEMPTS);
});

test('Phase 7: validates future clock skew, NaN, Infinity, zero, and negative timestamps', async () => {
  const nowMs = 1_700_000_000_000;
  const ttl = VOICE_STALE_TTL_MS.sos;

  assert.equal(isValidVoiceEventTimestamp(nowMs, nowMs, ttl), true);
  assert.equal(isValidVoiceEventTimestamp(nowMs + VOICE_MAX_FUTURE_SKEW_MS, nowMs, ttl), true);
  assert.equal(isValidVoiceEventTimestamp(nowMs + VOICE_MAX_FUTURE_SKEW_MS + 1, nowMs, ttl), false);
  assert.equal(isValidVoiceEventTimestamp(nowMs - ttl - 1, nowMs, ttl), false);
  assert.equal(isValidVoiceEventTimestamp(0, nowMs, ttl), false);
  assert.equal(isValidVoiceEventTimestamp(-1000, nowMs, ttl), false);
  assert.equal(isValidVoiceEventTimestamp(Number.NaN, nowMs, ttl), false);
  assert.equal(isValidVoiceEventTimestamp(Number.POSITIVE_INFINITY, nowMs, ttl), false);

  const mock = createMockSpeaker();
  const coordinator = createGroupRideVoiceCoordinator(mock.speaker, { now: () => nowMs });
  coordinator.updateSettings(ALL_ON);
  coordinator.setActiveRideContext(ACTIVE_CONTEXT);

  const future = await coordinator.announce({
    eventId: 'alert:ride-1:future',
    rideId: 'ride-1',
    kind: 'sos',
    subjectUserId: 'alex',
    riderName: 'Alex',
    status: 'active',
    createdAtMs: nowMs + VOICE_MAX_FUTURE_SKEW_MS + 5_000,
  });
  assert.equal(future.announced, false);
  assert.equal(future.reason, 'stale_event');
  assert.equal(mock.spoken.length, 0);
});

test('Phase 7: cancelEvent removes resolved/cancelled alert from queue without disturbing unrelated alerts', async () => {
  const nowMs = 1_700_000_000_000;
  const mock = createMockSpeaker({ manual: true, trackSeparatedRideLifecycle: true });
  const coordinator = createGroupRideVoiceCoordinator(mock.speaker, { now: () => nowMs });
  coordinator.updateSettings(ALL_ON);
  coordinator.setActiveRideContext(ACTIVE_CONTEXT);

  // Start speaking an SOS alert.
  const sos1 = coordinator.announce({
    eventId: 'alert:ride-1:sos-1',
    rideId: 'ride-1',
    kind: 'sos',
    subjectUserId: 'alex',
    riderName: 'Alex',
    status: 'active',
    createdAtMs: nowMs,
  });

  // Queue two alerts behind it.
  await coordinator.announce({
    eventId: 'alert:ride-1:help-resolved',
    rideId: 'ride-1',
    kind: 'help',
    subjectUserId: 'sam',
    riderName: 'Sam',
    status: 'active',
    createdAtMs: nowMs + 100,
  });
  await coordinator.announce({
    eventId: 'alert:ride-1:fuel-keep',
    rideId: 'ride-1',
    kind: 'fuel',
    subjectUserId: 'priya',
    riderName: 'Priya',
    status: 'active',
    createdAtMs: nowMs + 200,
  });
  assert.equal(coordinator.getDebugSnapshot().queueLength, 2);

  // Resolve the queued Help alert: only Help is removed, active SOS and queued Fuel stay intact.
  await coordinator.cancelEvent('alert:ride-1:help-resolved');
  assert.deepEqual(mock.cancelledEvents, ['alert:ride-1:help-resolved']);
  assert.equal(coordinator.getDebugSnapshot().queueLength, 1);

  // Finish SOS -> Fuel speaks next (Help is skipped).
  mock.finishFirst();
  await sos1;
  await Promise.resolve();
  assert.equal(mock.spoken.length, 2);
  assert.equal(mock.spoken[1]?.text, 'Priya needs fuel.');

  mock.finishFirst();
  // Late duplicate of cancelled alert stays suppressed.
  const lateDup = await coordinator.announce({
    eventId: 'alert:ride-1:help-resolved',
    rideId: 'ride-1',
    kind: 'help',
    subjectUserId: 'sam',
    riderName: 'Sam',
    status: 'active',
    createdAtMs: nowMs + 300,
  });
  assert.equal(lateDup.announced, false);
  assert.equal(lateDup.reason, 'cancelled');
});

test('Phase 7: SOS preemption preserves equal-priority queued SOS alerts', async () => {
  const nowMs = 1_700_000_000_000;
  const mock = createMockSpeaker({ manual: true });
  const coordinator = createGroupRideVoiceCoordinator(mock.speaker, { now: () => nowMs });
  coordinator.updateSettings(ALL_ON);
  coordinator.setActiveRideContext(ACTIVE_CONTEXT);

  const fuel = coordinator.announce({
    eventId: 'alert:ride-1:fuel-bg',
    rideId: 'ride-1',
    kind: 'fuel',
    subjectUserId: 'alex',
    riderName: 'Alex',
    status: 'active',
    createdAtMs: nowMs,
  });
  const sos1 = coordinator.announce({
    eventId: 'alert:ride-1:sos-a',
    rideId: 'ride-1',
    kind: 'sos',
    subjectUserId: 'sam',
    riderName: 'Sam',
    status: 'active',
    createdAtMs: nowMs + 100,
  });
  // Second SOS arrives while first SOS is active (equal priority -> queues, never drops).
  const sos2 = await coordinator.announce({
    eventId: 'alert:ride-1:sos-b',
    rideId: 'ride-1',
    kind: 'sos',
    subjectUserId: 'priya',
    riderName: 'Priya',
    status: 'active',
    createdAtMs: nowMs + 200,
  });

  assert.equal(sos2.queued, true);
  assert.equal(mock.getStopCalls(), 0);
  assert.equal(coordinator.getDebugSnapshot().queueLength, 1);

  mock.finishFirst();
  mock.finishFirst();
  await Promise.all([fuel, sos1]);
  await Promise.resolve();
  mock.finishFirst();
});

test('Phase 7: resetForSignOut clears queues, dedup state, disables voice, and notifies native', async () => {
  const nowMs = 1_700_000_000_000;
  const mock = createMockSpeaker({ manual: true, trackSeparatedRideLifecycle: true });
  const coordinator = createGroupRideVoiceCoordinator(mock.speaker, { now: () => nowMs });
  coordinator.updateSettings(ALL_ON);
  coordinator.setActiveRideContext(ACTIVE_CONTEXT);

  const activePromise = coordinator.announce({
    eventId: 'alert:ride-1:before-signout',
    rideId: 'ride-1',
    kind: 'help',
    subjectUserId: 'alex',
    riderName: 'Alex',
    status: 'active',
    createdAtMs: nowMs,
  });

  await coordinator.resetForSignOut();
  assert.equal(mock.getSignOutCalls(), 1);
  assert.equal(coordinator.getDebugSnapshot().queueLength, 0);
  assert.equal(coordinator.getDebugSnapshot().dedupSize, 0);
  assert.equal(coordinator.getDebugSnapshot().activeRideId, null);

  const blockedAfterSignOut = await coordinator.announce({
    eventId: 'alert:ride-1:after-signout',
    rideId: 'ride-1',
    kind: 'sos',
    subjectUserId: 'alex',
    riderName: 'Alex',
    status: 'active',
    createdAtMs: nowMs,
  });
  assert.equal(blockedAfterSignOut.announced, false);
  assert.equal(blockedAfterSignOut.reason, 'master_disabled');

  mock.finishFirst();
  await activePromise;
});

test('Phase 7: strips 2-decimal coordinate pairs while preserving ordinary rider names', () => {
  assert.equal(sanitizeSpokenRiderName('Alex 37.77, -122.42'), 'Alex');
  assert.equal(sanitizeSpokenRiderName('-33.86; 151.20'), 'A rider');
  assert.equal(sanitizeSpokenRiderName('Sam 51.50 / -0.12'), 'Sam');
  assert.equal(sanitizeSpokenRiderName('Rider 2'), 'Rider 2');
  assert.equal(sanitizeSpokenRiderName('Sam 24.5'), 'Sam 24.5');
  assert.equal(sanitizeSpokenRiderName('Version 99.50, 200.50'), 'Version 99.50, 200.50');
});

test('Phase 7.1 Fix 1: switching or deselecting rides skips global stop() when targeted native cancellation handles it', async () => {
  const nowMs = 1_700_000_000_000;
  const mock = createMockSpeaker({
    manual: true,
    trackSeparatedRideLifecycle: true,
    targetedCancelReturnsTrue: true,
  });
  const coordinator = createGroupRideVoiceCoordinator(mock.speaker, { now: () => nowMs });
  coordinator.updateSettings(ALL_ON);
  coordinator.setActiveRideContext(ACTIVE_CONTEXT);

  // Start Ride A speech.
  const rideASpeech = coordinator.announce({
    eventId: 'alert:ride-1:active-a',
    rideId: 'ride-1',
    kind: 'fuel',
    subjectUserId: 'alex',
    riderName: 'Alex',
    status: 'active',
    createdAtMs: nowMs,
  });
  assert.equal(mock.spoken.length, 1);

  // Switch from Ride A -> Ride B: targeted cancel only, ZERO global stop() calls.
  coordinator.setActiveRideContext({
    rideId: 'ride-2',
    status: 'active',
    currentUserId: 'me',
    activeParticipantIds: new Set(['me', 'priya']),
  });
  assert.deepEqual(mock.cancelledRideSpeeches, ['ride-1']);
  assert.deepEqual(mock.endedRides, []);
  assert.equal(mock.getStopCalls(), 0);

  // Ride B can immediately announce without interference.
  const rideBSpeech = coordinator.announce({
    eventId: 'alert:ride-2:active-b',
    rideId: 'ride-2',
    kind: 'help',
    subjectUserId: 'priya',
    riderName: 'Priya',
    status: 'active',
    createdAtMs: nowMs + 100,
  });
  assert.equal(mock.spoken.length, 2);
  assert.equal(mock.spoken[1]?.text, 'Priya needs help.');

  // Deselecting Ride B while speaking still uses targeted cancel only (no global stop).
  coordinator.setActiveRideContext({
    rideId: null,
    status: null,
    currentUserId: 'me',
    activeParticipantIds: new Set(),
  });
  assert.deepEqual(mock.cancelledRideSpeeches, ['ride-1', 'ride-2']);
  assert.deepEqual(mock.endedRides, []);
  assert.equal(mock.getStopCalls(), 0);

  mock.finishFirst();
  mock.finishFirst();
  await Promise.all([rideASpeech, rideBSpeech]);

  // Targeted cancelEvent on an active utterance also skips global stop() on native.
  coordinator.setActiveRideContext(ACTIVE_CONTEXT);
  const activeAlert = coordinator.announce({
    eventId: 'alert:ride-1:resolve-active',
    rideId: 'ride-1',
    kind: 'sos',
    subjectUserId: 'alex',
    riderName: 'Alex',
    status: 'active',
    createdAtMs: nowMs + 200,
  });
  await coordinator.cancelEvent('alert:ride-1:resolve-active');
  assert.deepEqual(mock.cancelledEvents, ['alert:ride-1:resolve-active']);
  assert.equal(mock.getStopCalls(), 0);
  mock.finishFirst();
  await activeAlert;

  // Browser fallback (targeted cancel returns false) still invokes stop() for active speech.
  const webMock = createMockSpeaker({
    manual: true,
    trackSeparatedRideLifecycle: true,
    targetedCancelReturnsTrue: false,
  });
  const webCoordinator = createGroupRideVoiceCoordinator(webMock.speaker, { now: () => nowMs });
  webCoordinator.updateSettings(ALL_ON);
  webCoordinator.setActiveRideContext(ACTIVE_CONTEXT);
  const webRideA = webCoordinator.announce({
    eventId: 'alert:ride-1:web-a',
    rideId: 'ride-1',
    kind: 'fuel',
    subjectUserId: 'alex',
    riderName: 'Alex',
    status: 'active',
    createdAtMs: nowMs,
  });
  webCoordinator.setActiveRideContext({
    rideId: 'ride-2',
    status: 'active',
    currentUserId: 'me',
    activeParticipantIds: new Set(['me', 'priya']),
  });
  assert.equal(webMock.getStopCalls(), 1);
  await webRideA;

  // Master voice OFF still performs genuine global stop() and clears queue.
  const offMock = createMockSpeaker({
    manual: true,
    trackSeparatedRideLifecycle: true,
    targetedCancelReturnsTrue: true,
  });
  const offCoordinator = createGroupRideVoiceCoordinator(offMock.speaker, { now: () => nowMs });
  offCoordinator.updateSettings(ALL_ON);
  offCoordinator.setActiveRideContext(ACTIVE_CONTEXT);
  const activeBeforeOff = offCoordinator.announce({
    eventId: 'alert:ride-1:before-off',
    rideId: 'ride-1',
    kind: 'sos',
    subjectUserId: 'alex',
    riderName: 'Alex',
    status: 'active',
    createdAtMs: nowMs,
  });
  await offCoordinator.announce({
    eventId: 'alert:ride-1:queued-before-off',
    rideId: 'ride-1',
    kind: 'help',
    subjectUserId: 'sam',
    riderName: 'Sam',
    status: 'active',
    createdAtMs: nowMs + 50,
  });
  offCoordinator.updateSettings({ enabled: false, alertsEnabled: true, statusEnabled: true });
  assert.equal(offMock.getStopCalls(), 1);
  assert.equal(offCoordinator.getDebugSnapshot().queueLength, 0);
  await activeBeforeOff;
});

test('Phase 7.1 Fix 2: removing another rider drops their queued alerts while keeping ride active; removing current user invalidates only that ride', async () => {
  const nowMs = 1_700_000_000_000;
  const mock = createMockSpeaker({
    manual: true,
    trackSeparatedRideLifecycle: true,
    targetedCancelReturnsTrue: true,
  });
  const coordinator = createGroupRideVoiceCoordinator(mock.speaker, { now: () => nowMs });
  coordinator.updateSettings(ALL_ON);
  coordinator.setActiveRideContext(ACTIVE_CONTEXT);

  // Start speaking Priya's alert, queue Alex's and Sam's alerts behind it.
  const priyaActive = coordinator.announce({
    eventId: 'alert:ride-1:priya-active',
    rideId: 'ride-1',
    kind: 'sos',
    subjectUserId: 'priya',
    riderName: 'Priya',
    status: 'active',
    createdAtMs: nowMs,
  });
  await coordinator.announce({
    eventId: 'alert:ride-1:alex-queued',
    rideId: 'ride-1',
    kind: 'help',
    subjectUserId: 'alex',
    riderName: 'Alex',
    status: 'active',
    createdAtMs: nowMs + 100,
  });
  await coordinator.announce({
    eventId: 'alert:ride-1:sam-queued',
    rideId: 'ride-1',
    kind: 'fuel',
    subjectUserId: 'sam',
    riderName: 'Sam',
    status: 'active',
    createdAtMs: nowMs + 200,
  });
  assert.equal(coordinator.getDebugSnapshot().queueLength, 2);

  // Alex leaves / is removed; remaining participants stay active.
  coordinator.setActiveRideContext({
    rideId: 'ride-1',
    status: 'active',
    currentUserId: 'me',
    activeParticipantIds: new Set(['me', 'priya', 'sam']),
  });
  assert.deepEqual(mock.endedRides, []);
  assert.equal(coordinator.getDebugSnapshot().queueLength, 1);

  // Stale alert from removed rider Alex is rejected.
  const staleFromAlex = await coordinator.announce({
    eventId: 'alert:ride-1:alex-late',
    rideId: 'ride-1',
    kind: 'sos',
    subjectUserId: 'alex',
    riderName: 'Alex',
    status: 'active',
    createdAtMs: nowMs + 250,
  });
  assert.equal(staleFromAlex.announced, false);
  assert.equal(staleFromAlex.reason, 'participant_not_active');

  // Finishing Priya's alert plays Sam's alert next (Alex skipped).
  mock.finishFirst();
  await priyaActive;
  await Promise.resolve();
  assert.equal(mock.spoken.length, 2);
  assert.equal(mock.spoken[1]?.text, 'Sam needs fuel.');
  mock.finishFirst();

  // Now current user ('me') is removed from ride-1 while ride-1 stays active server-side.
  coordinator.setActiveRideContext({
    rideId: 'ride-1',
    status: 'active',
    currentUserId: 'me',
    activeParticipantIds: new Set(['priya', 'sam']),
  });
  assert.deepEqual(mock.endedRides, ['ride-1']);
  assert.equal(mock.getStopCalls(), 0);

  // Switching to unrelated ride-2 continues working normally.
  coordinator.setActiveRideContext({
    rideId: 'ride-2',
    status: 'active',
    currentUserId: 'me',
    activeParticipantIds: new Set(['me', 'sam']),
  });
  const ride2Alert = coordinator.announce({
    eventId: 'alert:ride-2:ok',
    rideId: 'ride-2',
    kind: 'break',
    subjectUserId: 'sam',
    riderName: 'Sam',
    status: 'active',
    createdAtMs: nowMs + 300,
  });
  mock.finishFirst();
  const ride2Result = await ride2Alert;
  assert.equal(ride2Result.announced, true);
});

test('participant removal cancels only the removed rider active announcement via targeted cancellation and drains active riders', async () => {
  const nowMs = 1_700_000_000_000;
  const mock = createMockSpeaker({
    manual: true,
    trackSeparatedRideLifecycle: true,
    targetedCancelReturnsTrue: true,
  });
  const coordinator = createGroupRideVoiceCoordinator(mock.speaker, { now: () => nowMs });
  coordinator.updateSettings(ALL_ON);
  coordinator.setActiveRideContext(ACTIVE_CONTEXT);

  // Rider A ('alex') is currently speaking.
  const riderAActiveId = 'alert:ride-1:alex-speaking';
  const riderAPromise = coordinator.announce({
    eventId: riderAActiveId,
    rideId: 'ride-1',
    kind: 'sos',
    subjectUserId: 'alex',
    riderName: 'Alex',
    status: 'active',
    createdAtMs: nowMs,
  });

  // Queue another alert from rider A ('alex') and alerts from active riders ('sam', 'priya').
  const riderAQueuedId = 'alert:ride-1:alex-queued-2';
  await coordinator.announce({
    eventId: riderAQueuedId,
    rideId: 'ride-1',
    kind: 'help',
    subjectUserId: 'alex',
    riderName: 'Alex',
    status: 'active',
    createdAtMs: nowMs + 50,
  });
  const samQueuedId = 'alert:ride-1:sam-queued';
  await coordinator.announce({
    eventId: samQueuedId,
    rideId: 'ride-1',
    kind: 'help',
    subjectUserId: 'sam',
    riderName: 'Sam',
    status: 'active',
    createdAtMs: nowMs + 100,
  });
  const priyaQueuedId = 'alert:ride-1:priya-queued';
  await coordinator.announce({
    eventId: priyaQueuedId,
    rideId: 'ride-1',
    kind: 'fuel',
    subjectUserId: 'priya',
    riderName: 'Priya',
    status: 'active',
    createdAtMs: nowMs + 150,
  });
  assert.equal(coordinator.getDebugSnapshot().queueLength, 3);

  // Remove rider A ('alex') while rider A is speaking.
  coordinator.setActiveRideContext({
    rideId: 'ride-1',
    status: 'active',
    currentUserId: 'me',
    activeParticipantIds: new Set(['me', 'sam', 'priya']),
  });

  // Targeted cancellation only: no global stop(), ride NOT ended, rider A's queued alert dropped.
  assert.deepEqual(mock.cancelledEvents, [riderAActiveId]);
  assert.equal(mock.getStopCalls(), 0);
  assert.deepEqual(mock.endedRides, []);
  assert.equal(coordinator.getDebugSnapshot().activeRideId, 'ride-1');
  assert.equal(coordinator.getDebugSnapshot().eventState?.[riderAActiveId], 'cancelled');
  assert.equal(coordinator.getDebugSnapshot().eventState?.[riderAQueuedId], 'cancelled');

  // Drain continues immediately with active riders ('sam' starts speaking, 'priya' stays queued).
  await Promise.resolve();
  assert.equal(mock.spoken.length, 2);
  assert.equal(mock.spoken[1]?.eventId, samQueuedId);
  assert.equal(mock.spoken[1]?.text, 'Sam needs help.');
  assert.equal(coordinator.getDebugSnapshot().queueLength, 1);

  // Even when the cancelled active speak() promise later settles, state stays cancelled.
  mock.finishByUtteranceId(mock.spoken[0]!.utteranceId);
  const riderAResult = await riderAPromise;
  assert.equal(riderAResult.announced, false);
  assert.equal(riderAResult.reason, 'cancelled');
  assert.equal(coordinator.getDebugSnapshot().eventState?.[riderAActiveId], 'cancelled');

  // Sam finishes -> Priya plays next normally.
  mock.finishByUtteranceId(mock.spoken[1]!.utteranceId);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(mock.spoken.length, 3);
  assert.equal(mock.spoken[2]?.eventId, priyaQueuedId);
  assert.equal(mock.spoken[2]?.text, 'Priya needs fuel.');
  mock.finishByUtteranceId(mock.spoken[2]!.utteranceId);

  // Browser fallback (onCancelEvent returns false) still falls back to stop() for active removed rider.
  const webMock = createMockSpeaker({
    manual: true,
    trackSeparatedRideLifecycle: true,
    targetedCancelReturnsTrue: false,
  });
  const webCoordinator = createGroupRideVoiceCoordinator(webMock.speaker, { now: () => nowMs });
  webCoordinator.updateSettings(ALL_ON);
  webCoordinator.setActiveRideContext(ACTIVE_CONTEXT);
  const webAlexPromise = webCoordinator.announce({
    eventId: 'alert:ride-1:web-alex-active',
    rideId: 'ride-1',
    kind: 'fuel',
    subjectUserId: 'alex',
    riderName: 'Alex',
    status: 'active',
    createdAtMs: nowMs,
  });
  webCoordinator.setActiveRideContext({
    rideId: 'ride-1',
    status: 'active',
    currentUserId: 'me',
    activeParticipantIds: new Set(['me', 'sam', 'priya']),
  });
  assert.deepEqual(webMock.cancelledEvents, ['alert:ride-1:web-alex-active']);
  assert.equal(webMock.getStopCalls(), 1);
  assert.deepEqual(webMock.endedRides, []);
  const webAlexResult = await webAlexPromise;
  assert.equal(webAlexResult.announced, false);
  assert.equal(webAlexResult.reason, 'cancelled');
});

test('removing rider A while rider B is speaking preserves rider B speech, keeps ride active, and does not affect another ride', async () => {
  const nowMs = 1_700_000_000_000;
  const mockRide1 = createMockSpeaker({
    manual: true,
    trackSeparatedRideLifecycle: true,
    targetedCancelReturnsTrue: true,
  });
  const coordRide1 = createGroupRideVoiceCoordinator(mockRide1.speaker, { now: () => nowMs });
  coordRide1.updateSettings(ALL_ON);
  coordRide1.setActiveRideContext(ACTIVE_CONTEXT);

  const mockRide2 = createMockSpeaker({
    manual: true,
    trackSeparatedRideLifecycle: true,
    targetedCancelReturnsTrue: true,
  });
  const coordRide2 = createGroupRideVoiceCoordinator(mockRide2.speaker, { now: () => nowMs });
  coordRide2.updateSettings(ALL_ON);
  coordRide2.setActiveRideContext({
    rideId: 'ride-2',
    status: 'active',
    currentUserId: 'me',
    activeParticipantIds: new Set(['me', 'alex', 'sam']),
  });

  // Rider B ('sam') is speaking in ride-1; Rider A ('alex') and Priya are queued.
  const riderBSpeaking = coordRide1.announce({
    eventId: 'alert:ride-1:sam-speaking',
    rideId: 'ride-1',
    kind: 'help',
    subjectUserId: 'sam',
    riderName: 'Sam',
    status: 'active',
    createdAtMs: nowMs,
  });
  await coordRide1.announce({
    eventId: 'alert:ride-1:alex-queued-remove',
    rideId: 'ride-1',
    kind: 'fuel',
    subjectUserId: 'alex',
    riderName: 'Alex',
    status: 'active',
    createdAtMs: nowMs + 50,
  });
  await coordRide1.announce({
    eventId: 'alert:ride-1:priya-queued-keep',
    rideId: 'ride-1',
    kind: 'break',
    subjectUserId: 'priya',
    riderName: 'Priya',
    status: 'active',
    createdAtMs: nowMs + 100,
  });

  // In unrelated ride-2, Rider A ('alex') is speaking and active.
  const ride2AlexSpeaking = coordRide2.announce({
    eventId: 'alert:ride-2:alex-speaking',
    rideId: 'ride-2',
    kind: 'sos',
    subjectUserId: 'alex',
    riderName: 'Alex',
    status: 'active',
    createdAtMs: nowMs,
  });

  // Remove Rider A ('alex') from ride-1 ONLY.
  coordRide1.setActiveRideContext({
    rideId: 'ride-1',
    status: 'active',
    currentUserId: 'me',
    activeParticipantIds: new Set(['me', 'sam', 'priya']),
  });

  // Rider B's speech in ride-1 continues uninterrupted; ride-1 is NOT ended.
  assert.deepEqual(mockRide1.cancelledEvents, []);
  assert.equal(mockRide1.getStopCalls(), 0);
  assert.deepEqual(mockRide1.endedRides, []);
  assert.equal(coordRide1.getDebugSnapshot().speakingPriority, VOICE_PRIORITY.help);
  assert.equal(coordRide1.getDebugSnapshot().queueLength, 1);
  assert.equal(
    coordRide1.getDebugSnapshot().eventState?.['alert:ride-1:alex-queued-remove'],
    'cancelled'
  );

  // Unrelated ride-2 is completely unaffected (Alex keeps speaking there).
  assert.deepEqual(mockRide2.cancelledEvents, []);
  assert.equal(mockRide2.getStopCalls(), 0);
  assert.deepEqual(mockRide2.endedRides, []);
  assert.equal(coordRide2.getDebugSnapshot().speakingPriority, VOICE_PRIORITY.sos);

  // Finishing Rider B plays Priya next (Alex was skipped).
  mockRide1.finishFirst();
  const riderBResult = await riderBSpeaking;
  assert.equal(riderBResult.announced, true);
  await Promise.resolve();
  assert.equal(mockRide1.spoken.length, 2);
  assert.equal(mockRide1.spoken[1]?.eventId, 'alert:ride-1:priya-queued-keep');
  mockRide1.finishFirst();

  // Ride-2 Alex announcement completes normally.
  mockRide2.finishFirst();
  const ride2AlexResult = await ride2AlexSpeaking;
  assert.equal(ride2AlexResult.announced, true);
});

