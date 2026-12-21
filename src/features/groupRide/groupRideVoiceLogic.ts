/**
 * Pure, framework-independent Group Ride Voice Announcement engine.
 *
 * Handles:
 * - Exact phrasing and coordinate/PII sanitization for all 7 announcement types.
 * - Priority ordering (SOS > Help > Fuel/Break > Rider-status / Ride started).
 * - Interruption of lower-priority active speech when higher-priority events arrive.
 * - Stable event-ID deduplication (shared across Realtime, FCM, and reconnects).
 * - Ongoing rider-status condition gating (no repeated nagging until recovered & recurred).
 * - Stale TTL rejection, active-ride scoping, departed-participant rejection, and safe TTS error isolation.
 *
 * IMPORTANT: This module intentionally does NOT invent distance thresholds, stopped timers,
 * or GPS heuristics for `rider_falling_behind` or `rider_stopped`. Those events are only
 * announced when supplied with genuine, authorized event data from an approved detector.
 */

export type GroupRideVoiceEventKind =
  | 'ride_started'
  | 'rider_falling_behind'
  | 'rider_stopped'
  | 'fuel'
  | 'break'
  | 'help'
  | 'sos';

export type GroupRideVoiceCategory = 'alert' | 'status';

export interface GroupRideVoiceSettings {
  /** Master toggle (defaults to false for privacy). */
  enabled: boolean;
  /** Fuel, Break, Help, and SOS announcements. */
  alertsEnabled: boolean;
  /** Ride started, rider falling behind, and rider stopped announcements. */
  statusEnabled: boolean;
}

export const DEFAULT_GROUP_RIDE_VOICE_SETTINGS: GroupRideVoiceSettings = {
  enabled: false,
  alertsEnabled: true,
  statusEnabled: true,
};

export const VOICE_PRIORITY: Readonly<Record<GroupRideVoiceEventKind, number>> = {
  sos: 4,
  help: 3,
  fuel: 2,
  break: 2,
  ride_started: 1,
  rider_falling_behind: 1,
  rider_stopped: 1,
};

export const VOICE_STALE_TTL_MS: Readonly<Record<GroupRideVoiceEventKind, number>> = {
  sos: 300_000,
  help: 180_000,
  fuel: 90_000,
  break: 90_000,
  ride_started: 60_000,
  rider_falling_behind: 60_000,
  rider_stopped: 60_000,
};

export const VOICE_DEDUP_MAX_ENTRIES = 256;
export const VOICE_DEDUP_TTL_MS = 30 * 60 * 1000;
export const VOICE_MAX_FUTURE_SKEW_MS = 30_000;
export const VOICE_MAX_PLAYBACK_ATTEMPTS = 2;
export const VOICE_RETRY_COOLDOWN_MS = 1_000;

export type GroupRideVoiceEventLifecycleState =
  | 'queued'
  | 'speaking'
  | 'completed'
  | 'failed'
  | 'expired'
  | 'cancelled';

export interface GroupRideVoiceEvent {
  /** Stable unique ID shared across Realtime and FCM (e.g. `alert:<rideId>:<alertId>`). */
  eventId: string;
  rideId: string;
  kind: GroupRideVoiceEventKind;
  /** Event creation time (epoch ms). Used to drop stale queued/replayed/future events. */
  createdAtMs: number;
  /** Sender/subject user ID. Validated against active ride participants and current user. */
  subjectUserId?: string | null;
  /** Display name of the rider (sanitized before speaking; never speaks coordinates/PII). */
  riderName?: string | null;
  /** Number of riders in the ride (for `ride_started`). */
  riderCount?: number | null;
  /** Distance behind the group in kilometers (for `rider_falling_behind`). */
  distanceBehindKm?: number | null;
  /** Optional lifecycle status for alert events; anything other than `'active'` is suppressed. */
  status?: 'active' | 'acknowledged' | 'resolved' | 'cancelled' | string;
  /** Explicitly allow speaking an event triggered by the current user (e.g. ride_started). */
  allowSelf?: boolean;
}

export interface ActiveRideVoiceContext {
  rideId: string | null;
  status: 'lobby' | 'active' | 'ended' | 'cancelled' | null;
  currentUserId: string | null;
  activeParticipantIds: ReadonlySet<string>;
}

export type GroupRideVoiceRejectionReason =
  | 'master_disabled'
  | 'category_disabled'
  | 'no_active_ride'
  | 'wrong_ride'
  | 'ride_ended'
  | 'inactive_status'
  | 'cancelled'
  | 'self_event'
  | 'participant_not_active'
  | 'stale_event'
  | 'duplicate_event'
  | 'in_progress'
  | 'retry_exhausted'
  | 'ongoing_condition_active'
  | 'invalid_event_data'
  | 'chat_recording_active'
  | 'audio_focus_lost'
  | 'shut_down'
  | 'tts_error';

export interface GroupRideVoiceAnnouncementResult {
  announced: boolean;
  queued?: boolean;
  interruptedLowerPriority?: boolean;
  text?: string;
  priority?: number;
  reason?: GroupRideVoiceRejectionReason;
  error?: string;
}

export interface GroupRideVoiceSpeakRequest {
  utteranceId: string;
  rideId: string;
  eventId: string;
  kind: GroupRideVoiceEventKind;
  text: string;
  priority: number;
  interrupt: boolean;
  createdAtMs: number;
}

export interface GroupRideVoiceSpeakerOutcome {
  spoken: boolean;
  reason?: string;
}

/**
 * Port implemented by the native Android TTS plugin or Web speechSynthesis fallback.
 * Returning `{ spoken: false, reason }` allows non-error native suppression (e.g. dedup,
 * ride ended, active voice recording, audio focus denial) without triggering TTS error paths.
 */
export interface GroupRideVoiceSpeakerPort {
  speak(request: GroupRideVoiceSpeakRequest): Promise<void | GroupRideVoiceSpeakerOutcome>;
  stop(): Promise<void>;
  onExternalAnnounced?(eventId: string, rideId: string, createdAtMs: number): void;
  /**
   * In-memory cancellation when deselecting/switching rides; must NOT blacklist active rides.
   * Return `true` when targeted cancellation (e.g. native Android) already stopped active
   * speech for this ride so the coordinator does not invoke a global `stop()`.
   */
  onCancelRideSpeech?(rideId: string): boolean | void;
  /**
   * Persists a genuinely ended/cancelled/left/removed ride to block stale post-end events.
   * Return `true` when targeted handling already stopped active speech for this ride.
   */
  onMarkRideEnded?(rideId: string): boolean | void;
  /**
   * Removes a specific resolved/cancelled event from queue/active speech without touching others.
   * Return `true` when targeted handling already stopped matching active speech.
   */
  onCancelEvent?(eventId: string): boolean | void;
  /** Clears voice queue/state on sign-out and disables native background speech. */
  onSignOut?(): void;
  /** @deprecated Legacy alias kept for compatibility; treated as onCancelRideSpeech/onMarkRideEnded fallback. */
  onClearRide?(rideId: string): void;
}

export const NON_ERROR_SUPPRESSION_REASONS: ReadonlySet<string> = new Set([
  'duplicate_event',
  'in_progress',
  'ride_ended',
  'cancelled',
  'master_disabled',
  'category_disabled',
  'chat_recording_active',
  'audio_focus_lost',
  'audio_focus_delayed',
  'stale_event',
  'invalid_timestamp',
  'superseded_by_sos',
  'interrupted',
  'stopped',
  'shutdown',
]);

export function isNonErrorSuppressionReason(reason: string | undefined): boolean {
  return typeof reason === 'string' && NON_ERROR_SUPPRESSION_REASONS.has(reason);
}

export function getVoiceEventPriority(kind: GroupRideVoiceEventKind): number {
  return VOICE_PRIORITY[kind];
}

export function getVoiceEventCategory(kind: GroupRideVoiceEventKind): GroupRideVoiceCategory {
  if (kind === 'fuel' || kind === 'break' || kind === 'help' || kind === 'sos') {
    return 'alert';
  }
  return 'status';
}

export function isVoiceEventAllowedBySettings(
  kind: GroupRideVoiceEventKind,
  settings: GroupRideVoiceSettings
): boolean {
  if (!settings.enabled) return false;
  return getVoiceEventCategory(kind) === 'alert'
    ? settings.alertsEnabled
    : settings.statusEnabled;
}

export function buildGroupRideAlertVoiceEventId(rideId: string, alertId: string): string {
  return `alert:${rideId}:${alertId}`;
}

export function buildRideStartedVoiceEventId(rideId: string): string {
  return `ride_started:${rideId}`;
}

/**
 * Validates that an epoch millisecond timestamp is finite, positive, within the
 * event's stale TTL, and not unreasonably ahead of the local clock.
 */
export function isValidVoiceEventTimestamp(
  createdAtMs: number,
  nowMs: number,
  ttlMs: number,
  maxFutureSkewMs: number = VOICE_MAX_FUTURE_SKEW_MS
): boolean {
  if (typeof createdAtMs !== 'number' || !Number.isFinite(createdAtMs) || createdAtMs <= 0) {
    return false;
  }
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) {
    return false;
  }
  if (nowMs - createdAtMs > ttlMs) {
    return false;
  }
  if (createdAtMs - nowMs > maxFutureSkewMs) {
    return false;
  }
  return true;
}

const COORDINATE_PAIR_REGEX = /(-?\d{1,3}\.\d{2,})\s*[,;/]\s*(-?\d{1,3}\.\d{2,})/g;
const LONG_DECIMAL_REGEX = /-?\d{1,3}\.\d{4,}/g;
const EMAIL_REGEX = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const URL_REGEX = /\bhttps?:\/\/\S+/gi;
const CONTROL_CHARS_REGEX = /[\u0000-\u001F\u007F]/g;

function isLikelyCoordinatePair(firstRaw: string, secondRaw: string): boolean {
  const first = Number(firstRaw);
  const second = Number(secondRaw);
  if (!Number.isFinite(first) || !Number.isFinite(second)) return false;
  const latLon = Math.abs(first) <= 90 && Math.abs(second) <= 180;
  const lonLat = Math.abs(second) <= 90 && Math.abs(first) <= 180;
  return latLon || lonLat;
}

/**
 * Sanitizes a participant display name so coordinates, emails, URLs,
 * control characters, or overly long strings are never spoken aloud.
 */
export function sanitizeSpokenRiderName(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return 'A rider';
  const cleaned = raw
    .replace(CONTROL_CHARS_REGEX, ' ')
    .replace(URL_REGEX, '')
    .replace(EMAIL_REGEX, '')
    .replace(COORDINATE_PAIR_REGEX, (match, a: string, b: string) =>
      isLikelyCoordinatePair(a, b) ? '' : match
    )
    .replace(LONG_DECIMAL_REGEX, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) return 'A rider';
  const withoutLeadingAt = cleaned.startsWith('@') ? cleaned.slice(1).trim() : cleaned;
  if (!withoutLeadingAt) return 'A rider';
  return withoutLeadingAt.length > 40 ? withoutLeadingAt.slice(0, 40).trim() : withoutLeadingAt;
}

function formatDistanceKilometers(distanceKm: number): string | null {
  if (!Number.isFinite(distanceKm) || distanceKm <= 0) return null;
  const rounded = Math.round(distanceKm * 10) / 10;
  if (rounded <= 0) return null;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

/**
 * Formats the exact spoken announcement string for a Group Ride voice event.
 * Returns `null` if required event data is missing or invalid (never invents data).
 */
export function formatGroupRideAnnouncementText(event: GroupRideVoiceEvent): string | null {
  switch (event.kind) {
    case 'ride_started': {
      const count = event.riderCount;
      if (typeof count !== 'number' || !Number.isFinite(count) || count < 1) {
        return null;
      }
      const whole = Math.floor(count);
      return whole === 1
        ? 'Ride started with 1 rider.'
        : `Ride started with ${whole} riders.`;
    }
    case 'rider_falling_behind': {
      if (typeof event.distanceBehindKm !== 'number') return null;
      const formattedKm = formatDistanceKilometers(event.distanceBehindKm);
      if (!formattedKm) return null;
      const name = sanitizeSpokenRiderName(event.riderName);
      return `${name} is ${formattedKm} kilometers behind the group.`;
    }
    case 'rider_stopped': {
      const name = sanitizeSpokenRiderName(event.riderName);
      return `${name} has stopped.`;
    }
    case 'fuel': {
      const name = sanitizeSpokenRiderName(event.riderName);
      return `${name} needs fuel.`;
    }
    case 'break': {
      const name = sanitizeSpokenRiderName(event.riderName);
      return `${name} is taking a break.`;
    }
    case 'help': {
      const name = sanitizeSpokenRiderName(event.riderName);
      return `${name} needs help.`;
    }
    case 'sos': {
      const name = sanitizeSpokenRiderName(event.riderName);
      return `S O S from ${name}.`;
    }
  }
}

interface QueuedAnnouncement {
  event: GroupRideVoiceEvent;
  text: string;
  priority: number;
  expiresAtMs: number;
  utteranceId: string;
  conditionKey: string | null;
}

interface EventLifecycleRecord {
  state: GroupRideVoiceEventLifecycleState;
  recordedAtMs: number;
  attempts: number;
  lastAttemptAtMs: number;
}

export interface GroupRideVoiceCoordinatorOptions {
  now?: () => number;
  maxDedupEntries?: number;
  dedupTtlMs?: number;
  maxFutureSkewMs?: number;
  maxPlaybackAttempts?: number;
  retryCooldownMs?: number;
}

export interface GroupRideVoiceCoordinator {
  updateSettings(settings: GroupRideVoiceSettings): void;
  setActiveRideContext(context: ActiveRideVoiceContext): void;
  markEventAnnounced(eventId: string, rideId?: string, timestampMs?: number): void;
  hasEventBeenAnnounced(eventId: string): boolean;
  /** Clears an ongoing `rider_falling_behind` or `rider_stopped` condition once recovered. */
  clearRiderCondition(
    rideId: string,
    subjectUserId: string,
    kind: 'rider_falling_behind' | 'rider_stopped'
  ): void;
  /** Evaluates, deduplicates, prioritizes, and speaks an announcement safely. */
  announce(event: GroupRideVoiceEvent): Promise<GroupRideVoiceAnnouncementResult>;
  /** Removes a specific resolved/cancelled event from queued/active speech without touching others. */
  cancelEvent(eventId: string): Promise<void>;
  /** In-memory cancel when deselecting/switching rides; does NOT blacklist an active ride. */
  cancelForRide(rideId: string): Promise<void>;
  /** Marks a ride as genuinely ended/cancelled/left/removed and cancels its speech. */
  markRideEnded(rideId: string): Promise<void>;
  /** Stops active speech and clears all queued utterances. */
  stopAll(): Promise<void>;
  /** Clears user-scoped state on sign-out and disables native background voice announcements. */
  resetForSignOut(): Promise<void>;
  /** Permanently tears down the coordinator and rejects future announcements. */
  shutdown(): Promise<void>;
  /** Exposed strictly for diagnostics/testing. */
  getDebugSnapshot(): {
    activeRideId: string | null;
    speakingPriority: number | null;
    queueLength: number;
    dedupSize: number;
    activeConditionCount: number;
    eventState?: Record<string, GroupRideVoiceEventLifecycleState>;
  };
}

function mapSuppressionReasonToRejection(reason: string): GroupRideVoiceRejectionReason {
  switch (reason) {
    case 'duplicate_event':
      return 'duplicate_event';
    case 'in_progress':
      return 'in_progress';
    case 'ride_ended':
      return 'ride_ended';
    case 'cancelled':
      return 'cancelled';
    case 'master_disabled':
      return 'master_disabled';
    case 'category_disabled':
      return 'category_disabled';
    case 'chat_recording_active':
      return 'chat_recording_active';
    case 'audio_focus_lost':
    case 'audio_focus_delayed':
      return 'audio_focus_lost';
    case 'stale_event':
    case 'invalid_timestamp':
      return 'stale_event';
    default:
      return 'cancelled';
  }
}

export function createGroupRideVoiceCoordinator(
  speaker: GroupRideVoiceSpeakerPort,
  options: GroupRideVoiceCoordinatorOptions = {}
): GroupRideVoiceCoordinator {
  const now = options.now ?? (() => Date.now());
  const maxDedupEntries = options.maxDedupEntries ?? VOICE_DEDUP_MAX_ENTRIES;
  const dedupTtlMs = options.dedupTtlMs ?? VOICE_DEDUP_TTL_MS;
  const maxFutureSkewMs = options.maxFutureSkewMs ?? VOICE_MAX_FUTURE_SKEW_MS;
  const maxPlaybackAttempts = options.maxPlaybackAttempts ?? VOICE_MAX_PLAYBACK_ATTEMPTS;
  const retryCooldownMs = options.retryCooldownMs ?? VOICE_RETRY_COOLDOWN_MS;

  let settings: GroupRideVoiceSettings = { ...DEFAULT_GROUP_RIDE_VOICE_SETTINGS };
  let rideContext: ActiveRideVoiceContext = {
    rideId: null,
    status: null,
    currentUserId: null,
    activeParticipantIds: new Set<string>(),
  };

  let isShutDown = false;
  let utteranceSeq = 0;

  // Map<eventId, EventLifecycleRecord> ordered by insertion for bounded eviction.
  const eventStates = new Map<string, EventLifecycleRecord>();
  // Active ongoing rider status conditions keyed by `${rideId}:${userId}:${kind}`.
  const activeConditions = new Set<string>();

  // Priority queue sorted descending by priority, ascending by createdAtMs.
  let queue: QueuedAnnouncement[] = [];
  let activeUtterance: QueuedAnnouncement | null = null;
  let draining = false;
  let generation = 0;

  function pruneEventStates(nowMs: number): void {
    for (const [id, record] of eventStates) {
      if (nowMs - record.recordedAtMs > dedupTtlMs) {
        eventStates.delete(id);
      }
    }
    while (eventStates.size > maxDedupEntries) {
      const oldestKey = eventStates.keys().next().value;
      if (oldestKey === undefined) break;
      eventStates.delete(oldestKey);
    }
  }

  function setEventState(
    eventId: string,
    state: GroupRideVoiceEventLifecycleState,
    timestampMs: number,
    options?: { incrementAttempt?: boolean; keepAttempts?: boolean }
  ): EventLifecycleRecord | null {
    if (!eventId) return null;
    const prev = eventStates.get(eventId);
    const attempts = options?.incrementAttempt
      ? (prev?.attempts ?? 0) + 1
      : options?.keepAttempts
        ? prev?.attempts ?? 0
        : state === 'completed'
          ? Math.max(prev?.attempts ?? 0, 1)
          : prev?.attempts ?? 0;
    const record: EventLifecycleRecord = {
      state,
      recordedAtMs: timestampMs,
      attempts,
      lastAttemptAtMs: options?.incrementAttempt ? timestampMs : prev?.lastAttemptAtMs ?? timestampMs,
    };
    eventStates.delete(eventId);
    eventStates.set(eventId, record);
    pruneEventStates(timestampMs);
    return record;
  }

  function checkEventEligibility(
    eventId: string,
    nowMs: number
  ): { eligible: boolean; reason?: GroupRideVoiceRejectionReason } {
    pruneEventStates(nowMs);
    const record = eventStates.get(eventId);
    if (!record) return { eligible: true };
    switch (record.state) {
      case 'completed':
        return { eligible: false, reason: 'duplicate_event' };
      case 'queued':
      case 'speaking':
        return { eligible: false, reason: 'in_progress' };
      case 'cancelled':
        return { eligible: false, reason: 'cancelled' };
      case 'expired':
        return { eligible: false, reason: 'stale_event' };
      case 'failed': {
        if (record.attempts >= maxPlaybackAttempts) {
          return { eligible: false, reason: 'retry_exhausted' };
        }
        if (nowMs - record.lastAttemptAtMs < retryCooldownMs) {
          return { eligible: false, reason: 'in_progress' };
        }
        return { eligible: true };
      }
    }
  }

  function makeConditionKey(
    rideId: string,
    subjectUserId: string,
    kind: 'rider_falling_behind' | 'rider_stopped'
  ): string {
    return `${rideId}:${subjectUserId}:${kind}`;
  }

  function clearConditionsForRide(rideId: string): void {
    const prefix = `${rideId}:`;
    for (const key of activeConditions) {
      if (key.startsWith(prefix)) activeConditions.delete(key);
    }
  }

  function insertSorted(item: QueuedAnnouncement): void {
    queue.push(item);
    queue.sort((a, b) => {
      if (b.priority !== a.priority) return b.priority - a.priority;
      return a.event.createdAtMs - b.event.createdAtMs;
    });
  }

  async function safeStopSpeaker(): Promise<void> {
    try {
      await speaker.stop();
    } catch {
      // Never let TTS stop failures propagate into alert or lifecycle handling.
    }
  }

  function notifyCancelRideSpeech(rideId: string): boolean {
    if (speaker.onCancelRideSpeech) {
      return speaker.onCancelRideSpeech(rideId) === true;
    }
    if (speaker.onClearRide) {
      speaker.onClearRide(rideId);
    }
    return false;
  }

  function notifyMarkRideEnded(rideId: string): boolean {
    if (speaker.onMarkRideEnded) {
      return speaker.onMarkRideEnded(rideId) === true;
    }
    if (speaker.onClearRide) {
      speaker.onClearRide(rideId);
    }
    return false;
  }

  function cancelForRideSync(rideId: string): boolean {
    clearConditionsForRide(rideId);
    const removed: QueuedAnnouncement[] = [];
    queue = queue.filter((item) => {
      if (item.event.rideId === rideId) {
        removed.push(item);
        return false;
      }
      return true;
    });
    const nowMs = now();
    for (const item of removed) {
      setEventState(item.event.eventId, 'cancelled', nowMs, { keepAttempts: true });
    }
    if (activeUtterance && activeUtterance.event.rideId === rideId) {
      setEventState(activeUtterance.event.eventId, 'cancelled', nowMs, { keepAttempts: true });
      activeUtterance = null;
      generation += 1;
      return true;
    }
    return false;
  }

  function dropExpiredQueued(nowMs: number): void {
    const kept: QueuedAnnouncement[] = [];
    for (const item of queue) {
      if (nowMs <= item.expiresAtMs) {
        kept.push(item);
      } else {
        setEventState(item.event.eventId, 'expired', nowMs, { keepAttempts: true });
        if (item.conditionKey) activeConditions.delete(item.conditionKey);
      }
    }
    queue = kept;
  }

  function interpretSpeakerOutcome(
    item: QueuedAnnouncement,
    outcome: void | GroupRideVoiceSpeakerOutcome,
    nowMs: number
  ): GroupRideVoiceAnnouncementResult {
    if (!outcome || outcome.spoken) {
      if (eventStates.get(item.event.eventId)?.state === 'cancelled') {
        return {
          announced: false,
          priority: item.priority,
          reason: 'cancelled',
        };
      }
      setEventState(item.event.eventId, 'completed', nowMs, { keepAttempts: true });
      return {
        announced: true,
        queued: false,
        text: item.text,
        priority: item.priority,
      };
    }

    const reason = outcome.reason;
    if (reason === 'duplicate_event' || reason === 'in_progress') {
      // Native already owns or completed this event; suppress without treating as an error.
      setEventState(item.event.eventId, 'completed', nowMs, { keepAttempts: true });
      return {
        announced: false,
        priority: item.priority,
        reason: mapSuppressionReasonToRejection(reason),
      };
    }

    if (reason === 'interrupted' || reason === 'superseded_by_sos') {
      return {
        announced: false,
        priority: item.priority,
        reason: 'cancelled',
      };
    }

    if (reason === 'cancelled' || reason === 'ride_ended') {
      setEventState(item.event.eventId, 'cancelled', nowMs, { keepAttempts: true });
      if (item.conditionKey) activeConditions.delete(item.conditionKey);
      return {
        announced: false,
        priority: item.priority,
        reason: mapSuppressionReasonToRejection(reason),
      };
    }

    if (reason === 'stale_event' || reason === 'invalid_timestamp') {
      setEventState(item.event.eventId, 'expired', nowMs, { keepAttempts: true });
      if (item.conditionKey) activeConditions.delete(item.conditionKey);
      return {
        announced: false,
        priority: item.priority,
        reason: 'stale_event',
      };
    }

    if (reason === 'master_disabled' || reason === 'category_disabled') {
      eventStates.delete(item.event.eventId);
      if (item.conditionKey) activeConditions.delete(item.conditionKey);
      return {
        announced: false,
        priority: item.priority,
        reason: mapSuppressionReasonToRejection(reason),
      };
    }

    if (reason === 'chat_recording_active' || reason === 'audio_focus_lost' || reason === 'audio_focus_delayed') {
      setEventState(item.event.eventId, 'failed', nowMs, { keepAttempts: true });
      if (item.conditionKey) activeConditions.delete(item.conditionKey);
      return {
        announced: false,
        priority: item.priority,
        reason: mapSuppressionReasonToRejection(reason),
      };
    }

    if (isNonErrorSuppressionReason(reason)) {
      eventStates.delete(item.event.eventId);
      if (item.conditionKey) activeConditions.delete(item.conditionKey);
      return {
        announced: false,
        priority: item.priority,
        reason: mapSuppressionReasonToRejection(reason ?? 'cancelled'),
      };
    }

    // Real TTS initialization/playback failure: record failed so bounded retry is permitted.
    setEventState(item.event.eventId, 'failed', nowMs, { keepAttempts: true });
    if (item.conditionKey) activeConditions.delete(item.conditionKey);
    return {
      announced: false,
      priority: item.priority,
      reason: 'tts_error',
      error: reason ?? 'native_tts_failed',
    };
  }

  async function drainQueue(expectedGeneration: number): Promise<void> {
    if (draining || activeUtterance) return;
    draining = true;

    try {
      while (!isShutDown && expectedGeneration === generation && !activeUtterance && queue.length > 0) {
        const nowMs = now();
        dropExpiredQueued(nowMs);
        const next = queue.shift();
        if (!next) break;

        // Re-check settings and active ride scope before actually speaking.
        if (
          !isVoiceEventAllowedBySettings(next.event.kind, settings) ||
          rideContext.status !== 'active' ||
          rideContext.rideId !== next.event.rideId
        ) {
          eventStates.delete(next.event.eventId);
          if (next.conditionKey) activeConditions.delete(next.conditionKey);
          continue;
        }

        // Re-check participant membership in case rider departed while queued.
        if (
          next.event.subjectUserId &&
          rideContext.activeParticipantIds.size > 0 &&
          !rideContext.activeParticipantIds.has(next.event.subjectUserId)
        ) {
          setEventState(next.event.eventId, 'cancelled', nowMs, { keepAttempts: true });
          if (next.conditionKey) activeConditions.delete(next.conditionKey);
          continue;
        }

        activeUtterance = next;
        setEventState(next.event.eventId, 'speaking', nowMs, { incrementAttempt: true });
        try {
          const outcome = await speaker.speak({
            utteranceId: next.utteranceId,
            rideId: next.event.rideId,
            eventId: next.event.eventId,
            kind: next.event.kind,
            text: next.text,
            priority: next.priority,
            interrupt: false,
            createdAtMs: next.event.createdAtMs,
          });
          interpretSpeakerOutcome(next, outcome, now());
        } catch {
          setEventState(next.event.eventId, 'failed', now(), { keepAttempts: true });
          if (next.conditionKey) activeConditions.delete(next.conditionKey);
        } finally {
          if (activeUtterance?.utteranceId === next.utteranceId) {
            activeUtterance = null;
          }
        }
      }
    } finally {
      draining = false;
      if (!isShutDown && queue.length > 0 && !activeUtterance) {
        void drainQueue(generation);
      }
    }
  }

  async function speakInterrupting(
    item: QueuedAnnouncement
  ): Promise<GroupRideVoiceAnnouncementResult> {
    const myGen = ++generation;
    const nowMs = now();
    activeUtterance = item;
    setEventState(item.event.eventId, 'speaking', nowMs, { incrementAttempt: true });

    // Preserve equal/higher-priority queued items (including another SOS emergency).
    if (item.priority >= VOICE_PRIORITY.sos) {
      const kept: QueuedAnnouncement[] = [];
      for (const q of queue) {
        if (q.priority >= item.priority) {
          kept.push(q);
        } else {
          setEventState(q.event.eventId, 'cancelled', nowMs, { keepAttempts: true });
          if (q.conditionKey) activeConditions.delete(q.conditionKey);
        }
      }
      queue = kept;
    }

    // Atomic preemption: pass `interrupt: true` in a SINGLE speak() call so native
    // can check priority and preserve higher/equal-priority queued FCM alerts.
    try {
      const outcome = await speaker.speak({
        utteranceId: item.utteranceId,
        rideId: item.event.rideId,
        eventId: item.event.eventId,
        kind: item.event.kind,
        text: item.text,
        priority: item.priority,
        interrupt: true,
        createdAtMs: item.event.createdAtMs,
      });
      const result = interpretSpeakerOutcome(item, outcome, now());
      return {
        ...result,
        interruptedLowerPriority: true,
      };
    } catch (err) {
      setEventState(item.event.eventId, 'failed', now(), { keepAttempts: true });
      if (item.conditionKey) activeConditions.delete(item.conditionKey);
      return {
        announced: false,
        interruptedLowerPriority: true,
        priority: item.priority,
        reason: 'tts_error',
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (activeUtterance?.utteranceId === item.utteranceId) {
        activeUtterance = null;
      }
      if (!isShutDown && queue.length > 0 && !draining && myGen === generation) {
        void drainQueue(generation);
      }
    }
  }

  return {
    updateSettings(nextSettings: GroupRideVoiceSettings): void {
      const wasEnabled = settings.enabled;
      settings = { ...nextSettings };

      if (!settings.enabled && wasEnabled) {
        queue = [];
        if (activeUtterance) {
          activeUtterance = null;
          generation += 1;
          void safeStopSpeaker();
        }
        return;
      }

      if (!settings.alertsEnabled) {
        queue = queue.filter((item) => getVoiceEventCategory(item.event.kind) !== 'alert');
        if (activeUtterance && getVoiceEventCategory(activeUtterance.event.kind) === 'alert') {
          activeUtterance = null;
          generation += 1;
          void safeStopSpeaker();
        }
      }

      if (!settings.statusEnabled) {
        queue = queue.filter((item) => getVoiceEventCategory(item.event.kind) !== 'status');
        if (activeUtterance && getVoiceEventCategory(activeUtterance.event.kind) === 'status') {
          activeUtterance = null;
          generation += 1;
          void safeStopSpeaker();
        }
      }
    },

    setActiveRideContext(nextContext: ActiveRideVoiceContext): void {
      const previousRideId = rideContext.rideId;
      const previousStatus = rideContext.status;
      rideContext = {
        rideId: nextContext.rideId,
        status: nextContext.status,
        currentUserId: nextContext.currentUserId,
        activeParticipantIds: new Set(nextContext.activeParticipantIds),
      };

      const rideChanged = previousRideId !== null && previousRideId !== nextContext.rideId;
      const rideReachedTerminal =
        previousRideId !== null &&
        previousRideId === nextContext.rideId &&
        previousStatus === 'active' &&
        (nextContext.status === 'ended' || nextContext.status === 'cancelled');
      const currentUserRemovedFromActiveRide =
        previousRideId !== null &&
        previousRideId === nextContext.rideId &&
        previousStatus === 'active' &&
        nextContext.status === 'active' &&
        Boolean(nextContext.currentUserId) &&
        nextContext.activeParticipantIds.size > 0 &&
        !nextContext.activeParticipantIds.has(nextContext.currentUserId!);
      const ridePausedToNonActive =
        previousRideId !== null &&
        previousRideId === nextContext.rideId &&
        previousStatus === 'active' &&
        (nextContext.status === 'lobby' || nextContext.status === null);

      if (previousRideId && (rideChanged || ridePausedToNonActive)) {
        const stoppedActive = cancelForRideSync(previousRideId);
        const handledTargeted = notifyCancelRideSpeech(previousRideId);
        if (stoppedActive && !handledTargeted) {
          void safeStopSpeaker();
        }
        if (!isShutDown && queue.length > 0 && !draining && !activeUtterance) {
          void drainQueue(generation);
        }
      } else if (previousRideId && (rideReachedTerminal || currentUserRemovedFromActiveRide)) {
        const stoppedActive = cancelForRideSync(previousRideId);
        const handledTargeted = notifyMarkRideEnded(previousRideId);
        if (stoppedActive && !handledTargeted) {
          void safeStopSpeaker();
        }
        if (!isShutDown && queue.length > 0 && !draining && !activeUtterance) {
          void drainQueue(generation);
        }
      }

      // Drop queued utterances and cancel active speech for departed participants immediately.
      if (nextContext.activeParticipantIds.size > 0 && nextContext.rideId !== null && nextContext.status === 'active') {
        const nowMs = now();
        const kept: QueuedAnnouncement[] = [];
        for (const item of queue) {
          if (
            item.event.rideId !== nextContext.rideId ||
            !item.event.subjectUserId ||
            nextContext.activeParticipantIds.has(item.event.subjectUserId)
          ) {
            kept.push(item);
          } else {
            setEventState(item.event.eventId, 'cancelled', nowMs, { keepAttempts: true });
            if (item.conditionKey) activeConditions.delete(item.conditionKey);
          }
        }
        queue = kept;

        if (
          activeUtterance &&
          activeUtterance.event.rideId === nextContext.rideId &&
          activeUtterance.event.subjectUserId &&
          !nextContext.activeParticipantIds.has(activeUtterance.event.subjectUserId)
        ) {
          const cancelledEventId = activeUtterance.event.eventId;
          setEventState(cancelledEventId, 'cancelled', nowMs, { keepAttempts: true });
          if (activeUtterance.conditionKey) activeConditions.delete(activeUtterance.conditionKey);
          activeUtterance = null;
          generation += 1;

          if (speaker.onCancelEvent) {
            const handledTargeted = speaker.onCancelEvent(cancelledEventId) === true;
            if (!handledTargeted) {
              void safeStopSpeaker();
            }
          } else {
            void safeStopSpeaker();
          }

          if (!isShutDown && queue.length > 0 && !draining) {
            void drainQueue(generation);
          }
        }
      }
    },

    markEventAnnounced(eventId: string, rideId?: string, timestampMs?: number): void {
      const ts = timestampMs ?? now();
      setEventState(eventId, 'completed', ts);
      if (rideId) {
        speaker.onExternalAnnounced?.(eventId, rideId, ts);
      }
    },

    hasEventBeenAnnounced(eventId: string): boolean {
      const nowMs = now();
      pruneEventStates(nowMs);
      const state = eventStates.get(eventId)?.state;
      return state === 'completed' || state === 'queued' || state === 'speaking';
    },

    clearRiderCondition(
      rideId: string,
      subjectUserId: string,
      kind: 'rider_falling_behind' | 'rider_stopped'
    ): void {
      if (!rideId || !subjectUserId) return;
      activeConditions.delete(makeConditionKey(rideId, subjectUserId, kind));
    },

    async announce(event: GroupRideVoiceEvent): Promise<GroupRideVoiceAnnouncementResult> {
      if (isShutDown) {
        return { announced: false, reason: 'shut_down' };
      }

      if (!settings.enabled) {
        return { announced: false, reason: 'master_disabled' };
      }

      if (!isVoiceEventAllowedBySettings(event.kind, settings)) {
        return { announced: false, reason: 'category_disabled' };
      }

      if (!rideContext.rideId || rideContext.status !== 'active') {
        return { announced: false, reason: 'no_active_ride' };
      }

      if (!event.rideId || event.rideId !== rideContext.rideId) {
        return { announced: false, reason: 'wrong_ride' };
      }

      if (event.status !== undefined && event.status !== 'active') {
        return { announced: false, reason: 'inactive_status' };
      }

      if (
        !event.allowSelf &&
        event.subjectUserId &&
        rideContext.currentUserId &&
        event.subjectUserId === rideContext.currentUserId
      ) {
        return { announced: false, reason: 'self_event' };
      }

      if (
        event.subjectUserId &&
        rideContext.activeParticipantIds.size > 0 &&
        !rideContext.activeParticipantIds.has(event.subjectUserId)
      ) {
        return { announced: false, reason: 'participant_not_active' };
      }

      const nowMs = now();
      const ttlMs = VOICE_STALE_TTL_MS[event.kind];
      if (!isValidVoiceEventTimestamp(event.createdAtMs, nowMs, ttlMs, maxFutureSkewMs)) {
        return { announced: false, reason: 'stale_event' };
      }

      if (!event.eventId) {
        return { announced: false, reason: 'invalid_event_data' };
      }

      const eligibility = checkEventEligibility(event.eventId, nowMs);
      if (!eligibility.eligible) {
        return { announced: false, reason: eligibility.reason ?? 'duplicate_event' };
      }

      let conditionKey: string | null = null;
      if (
        (event.kind === 'rider_falling_behind' || event.kind === 'rider_stopped') &&
        event.subjectUserId
      ) {
        conditionKey = makeConditionKey(event.rideId, event.subjectUserId, event.kind);
        if (activeConditions.has(conditionKey)) {
          return { announced: false, reason: 'ongoing_condition_active' };
        }
      }

      const text = formatGroupRideAnnouncementText(event);
      if (!text) {
        return { announced: false, reason: 'invalid_event_data' };
      }

      const priority = getVoiceEventPriority(event.kind);
      const item: QueuedAnnouncement = {
        event,
        text,
        priority,
        expiresAtMs: event.createdAtMs + ttlMs,
        utteranceId: `gr-voice-${++utteranceSeq}`,
        conditionKey,
      };

      if (conditionKey) {
        activeConditions.add(conditionKey);
      }

      // Interrupt atomically when incoming event has strictly higher priority than what's speaking.
      if (activeUtterance && priority > activeUtterance.priority) {
        return speakInterrupting(item);
      }

      // If idle, speak directly so callers receive accurate outcomes immediately.
      if (!activeUtterance && !draining && queue.length === 0) {
        const myGen = ++generation;
        activeUtterance = item;
        setEventState(item.event.eventId, 'speaking', nowMs, { incrementAttempt: true });
        try {
          const outcome = await speaker.speak({
            utteranceId: item.utteranceId,
            rideId: item.event.rideId,
            eventId: item.event.eventId,
            kind: item.event.kind,
            text: item.text,
            priority: item.priority,
            interrupt: false,
            createdAtMs: item.event.createdAtMs,
          });
          return interpretSpeakerOutcome(item, outcome, now());
        } catch (err) {
          setEventState(item.event.eventId, 'failed', now(), { keepAttempts: true });
          if (conditionKey) activeConditions.delete(conditionKey);
          return {
            announced: false,
            priority: item.priority,
            reason: 'tts_error',
            error: err instanceof Error ? err.message : String(err),
          };
        } finally {
          if (activeUtterance?.utteranceId === item.utteranceId) {
            activeUtterance = null;
          }
          if (!isShutDown && queue.length > 0 && !draining && myGen === generation) {
            void drainQueue(generation);
          }
        }
      }

      // Equal or lower priority than active utterance: enqueue by priority and drain safely.
      setEventState(item.event.eventId, 'queued', nowMs, { keepAttempts: true });
      insertSorted(item);
      if (!draining && !activeUtterance) {
        void drainQueue(generation);
      }
      return {
        announced: true,
        queued: true,
        text: item.text,
        priority: item.priority,
      };
    },

    async cancelEvent(eventId: string): Promise<void> {
      if (!eventId) return;
      const nowMs = now();
      setEventState(eventId, 'cancelled', nowMs, { keepAttempts: true });

      const removedFromQueue = queue.filter((item) => item.event.eventId === eventId);
      if (removedFromQueue.length > 0) {
        queue = queue.filter((item) => item.event.eventId !== eventId);
        for (const item of removedFromQueue) {
          if (item.conditionKey) activeConditions.delete(item.conditionKey);
        }
      }

      let stoppedActive = false;
      if (activeUtterance && activeUtterance.event.eventId === eventId) {
        if (activeUtterance.conditionKey) activeConditions.delete(activeUtterance.conditionKey);
        activeUtterance = null;
        generation += 1;
        stoppedActive = true;
      }

      if (speaker.onCancelEvent) {
        const handledTargeted = speaker.onCancelEvent(eventId) === true;
        if (stoppedActive && !handledTargeted) {
          await safeStopSpeaker();
        }
      } else if (stoppedActive) {
        await safeStopSpeaker();
      }
    },

    async cancelForRide(rideId: string): Promise<void> {
      const stoppedActive = cancelForRideSync(rideId);
      const handledTargeted = notifyCancelRideSpeech(rideId);
      if (stoppedActive && !handledTargeted) {
        await safeStopSpeaker();
      }
      if (!isShutDown && queue.length > 0 && !draining && !activeUtterance) {
        void drainQueue(generation);
      }
    },

    async markRideEnded(rideId: string): Promise<void> {
      const stoppedActive = cancelForRideSync(rideId);
      const handledTargeted = notifyMarkRideEnded(rideId);
      if (stoppedActive && !handledTargeted) {
        await safeStopSpeaker();
      }
      if (!isShutDown && queue.length > 0 && !draining && !activeUtterance) {
        void drainQueue(generation);
      }
    },

    async stopAll(): Promise<void> {
      const nowMs = now();
      for (const item of queue) {
        setEventState(item.event.eventId, 'cancelled', nowMs, { keepAttempts: true });
      }
      queue = [];
      if (activeUtterance) {
        setEventState(activeUtterance.event.eventId, 'cancelled', nowMs, { keepAttempts: true });
        activeUtterance = null;
        generation += 1;
      }
      await safeStopSpeaker();
    },

    async resetForSignOut(): Promise<void> {
      queue = [];
      activeUtterance = null;
      generation += 1;
      activeConditions.clear();
      eventStates.clear();
      rideContext = {
        rideId: null,
        status: null,
        currentUserId: null,
        activeParticipantIds: new Set<string>(),
      };
      settings = { ...settings, enabled: false };
      if (speaker.onSignOut) {
        speaker.onSignOut();
      } else {
        await safeStopSpeaker();
      }
    },

    async shutdown(): Promise<void> {
      isShutDown = true;
      queue = [];
      activeUtterance = null;
      generation += 1;
      activeConditions.clear();
      await safeStopSpeaker();
    },

    getDebugSnapshot() {
      const stateSummary: Record<string, GroupRideVoiceEventLifecycleState> = {};
      for (const [id, record] of eventStates) {
        stateSummary[id] = record.state;
      }
      return {
        activeRideId: rideContext.rideId,
        speakingPriority: activeUtterance?.priority ?? null,
        queueLength: queue.length,
        dedupSize: eventStates.size,
        activeConditionCount: activeConditions.size,
        eventState: stateSummary,
      };
    },
  };
}
