import { LIVE_GPS_MAX_ACCURACY_METERS } from '../../utils/liveGpsValidation';
import type { GroupRideParticipantLocation } from './groupRideLiveLocationLogic';
import type {
  GroupRideAlertAcknowledgement,
  GroupRideAlertItem,
  GroupRideAlertKind,
  GroupRideAlertLocation,
  GroupRideAlertStatus,
  GroupRideParticipantRole,
  GroupRideSession,
} from './groupRideTypes';

/**
 * Maximum age of a sender's GPS fix that may be attached to a newly sent alert.
 * Aligned with the server-side validation window (120s past, 30s future).
 */
export const GROUP_RIDE_ALERT_LOCATION_MAX_AGE_MS = 120_000;
export const GROUP_RIDE_ALERT_LOCATION_MAX_FUTURE_MS = 30_000;

/** Client-side duplicate cooldown matching the server RPC policy. */
export const GROUP_RIDE_ALERT_COOLDOWN_MS: Readonly<Record<GroupRideAlertKind, number>> = {
  fuel: 10_000,
  break: 10_000,
  help: 5_000,
  sos: 5_000,
};

export interface GroupRideAlertMeta {
  kind: GroupRideAlertKind;
  label: string;
  shortLabel: string;
  priority: 1 | 2 | 3 | 4;
  headline: string;
  incomingSummary: (senderName: string) => string;
  sentConfirmation: string;
  channelId: 'wayline_group_ride_alerts' | 'wayline_group_ride_sos';
}

export const GROUP_RIDE_ALERT_META: Readonly<Record<GroupRideAlertKind, GroupRideAlertMeta>> = {
  fuel: {
    kind: 'fuel',
    label: 'Fuel',
    shortLabel: 'Fuel',
    priority: 1,
    headline: 'Fuel Stop Needed',
    incomingSummary: (senderName) => `${senderName} needs a fuel stop.`,
    sentConfirmation: 'Fuel alert sent to active riders.',
    channelId: 'wayline_group_ride_alerts',
  },
  break: {
    kind: 'break',
    label: 'Break',
    shortLabel: 'Break',
    priority: 1,
    headline: 'Break Requested',
    incomingSummary: (senderName) => `${senderName} requested a rest break.`,
    sentConfirmation: 'Break alert sent to active riders.',
    channelId: 'wayline_group_ride_alerts',
  },
  help: {
    kind: 'help',
    label: 'Help',
    shortLabel: 'Help',
    priority: 3,
    headline: 'Help Requested',
    incomingSummary: (senderName) => `${senderName} needs assistance.`,
    sentConfirmation: 'Help alert sent to active riders.',
    channelId: 'wayline_group_ride_alerts',
  },
  sos: {
    kind: 'sos',
    label: 'SOS',
    shortLabel: 'SOS',
    priority: 4,
    headline: 'SOS Emergency',
    incomingSummary: (senderName) => `${senderName} triggered an SOS emergency alert.`,
    sentConfirmation: 'SOS alert sent to active participants of this Group Ride.',
    channelId: 'wayline_group_ride_sos',
  },
};

export function isGroupRideAlertKind(value: unknown): value is GroupRideAlertKind {
  return value === 'fuel' || value === 'break' || value === 'help' || value === 'sos';
}

function asAlertStatus(value: unknown): GroupRideAlertStatus {
  if (value === 'active' || value === 'resolved' || value === 'cancelled') {
    return value;
  }
  return 'active';
}

function asParticipantRole(value: unknown): GroupRideParticipantRole {
  if (value === 'leader' || value === 'sweep' || value === 'rider') {
    return value;
  }
  return 'rider';
}

function parseFiniteNumber(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return value;
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value !== 'string' || value.trim().length === 0) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Selects a fresh, valid coordinate snapshot from the sender's current live
 * location. Returns null when GPS is unavailable, invalid, or too old so alerts
 * never fabricate or silently reuse stale coordinates.
 */
export function selectFreshAlertLocation(
  liveLocation: GroupRideParticipantLocation | null | undefined,
  nowMs: number = Date.now()
): GroupRideAlertLocation | null {
  if (!liveLocation) return null;
  const { latitude, longitude, accuracyMeters, capturedAtMs, serverClockOffsetMs } = liveLocation;

  if (
    !Number.isFinite(latitude) ||
    latitude < -90 ||
    latitude > 90 ||
    !Number.isFinite(longitude) ||
    longitude < -180 ||
    longitude > 180
  ) {
    return null;
  }

  if (
    accuracyMeters !== null &&
    (!Number.isFinite(accuracyMeters) ||
      accuracyMeters < 0 ||
      accuracyMeters > LIVE_GPS_MAX_ACCURACY_METERS)
  ) {
    return null;
  }

  if (!Number.isFinite(capturedAtMs) || capturedAtMs <= 0) {
    return null;
  }

  const estimatedServerNow = nowMs + (Number.isFinite(serverClockOffsetMs) ? serverClockOffsetMs : 0);
  const ageMs = estimatedServerNow - capturedAtMs;
  if (ageMs > GROUP_RIDE_ALERT_LOCATION_MAX_AGE_MS) {
    return null;
  }
  if (ageMs < -GROUP_RIDE_ALERT_LOCATION_MAX_FUTURE_MS) {
    return null;
  }

  return {
    latitude,
    longitude,
    accuracyMeters: accuracyMeters !== null ? accuracyMeters : null,
    capturedAtIso: new Date(capturedAtMs).toISOString(),
  };
}

/**
 * Validates and normalizes an alert record returned by Supabase RPCs.
 * Rejects malformed records or alerts belonging to a different ride.
 */
export function normalizeGroupRideAlertRow(
  raw: unknown,
  expectedRideId?: string,
  localReceivedAtMs: number = Date.now()
): GroupRideAlertItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;

  const id = typeof record.id === 'string' ? record.id.trim() : '';
  const rideId = typeof record.ride_id === 'string' ? record.ride_id.trim() : '';
  const senderUserId =
    typeof record.sender_user_id === 'string' ? record.sender_user_id.trim() : '';
  if (!id || !rideId || !senderUserId) return null;
  if (expectedRideId && rideId !== expectedRideId) return null;
  if (!isGroupRideAlertKind(record.alert_kind)) return null;

  const createdAtMs = parseTimestampMs(record.created_at);
  if (createdAtMs === null) return null;
  const updatedAtMs = parseTimestampMs(record.updated_at) ?? createdAtMs;
  const serverNowMs = parseTimestampMs(record.server_now);
  const serverClockOffsetMs =
    serverNowMs !== null && Number.isFinite(localReceivedAtMs)
      ? serverNowMs - localReceivedAtMs
      : 0;

  const lat = parseFiniteNumber(record.latitude);
  const lng = parseFiniteNumber(record.longitude);
  const locCapturedMs = parseTimestampMs(record.location_captured_at);
  const rawAcc = parseFiniteNumber(record.accuracy_m);

  let location: GroupRideAlertLocation | null = null;
  if (
    lat !== null &&
    lat >= -90 &&
    lat <= 90 &&
    lng !== null &&
    lng >= -180 &&
    lng <= 180 &&
    locCapturedMs !== null
  ) {
    const validAcc =
      rawAcc !== null && rawAcc >= 0 && rawAcc <= LIVE_GPS_MAX_ACCURACY_METERS ? rawAcc : null;
    location = {
      latitude: lat,
      longitude: lng,
      accuracyMeters: validAcc,
      capturedAtIso: new Date(locCapturedMs).toISOString(),
    };
  }

  const acknowledgements: GroupRideAlertAcknowledgement[] = Array.isArray(record.acknowledgements)
    ? record.acknowledgements
        .map((entry): GroupRideAlertAcknowledgement | null => {
          if (!entry || typeof entry !== 'object') return null;
          const row = entry as Record<string, unknown>;
          const userId = typeof row.user_id === 'string' ? row.user_id.trim() : '';
          const ackIso =
            typeof row.acknowledged_at === 'string' && row.acknowledged_at.trim().length > 0
              ? row.acknowledged_at.trim()
              : null;
          if (!userId || !ackIso) return null;
          const displayName =
            typeof row.display_name === 'string' && row.display_name.trim().length > 0
              ? row.display_name.trim()
              : 'Rider';
          return {
            userId,
            displayName,
            acknowledgedAtIso: ackIso,
          };
        })
        .filter((item): item is GroupRideAlertAcknowledgement => item !== null)
    : [];

  const senderUsername =
    typeof record.sender_username === 'string' && record.sender_username.trim().length > 0
      ? record.sender_username.trim()
      : null;
  const senderDisplayName =
    typeof record.sender_display_name === 'string' && record.sender_display_name.trim().length > 0
      ? record.sender_display_name.trim()
      : senderUsername
        ? `@${senderUsername}`
        : 'Rider';

  const resolvedByUserId =
    typeof record.resolved_by_user_id === 'string' && record.resolved_by_user_id.trim().length > 0
      ? record.resolved_by_user_id.trim()
      : null;
  const resolvedByDisplayName =
    typeof record.resolved_by_display_name === 'string' &&
    record.resolved_by_display_name.trim().length > 0
      ? record.resolved_by_display_name.trim()
      : null;
  const resolvedAtIso =
    typeof record.resolved_at === 'string' && record.resolved_at.trim().length > 0
      ? record.resolved_at.trim()
      : null;

  const ackCount =
    typeof record.acknowledgement_count === 'number' &&
    Number.isFinite(record.acknowledgement_count) &&
    record.acknowledgement_count >= 0
      ? Math.floor(record.acknowledgement_count)
      : acknowledgements.length;

  return {
    id,
    rideId,
    senderUserId,
    senderDisplayName,
    senderUsername,
    senderRole: asParticipantRole(record.sender_role),
    kind: record.alert_kind,
    status: asAlertStatus(record.status),
    location,
    resolvedByUserId,
    resolvedByDisplayName,
    resolvedAtIso,
    acknowledgementCount: Math.max(ackCount, acknowledgements.length),
    acknowledgedByMe: record.acknowledged_by_me === true,
    acknowledgements,
    createdAtIso: new Date(createdAtMs).toISOString(),
    createdAtMs,
    updatedAtIso: new Date(updatedAtMs).toISOString(),
    updatedAtMs,
    serverClockOffsetMs,
    ...(record.deduplicated === true ? { deduplicated: true } : {}),
    ...(record.already_acknowledged === true ? { alreadyAcknowledged: true } : {}),
  };
}

/**
 * Race-safe merge & deduplication of alert rows for a single ride.
 * - Rejects alerts belonging to another ride.
 * - Deduplicates by `alert.id`, preferring the newer `updatedAtMs` (or richer
 *   acknowledgement count / resolved state when timestamps tie).
 * - Returns alerts sorted newest first.
 */
export function mergeGroupRideAlerts(
  existing: readonly GroupRideAlertItem[],
  incoming: readonly GroupRideAlertItem[],
  expectedRideId: string
): GroupRideAlertItem[] {
  const byId = new Map<string, GroupRideAlertItem>();

  for (const item of existing) {
    if (item && item.rideId === expectedRideId && item.id) {
      byId.set(item.id, item);
    }
  }

  for (const candidate of incoming) {
    if (!candidate || candidate.rideId !== expectedRideId || !candidate.id) {
      continue;
    }
    const current = byId.get(candidate.id);
    if (!current) {
      byId.set(candidate.id, candidate);
      continue;
    }
    if (candidate.updatedAtMs > current.updatedAtMs) {
      byId.set(candidate.id, candidate);
      continue;
    }
    if (candidate.updatedAtMs === current.updatedAtMs) {
      const candidateWinsTie =
        (candidate.status !== 'active' && current.status === 'active') ||
        candidate.acknowledgementCount > current.acknowledgementCount ||
        (candidate.acknowledgedByMe && !current.acknowledgedByMe);
      if (candidateWinsTie) {
        byId.set(candidate.id, candidate);
      }
    }
  }

  return Array.from(byId.values()).sort((a, b) => {
    if (b.createdAtMs !== a.createdAtMs) return b.createdAtMs - a.createdAtMs;
    return b.id.localeCompare(a.id);
  });
}

export function canAcknowledgeGroupRideAlert(
  alert: GroupRideAlertItem,
  currentUserId: string | null | undefined,
  rideStatus: GroupRideSession['status']
): boolean {
  if (!currentUserId) return false;
  if (rideStatus !== 'active') return false;
  if (alert.status !== 'active') return false;
  if (alert.senderUserId === currentUserId) return false;
  if (alert.acknowledgedByMe) return false;
  return true;
}

export function canResolveGroupRideSos(
  alert: GroupRideAlertItem,
  currentUserId: string | null | undefined,
  ride: Pick<GroupRideSession, 'status' | 'leaderUserId' | 'sweepUserId'> | null | undefined
): boolean {
  if (!currentUserId || !ride) return false;
  if (ride.status !== 'active') return false;
  if (alert.kind !== 'sos' || alert.status !== 'active') return false;
  return (
    alert.senderUserId === currentUserId ||
    ride.leaderUserId === currentUserId ||
    (ride.sweepUserId !== null && ride.sweepUserId === currentUserId)
  );
}

/**
 * Computes which active alerts should appear in the non-blocking incoming banner
 * stack. Dismissing an alert locally hides only the banner — it NEVER marks the
 * alert acknowledged or resolved.
 */
export function selectIncomingAlertBanners(
  alerts: readonly GroupRideAlertItem[],
  currentUserId: string | null | undefined,
  dismissedAlertIds: ReadonlySet<string>,
  focusedAlertId?: string | null
): GroupRideAlertItem[] {
  const candidates = alerts.filter((alert) => {
    if (alert.status !== 'active') return false;
    if (dismissedAlertIds.has(alert.id) && alert.id !== focusedAlertId) return false;
    if (alert.id === focusedAlertId) return true;
    // Show incoming alerts from other riders, plus own active SOS so the sender
    // always has an obvious Resolve control even without opening the history drawer.
    return alert.senderUserId !== currentUserId || alert.kind === 'sos';
  });

  // Sort by emergency priority first, then recency.
  return candidates.sort((a, b) => {
    const priorityDiff =
      GROUP_RIDE_ALERT_META[b.kind].priority - GROUP_RIDE_ALERT_META[a.kind].priority;
    if (priorityDiff !== 0) return priorityDiff;
    return b.createdAtMs - a.createdAtMs;
  });
}

export function formatAlertTimestampLabel(
  alert: Pick<GroupRideAlertItem, 'createdAtMs' | 'serverClockOffsetMs'>,
  nowMs: number = Date.now()
): string {
  const estimatedServerNow = nowMs + (Number.isFinite(alert.serverClockOffsetMs) ? alert.serverClockOffsetMs : 0);
  const ageMs = Math.max(0, estimatedServerNow - alert.createdAtMs);
  const seconds = Math.floor(ageMs / 1_000);
  if (seconds < 5) return 'Just now';
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ago`;
}

export function formatAlertClockTime(createdAtIso: string): string {
  const parsed = Date.parse(createdAtIso);
  if (!Number.isFinite(parsed)) return '';
  return new Date(parsed).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function createAlertClientRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  // RFC 4122 v4 fallback for environments without crypto.randomUUID.
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (char) => {
    const rand = Math.floor(Math.random() * 16);
    const value = char === 'x' ? rand : (rand & 0x3) | 0x8;
    return value.toString(16);
  });
}

export function getAlertRemainingCooldownMs(
  lastSentAtMsByKind: Partial<Record<GroupRideAlertKind, number>>,
  kind: GroupRideAlertKind,
  nowMs: number = Date.now()
): number {
  const lastSent = lastSentAtMsByKind[kind];
  if (!lastSent || !Number.isFinite(lastSent)) return 0;
  return Math.max(0, GROUP_RIDE_ALERT_COOLDOWN_MS[kind] - (nowMs - lastSent));
}
