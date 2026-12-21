import type { FilteredRoutePoint } from '../../types/journey';
import type { DistanceUnit } from '../../types/settings';
import { formatDistance, formatDurationMs, formatSpeed } from '../../utils/format';

export type GroupRideRecordingCompleteness =
  | 'completed'
  | 'interrupted'
  | 'recording'
  | 'incomplete'
  | 'no_gps';

export type GroupRideBadgeTone = 'success' | 'warning' | 'info' | 'neutral';

export interface GroupRideCoordinatePoint {
  latitude: number;
  longitude: number;
}

export interface GroupRideHistorySampleInput {
  id: number;
  latitude: number;
  longitude: number;
  timestampMs: number;
  accuracyMeters: number | null;
  speedMps: number | null;
  headingDegrees: number | null;
}

export interface GroupRideHistoryRecordInput {
  rideId: string;
  status: 'recording' | 'completed' | 'interrupted';
  startedAtMs: number;
  endedAtMs: number | null;
  updatedAtMs: number;
  durationMs: number;
  distanceMeters: number;
  averageSpeedMps: number | null;
  maxSpeedMps: number | null;
  sampleCount: number;
  startLocation?: GroupRideCoordinatePoint | null;
  endLocation?: GroupRideCoordinatePoint | null;
}

export interface FilteredGroupRideSamplesResult {
  acceptedPoints: FilteredRoutePoint[];
  rawSampleCount: number;
  validSampleCount: number;
  excludedSampleCount: number;
  invalidCount: number;
  duplicateOrNonMonotonicCount: number;
  spikeCount: number;
}

export interface ComputedGroupRideHistoryStats {
  distanceMeters: number | null;
  durationMs: number | null;
  averageSpeedMps: number | null;
  maxSpeedMps: number | null;
  rawSampleCount: number;
  validSampleCount: number;
  excludedSampleCount: number;
  invalidCount: number;
  duplicateOrNonMonotonicCount: number;
  spikeCount: number;
  startLocation: GroupRideCoordinatePoint | null;
  endLocation: GroupRideCoordinatePoint | null;
  effectiveStartMs: number | null;
  effectiveEndMs: number | null;
  completeness: GroupRideRecordingCompleteness;
  isFinalized: boolean;
  hasPartialRoute: boolean;
}

export interface GroupRideRecordStatusClassification {
  completeness: GroupRideRecordingCompleteness;
  label: string;
  tone: GroupRideBadgeTone;
  isActivelyRecording: boolean;
  isRecoverableInterrupted: boolean;
}

export const KNOWN_ACCURACY_LIMIT_METERS = 5_000;
export const MAX_PLAUSIBLE_SPEED_MPS = 90;
const MAX_RECORDED_SPEED_MPS = 120;

export function isValidHistoryCoordinate(
  latitude: number | null | undefined,
  longitude: number | null | undefined
): boolean {
  return (
    typeof latitude === 'number' &&
    typeof longitude === 'number' &&
    Number.isFinite(latitude) &&
    Number.isFinite(longitude) &&
    latitude >= -90 &&
    latitude <= 90 &&
    longitude >= -180 &&
    longitude <= 180
  );
}

export function isValidTimestampMs(ts: number | null | undefined): ts is number {
  return typeof ts === 'number' && Number.isFinite(ts) && ts > 0;
}

export function haversineMeters(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number {
  const R = 6_371_000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const rLat1 = (lat1 * Math.PI) / 180;
  const rLat2 = (lat2 * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(rLat1) * Math.cos(rLat2) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return R * 2 * Math.asin(Math.min(1, Math.sqrt(a)));
}

function knownAccuracyOrNull(accuracyMeters: number | null | undefined): number | null {
  if (
    accuracyMeters === null ||
    accuracyMeters === undefined ||
    !Number.isFinite(accuracyMeters) ||
    accuracyMeters < 0 ||
    accuracyMeters >= KNOWN_ACCURACY_LIMIT_METERS
  ) {
    return null;
  }
  return accuracyMeters;
}

/**
 * Filters raw locally persisted Group Ride GPS samples into clean, monotonically ordered
 * route points without double-counting duplicate timestamps/coordinates or teleport spikes.
 * Never mutates or destroys the caller's raw samples array.
 */
export function deduplicateAndFilterGroupRideSamples(
  samples: readonly GroupRideHistorySampleInput[]
): FilteredGroupRideSamplesResult {
  if (samples.length === 0) {
    return {
      acceptedPoints: [],
      rawSampleCount: 0,
      validSampleCount: 0,
      excludedSampleCount: 0,
      invalidCount: 0,
      duplicateOrNonMonotonicCount: 0,
      spikeCount: 0,
    };
  }

  const ordered = [...samples].sort(
    (a, b) => a.timestampMs - b.timestampMs || a.id - b.id
  );
  const acceptedPoints: FilteredRoutePoint[] = [];
  let invalidCount = 0;
  let duplicateOrNonMonotonicCount = 0;
  let spikeCount = 0;

  for (let i = 0; i < ordered.length; i++) {
    const s = ordered[i];
    if (
      !isValidHistoryCoordinate(s.latitude, s.longitude) ||
      !isValidTimestampMs(s.timestampMs)
    ) {
      invalidCount += 1;
      continue;
    }

    const lastAccepted =
      acceptedPoints.length > 0 ? acceptedPoints[acceptedPoints.length - 1] : null;
    if (!lastAccepted) {
      acceptedPoints.push({
        rawIndex: i,
        cumulativeDistanceMeters: 0,
        sample: {
          latitude: s.latitude,
          longitude: s.longitude,
          timestamp: s.timestampMs,
          accuracy: s.accuracyMeters ?? -1,
          altitude: null,
          speed: s.speedMps ?? null,
          heading: s.headingDegrees ?? null,
        },
      });
      continue;
    }

    const dtMs = s.timestampMs - lastAccepted.sample.timestamp;
    if (dtMs <= 0) {
      duplicateOrNonMonotonicCount += 1;
      continue;
    }

    const seg = haversineMeters(
      lastAccepted.sample.latitude,
      lastAccepted.sample.longitude,
      s.latitude,
      s.longitude
    );
    if (!Number.isFinite(seg)) {
      invalidCount += 1;
      continue;
    }

    const dtSec = dtMs / 1000;
    const impliedSpeedMps = seg / dtSec;
    const prevAcc = knownAccuracyOrNull(lastAccepted.sample.accuracy);
    const currAcc = knownAccuracyOrNull(s.accuracyMeters);
    const combinedUncertainty =
      prevAcc !== null && currAcc !== null ? Math.max(25, prevAcc + currAcc) : 50;
    const isDegradedAccuracyHop =
      prevAcc !== null &&
      currAcc !== null &&
      prevAcc <= 25 &&
      currAcc > 120 &&
      seg > Math.max(80, currAcc * 1.5);
    const isHighUncertaintyHop =
      currAcc !== null &&
      currAcc > 150 &&
      seg > Math.max(50, combinedUncertainty * 1.5);
    const isSpeedSpike =
      impliedSpeedMps > MAX_PLAUSIBLE_SPEED_MPS && seg > combinedUncertainty + 35;

    if (isDegradedAccuracyHop || isHighUncertaintyHop || isSpeedSpike) {
      spikeCount += 1;
      continue;
    }

    acceptedPoints.push({
      rawIndex: i,
      cumulativeDistanceMeters: lastAccepted.cumulativeDistanceMeters + seg,
      sample: {
        latitude: s.latitude,
        longitude: s.longitude,
        timestamp: s.timestampMs,
        accuracy: s.accuracyMeters ?? -1,
        altitude: null,
        speed: s.speedMps ?? null,
        heading: s.headingDegrees ?? null,
      },
    });
  }

  const validSampleCount = acceptedPoints.length;
  return {
    acceptedPoints,
    rawSampleCount: samples.length,
    validSampleCount,
    excludedSampleCount: samples.length - validSampleCount,
    invalidCount,
    duplicateOrNonMonotonicCount,
    spikeCount,
  };
}

/**
 * Computes honest Group Ride statistics strictly from valid locally recorded GPS samples
 * and reliable lifecycle timestamps. Returns `null` for unavailable metrics instead of
 * fabricating `0`.
 */
export function computeGroupRideHistoryStats(params: {
  startedAtMs: number;
  endedAtMs: number | null;
  status: 'recording' | 'completed' | 'interrupted';
  isActivelyRecording?: boolean;
  samples: readonly GroupRideHistorySampleInput[];
}): ComputedGroupRideHistoryStats {
  const {
    startedAtMs,
    endedAtMs,
    status,
    isActivelyRecording = false,
    samples,
  } = params;

  const filtered = deduplicateAndFilterGroupRideSamples(samples);
  const { acceptedPoints, rawSampleCount, validSampleCount } = filtered;

  const firstSampleTs = validSampleCount > 0 ? acceptedPoints[0].sample.timestamp : null;
  const lastSampleTs =
    validSampleCount > 0 ? acceptedPoints[validSampleCount - 1].sample.timestamp : null;

  const validStart = isValidTimestampMs(startedAtMs) ? startedAtMs : null;
  const validEnd = isValidTimestampMs(endedAtMs) ? endedAtMs : null;

  const effectiveStartMs =
    validStart !== null && firstSampleTs !== null
      ? Math.min(validStart, firstSampleTs)
      : (validStart ?? firstSampleTs);

  let effectiveEndMs: number | null = null;
  if (validEnd !== null && lastSampleTs !== null) {
    effectiveEndMs = Math.max(validEnd, lastSampleTs);
  } else if (validEnd !== null) {
    effectiveEndMs = validEnd;
  } else if (validSampleCount >= 2 && lastSampleTs !== null) {
    effectiveEndMs = lastSampleTs;
  }

  const durationMs =
    effectiveStartMs !== null &&
    effectiveEndMs !== null &&
    effectiveEndMs >= effectiveStartMs
      ? effectiveEndMs - effectiveStartMs
      : null;

  const distanceMeters =
    validSampleCount >= 2
      ? acceptedPoints[validSampleCount - 1].cumulativeDistanceMeters
      : null;

  let maxSpeedMps: number | null = null;
  for (const pt of acceptedPoints) {
    const spd = pt.sample.speed;
    if (
      spd !== null &&
      Number.isFinite(spd) &&
      spd >= 0 &&
      spd <= MAX_RECORDED_SPEED_MPS
    ) {
      maxSpeedMps = maxSpeedMps === null ? spd : Math.max(maxSpeedMps, spd);
    }
  }

  const averageSpeedMps =
    distanceMeters !== null && durationMs !== null && durationMs > 0
      ? distanceMeters / (durationMs / 1000)
      : null;

  const startLocation =
    validSampleCount >= 1
      ? {
          latitude: acceptedPoints[0].sample.latitude,
          longitude: acceptedPoints[0].sample.longitude,
        }
      : null;

  const endLocation =
    validSampleCount >= 2
      ? {
          latitude: acceptedPoints[validSampleCount - 1].sample.latitude,
          longitude: acceptedPoints[validSampleCount - 1].sample.longitude,
        }
      : null;

  let completeness: GroupRideRecordingCompleteness;
  if (status === 'recording' && isActivelyRecording) {
    completeness = 'recording';
  } else if (status === 'interrupted' || (status === 'recording' && !isActivelyRecording)) {
    completeness = 'interrupted';
  } else if (validSampleCount === 0) {
    completeness = 'no_gps';
  } else if (
    validSampleCount === 1 ||
    (rawSampleCount >= 4 && validSampleCount < rawSampleCount * 0.5 && validSampleCount < 5)
  ) {
    completeness = 'incomplete';
  } else {
    completeness = 'completed';
  }

  return {
    distanceMeters,
    durationMs,
    averageSpeedMps,
    maxSpeedMps,
    rawSampleCount,
    validSampleCount,
    excludedSampleCount: filtered.excludedSampleCount,
    invalidCount: filtered.invalidCount,
    duplicateOrNonMonotonicCount: filtered.duplicateOrNonMonotonicCount,
    spikeCount: filtered.spikeCount,
    startLocation,
    endLocation,
    effectiveStartMs,
    effectiveEndMs,
    completeness,
    isFinalized: status === 'completed' || status === 'interrupted',
    hasPartialRoute:
      validSampleCount === 1 ||
      (completeness === 'interrupted' && validSampleCount >= 2),
  };
}

/**
 * Classifies a stored Group Ride record for Recent Rides and Details badges,
 * strictly separating currently active recording from orphaned/interrupted local records.
 */
export function classifyGroupRideRecordStatus(
  record: GroupRideHistoryRecordInput,
  activeRecordingRideId: string | null | undefined
): GroupRideRecordStatusClassification {
  const isActivelyRecording =
    record.status === 'recording' &&
    Boolean(activeRecordingRideId && activeRecordingRideId === record.rideId);

  if (isActivelyRecording) {
    return {
      completeness: 'recording',
      label: 'Recording locally',
      tone: 'info',
      isActivelyRecording: true,
      isRecoverableInterrupted: false,
    };
  }

  if (record.status === 'recording') {
    return {
      completeness: 'interrupted',
      label: 'Interrupted',
      tone: 'warning',
      isActivelyRecording: false,
      isRecoverableInterrupted: true,
    };
  }

  if (record.status === 'interrupted') {
    return {
      completeness: 'interrupted',
      label: 'Interrupted',
      tone: 'warning',
      isActivelyRecording: false,
      isRecoverableInterrupted: false,
    };
  }

  if (record.sampleCount <= 0) {
    return {
      completeness: 'no_gps',
      label: 'No GPS data',
      tone: 'neutral',
      isActivelyRecording: false,
      isRecoverableInterrupted: false,
    };
  }

  if (record.sampleCount === 1) {
    return {
      completeness: 'incomplete',
      label: 'Limited GPS',
      tone: 'warning',
      isActivelyRecording: false,
      isRecoverableInterrupted: false,
    };
  }

  return {
    completeness: 'completed',
    label: 'Completed',
    tone: 'success',
    isActivelyRecording: false,
    isRecoverableInterrupted: false,
  };
}

export function formatHistoryDistance(
  meters: number | null | undefined,
  unit: DistanceUnit
): string {
  if (meters === null || meters === undefined || !Number.isFinite(meters) || meters < 0) {
    return 'Unavailable';
  }
  return formatDistance(meters, unit);
}

export function formatHistoryDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) {
    return 'Unavailable';
  }
  return formatDurationMs(ms);
}

export function formatHistorySpeed(
  mps: number | null | undefined,
  unit: DistanceUnit
): string {
  if (mps === null || mps === undefined || !Number.isFinite(mps) || mps < 0) {
    return 'Unavailable';
  }
  return formatSpeed(mps, unit);
}

export function formatCoordinateLabel(
  coord: GroupRideCoordinatePoint | null | undefined
): string {
  if (!coord || !isValidHistoryCoordinate(coord.latitude, coord.longitude)) {
    return 'Unavailable';
  }
  return `${coord.latitude.toFixed(5)}, ${coord.longitude.toFixed(5)}`;
}

/**
 * Recognizes terminal Supabase/PostgREST errors indicating a ride has already ended,
 * been cancelled, does not exist, or the caller is no longer an active participant.
 * Used during end/leave flows so local tracking can finalize safely instead of stranding
 * the user on a dead live screen.
 */
export function isTerminalRideError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    if (typeof err === 'string') {
      const msg = err.toLowerCase();
      return (
        msg.includes('already completed') ||
        msg.includes('already cancelled') ||
        msg.includes('already ended') ||
        msg.includes('not an active participant') ||
        msg.includes('no longer a participant') ||
        msg.includes('ride not found') ||
        msg.includes('group ride not found')
      );
    }
    return false;
  }

  const record = err as { code?: unknown; message?: unknown; details?: unknown };
  const code = typeof record.code === 'string' ? record.code : '';
  const msg = `${typeof record.message === 'string' ? record.message : ''} ${
    typeof record.details === 'string' ? record.details : ''
  }`.toLowerCase();

  if (code === 'P0002') {
    return true;
  }
  if (
    code === 'P0001' &&
    (msg.includes('completed') ||
      msg.includes('cancelled') ||
      msg.includes('ended') ||
      msg.includes('not active') ||
      msg.includes('not found'))
  ) {
    return true;
  }
  if (
    code === '42501' &&
    (msg.includes('not an active participant') ||
      msg.includes('no longer a participant') ||
      msg.includes('left'))
  ) {
    return true;
  }

  return (
    msg.includes('already completed') ||
    msg.includes('already cancelled') ||
    msg.includes('already ended') ||
    msg.includes('ride has ended') ||
    msg.includes('not an active participant') ||
    msg.includes('no longer a participant') ||
    msg.includes('group ride not found')
  );
}
