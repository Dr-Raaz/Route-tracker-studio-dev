import type { GpsSample } from '../../types/gps';
import { haversineDistanceMeters } from '../../utils/geo';
import {
  clampFutureToleranceSample,
  LIVE_GPS_MAX_ACCURACY_METERS,
  validateLiveGpsSample,
} from '../../utils/liveGpsValidation';

/**
 * Group Ride live publishing cadence & movement thresholds:
 * - While moving (>= 4m): publish at most every 4 seconds.
 * - While stationary (< 4m): send a heartbeat every 15 seconds so peers keep
 *   seeing the rider as live without unnecessary write amplification.
 */
export const GROUP_RIDE_PUBLISH_INTERVAL_MS = 4_000;
export const GROUP_RIDE_MIN_MOVEMENT_METERS = 4;
export const GROUP_RIDE_HEARTBEAT_INTERVAL_MS = 15_000;
export const GROUP_RIDE_MAX_SPEED_MPS = 200;

/**
 * Freshness policy (aligned with markerMotion staleTimeoutMs = 30_000):
 * - 'live': latest valid fix is <= 30s old (after server clock-skew adjustment).
 * - 'stale': latest valid fix is > 30s old. Remains visible on the map with
 *   dimmed/stale styling so riders never silently disappear due to brief dead zones.
 * - 'unavailable': no valid fix has been received for this participant yet.
 */
export const GROUP_RIDE_STALE_THRESHOLD_MS = 30_000;

/** How often the UI refreshes relative freshness labels ("12s ago", "Stale"). */
export const GROUP_RIDE_FRESHNESS_TICK_MS = 5_000;

export type GroupRideLocationFreshness = 'live' | 'stale' | 'unavailable';

export interface GroupRideParticipantLocation {
  rideId: string;
  userId: string;
  latitude: number;
  longitude: number;
  accuracyMeters: number | null;
  headingDegrees: number | null;
  speedMps: number | null;
  capturedAtIso: string;
  capturedAtMs: number;
  updatedAtIso: string;
  updatedAtMs: number;
  /** Offset (serverMs - localMs) captured when the row arrived, for skew-safe age display. */
  serverClockOffsetMs: number;
}

export interface GroupRideRawLocationRow {
  ride_id?: string | null;
  user_id?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  accuracy_m?: number | null;
  heading?: number | null;
  speed?: number | null;
  captured_at?: string | null;
  updated_at?: string | null;
  server_now?: string | null;
}

export interface GroupRidePublishState {
  lastPublishedAtMs: number;
  lastPublishedCapturedMs: number;
  lastLatitude: number;
  lastLongitude: number;
}

export type GroupRidePublishDecision =
  | {
      shouldPublish: true;
      clampedSample: GpsSample;
      reason: 'initial' | 'moved' | 'heartbeat';
    }
  | {
      shouldPublish: false;
      reason: 'invalid' | 'out_of_order' | 'throttled' | 'stationary_cooldown';
      detail: string;
    };

function parseFiniteNumber(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return value;
}

function parseTimestampMs(iso: unknown): number | null {
  if (typeof iso !== 'string' || iso.trim().length === 0) return null;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Validates and normalizes an incoming server or Realtime location payload.
 * Rejects non-finite values, out-of-range coordinates, invalid accuracy/speed/heading,
 * bad timestamps, or payloads belonging to a different ride.
 */
export function validateAndNormalizeGroupRideLocation(
  raw: GroupRideRawLocationRow | null | undefined,
  expectedRideId: string,
  localReceivedAtMs: number = Date.now()
): GroupRideParticipantLocation | null {
  if (!raw || typeof raw !== 'object') return null;

  const trimmedExpectedRideId = expectedRideId.trim();
  if (!trimmedExpectedRideId) return null;

  const rawRideId = typeof raw.ride_id === 'string' ? raw.ride_id.trim() : '';
  if (rawRideId && rawRideId !== trimmedExpectedRideId) {
    return null;
  }

  const userId = typeof raw.user_id === 'string' ? raw.user_id.trim() : '';
  if (!userId) return null;

  const latitude = parseFiniteNumber(raw.latitude);
  const longitude = parseFiniteNumber(raw.longitude);
  if (
    latitude === null ||
    latitude < -90 ||
    latitude > 90 ||
    longitude === null ||
    longitude < -180 ||
    longitude > 180
  ) {
    return null;
  }

  const rawAccuracy = raw.accuracy_m;
  let accuracyMeters: number | null = null;
  if (rawAccuracy !== null && rawAccuracy !== undefined) {
    const parsedAcc = parseFiniteNumber(rawAccuracy);
    if (parsedAcc === null || parsedAcc < 0 || parsedAcc > LIVE_GPS_MAX_ACCURACY_METERS) {
      return null;
    }
    accuracyMeters = parsedAcc;
  }

  const rawHeading = raw.heading;
  let headingDegrees: number | null = null;
  if (rawHeading !== null && rawHeading !== undefined) {
    const parsedHeading = parseFiniteNumber(rawHeading);
    if (parsedHeading === null || parsedHeading < 0 || parsedHeading > 360) {
      return null;
    }
    headingDegrees = parsedHeading;
  }

  const rawSpeed = raw.speed;
  let speedMps: number | null = null;
  if (rawSpeed !== null && rawSpeed !== undefined) {
    const parsedSpeed = parseFiniteNumber(rawSpeed);
    if (parsedSpeed === null || parsedSpeed < 0 || parsedSpeed > GROUP_RIDE_MAX_SPEED_MPS) {
      return null;
    }
    speedMps = parsedSpeed;
  }

  const capturedAtMs = parseTimestampMs(raw.captured_at);
  if (capturedAtMs === null) return null;

  const updatedAtMs = parseTimestampMs(raw.updated_at) ?? capturedAtMs;
  const serverNowMs = parseTimestampMs(raw.server_now);
  const serverClockOffsetMs =
    serverNowMs !== null && Number.isFinite(localReceivedAtMs)
      ? serverNowMs - localReceivedAtMs
      : 0;

  return {
    rideId: trimmedExpectedRideId,
    userId,
    latitude,
    longitude,
    accuracyMeters,
    headingDegrees,
    speedMps,
    capturedAtIso: new Date(capturedAtMs).toISOString(),
    capturedAtMs,
    updatedAtIso: new Date(updatedAtMs).toISOString(),
    updatedAtMs,
    serverClockOffsetMs,
  };
}

/**
 * Race-safe monotonic merge of participant locations.
 * - Older `capturedAtMs` NEVER overwrites a newer fix for the same user in the same ride.
 * - Equal `capturedAtMs` prefers the newer `updatedAtMs` (idempotent for duplicates).
 * - Rejects entries belonging to a different rideId.
 */
export function mergeGroupRideLocations(
  existing: Readonly<Record<string, GroupRideParticipantLocation>>,
  incoming: readonly GroupRideParticipantLocation[],
  expectedRideId: string
): {
  next: Record<string, GroupRideParticipantLocation>;
  changed: boolean;
} {
  let changed = false;
  let next: Record<string, GroupRideParticipantLocation> | null = null;

  for (const candidate of incoming) {
    if (!candidate || candidate.rideId !== expectedRideId || !candidate.userId) {
      continue;
    }
    const current = (next ?? existing)[candidate.userId];
    if (current) {
      if (candidate.capturedAtMs < current.capturedAtMs) {
        continue;
      }
      if (
        candidate.capturedAtMs === current.capturedAtMs &&
        candidate.updatedAtMs <= current.updatedAtMs &&
        candidate.latitude === current.latitude &&
        candidate.longitude === current.longitude &&
        candidate.headingDegrees === current.headingDegrees &&
        candidate.speedMps === current.speedMps &&
        candidate.accuracyMeters === current.accuracyMeters
      ) {
        continue;
      }
    }
    if (!next) {
      next = { ...existing };
    }
    next[candidate.userId] = candidate;
    changed = true;
  }

  return {
    next: next ?? (existing as Record<string, GroupRideParticipantLocation>),
    changed,
  };
}

/**
 * Removes cached locations for users who are no longer active participants in the ride.
 * Keeps stale locations for active participants intact.
 */
export function pruneGroupRideLocations(
  existing: Readonly<Record<string, GroupRideParticipantLocation>>,
  activeParticipantIds: ReadonlySet<string>
): {
  next: Record<string, GroupRideParticipantLocation>;
  removedUserIds: string[];
} {
  const removedUserIds: string[] = [];
  let next: Record<string, GroupRideParticipantLocation> | null = null;

  for (const userId of Object.keys(existing)) {
    if (!activeParticipantIds.has(userId)) {
      if (!next) next = { ...existing };
      delete next[userId];
      removedUserIds.push(userId);
    }
  }

  return {
    next: next ?? (existing as Record<string, GroupRideParticipantLocation>),
    removedUserIds,
  };
}

/**
 * Evaluates whether a local GPS fix should be published remotely for an active Group Ride.
 * Reuses `validateLiveGpsSample` and applies monotonic, throttle, movement, and heartbeat rules.
 */
export function evaluateGroupRidePublishSample(
  sample: GpsSample,
  previous: GroupRidePublishState | null,
  nowMs: number = Date.now()
): GroupRidePublishDecision {
  const validationError = validateLiveGpsSample(sample, nowMs);
  if (validationError) {
    return { shouldPublish: false, reason: 'invalid', detail: validationError };
  }
  if (sample.speed !== null && sample.speed > GROUP_RIDE_MAX_SPEED_MPS) {
    return {
      shouldPublish: false,
      reason: 'invalid',
      detail: 'GPS returned an implausible speed measurement.',
    };
  }

  const clamped = clampFutureToleranceSample(sample, nowMs);

  if (!previous) {
    return { shouldPublish: true, clampedSample: clamped, reason: 'initial' };
  }

  if (clamped.timestamp <= previous.lastPublishedCapturedMs) {
    return {
      shouldPublish: false,
      reason: 'out_of_order',
      detail: 'Ignoring older or duplicate GPS timestamp.',
    };
  }

  const elapsedMs = nowMs - previous.lastPublishedAtMs;
  if (elapsedMs < GROUP_RIDE_PUBLISH_INTERVAL_MS) {
    return {
      shouldPublish: false,
      reason: 'throttled',
      detail: 'Waiting for minimum publish interval.',
    };
  }

  const movedMeters = haversineDistanceMeters(
    previous.lastLatitude,
    previous.lastLongitude,
    clamped.latitude,
    clamped.longitude
  );

  if (movedMeters >= GROUP_RIDE_MIN_MOVEMENT_METERS) {
    return { shouldPublish: true, clampedSample: clamped, reason: 'moved' };
  }

  if (elapsedMs >= GROUP_RIDE_HEARTBEAT_INTERVAL_MS) {
    return { shouldPublish: true, clampedSample: clamped, reason: 'heartbeat' };
  }

  return {
    shouldPublish: false,
    reason: 'stationary_cooldown',
    detail: 'Rider has not moved significantly; waiting for heartbeat.',
  };
}

/**
 * Classifies freshness of a participant's latest location using server clock offset.
 */
export function classifyGroupRideLocationFreshness(
  location: GroupRideParticipantLocation | null | undefined,
  nowMs: number = Date.now(),
  staleThresholdMs: number = GROUP_RIDE_STALE_THRESHOLD_MS
): {
  freshness: GroupRideLocationFreshness;
  ageMs: number | null;
  label: string;
} {
  if (!location) {
    return { freshness: 'unavailable', ageMs: null, label: 'Waiting for GPS' };
  }

  const estimatedServerNow = nowMs + location.serverClockOffsetMs;
  const ageMs = Math.max(0, estimatedServerNow - location.capturedAtMs);
  const ageLabel = formatLocationAgeLabel(ageMs);

  if (ageMs > staleThresholdMs) {
    return {
      freshness: 'stale',
      ageMs,
      label: `Stale · ${ageLabel}`,
    };
  }

  return {
    freshness: 'live',
    ageMs,
    label: ageMs < 5_000 ? 'Live now' : `Live · ${ageLabel}`,
  };
}

export function formatLocationAgeLabel(ageMs: number): string {
  const safeSeconds = Math.max(0, Math.floor(ageMs / 1_000));
  if (safeSeconds < 5) return 'just now';
  if (safeSeconds < 60) return `${safeSeconds}s ago`;
  const minutes = Math.floor(safeSeconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ago`;
}

export function formatSpeedKmh(speedMps: number | null): string | null {
  if (speedMps === null || !Number.isFinite(speedMps) || speedMps < 0) return null;
  const kmh = speedMps * 3.6;
  return kmh < 1 ? '0 km/h' : `${Math.round(kmh)} km/h`;
}
