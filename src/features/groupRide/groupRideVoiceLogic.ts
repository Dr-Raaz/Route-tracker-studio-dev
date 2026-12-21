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

export interface GroupRideVoiceEvent {
  /** Stable unique ID shared across Realtime and FCM (e.g. `alert:<rideId>:<alertId>`). */
  eventId: string;
  rideId: string;
  kind: GroupRideVoiceEventKind;
  /** Event creation time (epoch ms). Used to drop stale queued/replayed events. */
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
  | 'inactive_status'
  | 'self_event'
  | 'participant_not_active'
  | 'stale_event'
  | 'duplicate_event'
  | 'ongoing_condition_active'
  | 'invalid_event_data'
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

/**
 * Port implemented by the native Android TTS plugin or Web speechSynthesis fallback.
 * Returned promise should resolve when playback finishes or has been handed off cleanly.
 */
export interface GroupRideVoiceSpeakerPort {
  speak(request: GroupRideVoiceSpeakRequest): Promise<void>;
  stop(): Promise<void>;
  onExternalAnnounced?(eventId: string, rideId: string, createdAtMs: number): void;
  onClearRide?(rideId: string): void;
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

const COORDINATE_PAIR_REGEX = /-?\d{1,3}\.\d{3,}\s*[,;/]\s*-?\d{1,3}\.\d{3,}/g;
const LONG_DECIMAL_REGEX = /-?\d{1,3}\.\d{4,}/g;
const EMAIL_REGEX = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const URL_REGEX = /\bhttps?:\/\/\S+/gi;
const CONTROL_CHARS_REGEX = /[\u0000-\u001F\u007F]/g;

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
    .replace(COORDINATE_PAIR_REGEX, '')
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
}

export interface GroupRideVoiceCoordinatorOptions {
  now?: () => number;
  maxDedupEntries?: number;
  dedupTtlMs?: number;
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
  /** Stops active speech and clears queued utterances for the given ride. */
  cancelForRide(rideId: string): Promise<void>;
  /** Stops active speech and clears all queued utterances. */
  stopAll(): Promise<void>;
  /** Permanently tears down the coordinator and rejects future announcements. */
  shutdown(): Promise<void>;
  /** Exposed strictly for diagnostics/testing. */
  getDebugSnapshot(): {
    activeRideId: string | null;
    speakingPriority: number | null;
    queueLength: number;
    dedupSize: number;
    activeConditionCount: number;
  };
}

export function createGroupRideVoiceCoordinator(
  speaker: GroupRideVoiceSpeakerPort,
  options: GroupRideVoiceCoordinatorOptions = {}
): GroupRideVoiceCoordinator {
  const now = options.now ?? (() => Date.now());
  const maxDedupEntries = options.maxDedupEntries ?? VOICE_DEDUP_MAX_ENTRIES;
  const dedupTtlMs = options.dedupTtlMs ?? VOICE_DEDUP_TTL_MS;

  let settings: GroupRideVoiceSettings = { ...DEFAULT_GROUP_RIDE_VOICE_SETTINGS };
  let rideContext: ActiveRideVoiceContext = {
    rideId: null,
    status: null,
    currentUserId: null,
    activeParticipantIds: new Set<string>(),
  };

  let isShutDown = false;
  let utteranceSeq = 0;

  // Map<eventId, recordedAtMs> ordered by insertion for bounded LRU-style eviction.
  const announcedEvents = new Map<string, number>();
  // Active ongoing rider status conditions keyed by `${rideId}:${userId}:${kind}`.
  const activeConditions = new Set<string>();

  // Priority queue sorted descending by priority, ascending by createdAtMs.
  let queue: QueuedAnnouncement[] = [];
  let activeUtterance: QueuedAnnouncement | null = null;
  let draining = false;
  let generation = 0;

  function pruneDedupCache(nowMs: number): void {
    for (const [id, recordedAt] of announcedEvents) {
      if (nowMs - recordedAt > dedupTtlMs) {
        announcedEvents.delete(id);
      }
    }
    while (announcedEvents.size > maxDedupEntries) {
      const oldestKey = announcedEvents.keys().next().value;
      if (oldestKey === undefined) break;
      announcedEvents.delete(oldestKey);
    }
  }

  function recordAnnouncedEvent(eventId: string, timestampMs: number): void {
    if (!eventId) return;
    announcedEvents.delete(eventId);
    announcedEvents.set(eventId, timestampMs);
    pruneDedupCache(timestampMs);
  }

  function isDuplicate(eventId: string, nowMs: number): boolean {
    pruneDedupCache(nowMs);
    return announcedEvents.has(eventId);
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

  function cancelForRideSync(rideId: string): boolean {
    clearConditionsForRide(rideId);
    queue = queue.filter((item) => item.event.rideId !== rideId);
    if (activeUtterance && activeUtterance.event.rideId === rideId) {
      activeUtterance = null;
      generation += 1;
      return true;
    }
    return false;
  }

  function dropExpiredQueued(nowMs: number): void {
    queue = queue.filter((item) => nowMs <= item.expiresAtMs);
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
          continue;
        }

        // Re-check participant membership in case rider departed while queued.
        if (
          next.event.subjectUserId &&
          rideContext.activeParticipantIds.size > 0 &&
          !rideContext.activeParticipantIds.has(next.event.subjectUserId)
        ) {
          continue;
        }

        activeUtterance = next;
        try {
          await speaker.speak({
            utteranceId: next.utteranceId,
            rideId: next.event.rideId,
            eventId: next.event.eventId,
            kind: next.event.kind,
            text: next.text,
            priority: next.priority,
            interrupt: false,
            createdAtMs: next.event.createdAtMs,
          });
        } catch {
          // Swallow speaker failures cleanly so subsequent higher-priority alerts still work.
        } finally {
          if (activeUtterance?.utteranceId === next.utteranceId) {
            activeUtterance = null;
          }
        }
      }
    } finally {
      draining = false;
      // If a higher-priority preemption bumped generation while exiting, drain remaining queue.
      if (!isShutDown && queue.length > 0 && !activeUtterance) {
        void drainQueue(generation);
      }
    }
  }

  async function speakInterrupting(
    item: QueuedAnnouncement
  ): Promise<GroupRideVoiceAnnouncementResult> {
    const myGen = ++generation;
    activeUtterance = item;
    // Drop queued items strictly lower priority than an SOS emergency.
    if (item.priority >= VOICE_PRIORITY.sos) {
      queue = queue.filter((q) => q.priority >= item.priority);
    }

    await safeStopSpeaker();

    // If another higher-priority event preempted during stop, exit cleanly.
    if (isShutDown || myGen !== generation) {
      return {
        announced: true,
        interruptedLowerPriority: true,
        text: item.text,
        priority: item.priority,
      };
    }

    try {
      await speaker.speak({
        utteranceId: item.utteranceId,
        rideId: item.event.rideId,
        eventId: item.event.eventId,
        kind: item.event.kind,
        text: item.text,
        priority: item.priority,
        interrupt: true,
        createdAtMs: item.event.createdAtMs,
      });
      return {
        announced: true,
        interruptedLowerPriority: true,
        text: item.text,
        priority: item.priority,
      };
    } catch (err) {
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

      const shouldCancelPrevious =
        previousRideId !== null &&
        (previousRideId !== nextContext.rideId ||
          (previousStatus === 'active' && nextContext.status !== 'active'));

      if (shouldCancelPrevious && previousRideId) {
        const stoppedActive = cancelForRideSync(previousRideId);
        speaker.onClearRide?.(previousRideId);
        if (stoppedActive) {
          void safeStopSpeaker();
        }
      }

      // Drop queued utterances for departed participants immediately.
      if (nextContext.activeParticipantIds.size > 0) {
        queue = queue.filter((item) => {
          if (!item.event.subjectUserId) return true;
          return nextContext.activeParticipantIds.has(item.event.subjectUserId);
        });
      }
    },

    markEventAnnounced(eventId: string, rideId?: string, timestampMs?: number): void {
      const ts = timestampMs ?? now();
      recordAnnouncedEvent(eventId, ts);
      if (rideId) {
        speaker.onExternalAnnounced?.(eventId, rideId, ts);
      }
    },

    hasEventBeenAnnounced(eventId: string): boolean {
      return isDuplicate(eventId, now());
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
      if (!Number.isFinite(event.createdAtMs) || nowMs - event.createdAtMs > ttlMs) {
        return { announced: false, reason: 'stale_event' };
      }

      if (!event.eventId || isDuplicate(event.eventId, nowMs)) {
        return { announced: false, reason: 'duplicate_event' };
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
      };

      // Mark dedup + ongoing condition immediately before speaking so concurrent
      // Realtime/FCM deliveries cannot sneak through while TTS initializes.
      recordAnnouncedEvent(event.eventId, nowMs);
      if (conditionKey) {
        activeConditions.add(conditionKey);
      }
      speaker.onExternalAnnounced?.(event.eventId, event.rideId, event.createdAtMs);

      // Interrupt immediately when incoming event has strictly higher priority than what's speaking.
      if (activeUtterance && priority > activeUtterance.priority) {
        return speakInterrupting(item);
      }

      // If idle, speak directly so callers receive accurate TTS error results immediately.
      if (!activeUtterance && !draining && queue.length === 0) {
        const myGen = ++generation;
        activeUtterance = item;
        try {
          await speaker.speak({
            utteranceId: item.utteranceId,
            rideId: item.event.rideId,
            eventId: item.event.eventId,
            kind: item.event.kind,
            text: item.text,
            priority: item.priority,
            interrupt: false,
            createdAtMs: item.event.createdAtMs,
          });
          return {
            announced: true,
            queued: false,
            text: item.text,
            priority: item.priority,
          };
        } catch (err) {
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

    async cancelForRide(rideId: string): Promise<void> {
      const stoppedActive = cancelForRideSync(rideId);
      speaker.onClearRide?.(rideId);
      if (stoppedActive) {
        await safeStopSpeaker();
      }
    },

    async stopAll(): Promise<void> {
      queue = [];
      if (activeUtterance) {
        activeUtterance = null;
        generation += 1;
      }
      await safeStopSpeaker();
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
      return {
        activeRideId: rideContext.rideId,
        speakingPriority: activeUtterance?.priority ?? null,
        queueLength: queue.length,
        dedupSize: announcedEvents.size,
        activeConditionCount: activeConditions.size,
      };
    },
  };
}
