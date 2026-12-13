import type { GpsSample } from '../types/gps';
import { computeBearingDegrees, haversineDistanceMeters } from '../utils/geo';
import { clampFutureToleranceSample, validateLiveGpsSample } from '../utils/liveGpsValidation';

export const LIVE_LOCATION_PUBLISH_INTERVAL_MS = 5000;
export const LIVE_LOCATION_VIEWER_POLL_INTERVAL_MS = 3000;
const LIVE_LOCATION_POST_ACTIVATION_WINDOW_MS = 15_000;
const LIVE_LOCATION_MAX_PLAUSIBLE_SPEED_MPS = 95;

export interface PublishSampleTrackerState {
  lastPublishedAt: number;
  lastPublishedSampleTimestamp: number;
  seenAheadTimestamps: Set<number>;
  lastPublishedSample?: GpsSample;
}

export interface EvaluatePublishSampleOptions {
  /**
   * Latest server `acceptedAt` timestamp across active unpaused sessions.
   * Ensures outgoing `captured_at` never fails the server's `>= accepted_at`
   * guard when the device clock is behind server time, while dropping old
   * pre-acceptance cached GPS fixes.
   */
  minAcceptedAtMs?: number;
  /**
   * Local wall-clock time when the active live-share watcher started.
   */
  watchActivatedAtMs?: number;
}

export type PublishSampleDecision =
  | { kind: 'publish'; normalizedSample: GpsSample; capturedAtIso: string }
  | { kind: 'invalid'; error: string }
  | {
      kind: 'drop';
      reason:
        | 'duplicate_ahead'
        | 'non_monotonic'
        | 'throttled'
        | 'pre_acceptance_cached'
        | 'kinematic_spike';
    };

export function createPublishSampleTrackerState(): PublishSampleTrackerState {
  return {
    lastPublishedAt: 0,
    lastPublishedSampleTimestamp: 0,
    seenAheadTimestamps: new Set<number>(),
    lastPublishedSample: undefined,
  };
}

export function computeMaxAcceptedAtMs(
  sessions: readonly { acceptedAt: string | null }[]
): number | undefined {
  let maxAcceptedAt: number | undefined;
  for (const session of sessions) {
    if (!session.acceptedAt) continue;
    const parsed = Date.parse(session.acceptedAt);
    if (Number.isFinite(parsed)) {
      maxAcceptedAt = maxAcceptedAt === undefined ? parsed : Math.max(maxAcceptedAt, parsed);
    }
  }
  return maxAcceptedAt;
}

/**
 * Validates, deduplicates, future-clamps, clock-aligns against `acceptedAt`,
 * monotonically orders, and rate-limits an outgoing live location GPS sample
 * without mutating prior tracker state.
 */
export function evaluatePublishSample(
  state: PublishSampleTrackerState,
  sample: GpsSample,
  now = Date.now(),
  options: EvaluatePublishSampleOptions = {}
): PublishSampleDecision {
  const validationError = validateLiveGpsSample(sample, now);
  if (validationError) {
    return { kind: 'invalid', error: validationError };
  }

  if (state.seenAheadTimestamps.has(sample.timestamp)) {
    return { kind: 'drop', reason: 'duplicate_ahead' };
  }

  let normalizedSample = clampFutureToleranceSample(sample, now);
  const { minAcceptedAtMs, watchActivatedAtMs } = options;

  if (
    minAcceptedAtMs !== undefined &&
    Number.isFinite(minAcceptedAtMs) &&
    normalizedSample.timestamp < minAcceptedAtMs
  ) {
    const activationFloor = (watchActivatedAtMs ?? now) - LIVE_LOCATION_POST_ACTIVATION_WINDOW_MS;
    const isStaleCachedPreWatchFix =
      normalizedSample.timestamp < activationFloor ||
      now - normalizedSample.timestamp > LIVE_LOCATION_POST_ACTIVATION_WINDOW_MS;

    if (isStaleCachedPreWatchFix) {
      return { kind: 'drop', reason: 'pre_acceptance_cached' };
    }

    const monotonicServerFloor =
      state.lastPublishedSampleTimestamp > 0 && state.lastPublishedAt > 0
        ? state.lastPublishedSampleTimestamp + Math.max(1, now - state.lastPublishedAt)
        : minAcceptedAtMs;

    normalizedSample = {
      ...normalizedSample,
      timestamp: Math.max(minAcceptedAtMs, monotonicServerFloor),
    };
  }

  if (
    state.lastPublishedSampleTimestamp > 0 &&
    normalizedSample.timestamp <= state.lastPublishedSampleTimestamp
  ) {
    return { kind: 'drop', reason: 'non_monotonic' };
  }

  if (
    state.lastPublishedAt > 0 &&
    now - state.lastPublishedAt < LIVE_LOCATION_PUBLISH_INTERVAL_MS
  ) {
    return { kind: 'drop', reason: 'throttled' };
  }

  const prevSample = state.lastPublishedSample;
  if (prevSample) {
    const distMeters = haversineDistanceMeters(
      prevSample.latitude,
      prevSample.longitude,
      normalizedSample.latitude,
      normalizedSample.longitude
    );
    const dtSeconds = Math.max(0.25, (normalizedSample.timestamp - prevSample.timestamp) / 1000);
    const impliedSpeedMps = distMeters / dtSeconds;
    const combinedUncertainty = Math.max(25, prevSample.accuracy + normalizedSample.accuracy);
    const recentFineDegradedSpike =
      prevSample.accuracy <= 50 &&
      dtSeconds <= 25 &&
      normalizedSample.accuracy > 150 &&
      distMeters > Math.max(60, combinedUncertainty * 1.1);
    const maxPlausibleDist = LIVE_LOCATION_MAX_PLAUSIBLE_SPEED_MPS * dtSeconds + combinedUncertainty * 1.25 + 40;
    if (recentFineDegradedSpike || distMeters > maxPlausibleDist) {
      return { kind: 'drop', reason: 'kinematic_spike' };
    }

    // Stabilize stationary/derived kinematics on the real GPS measurement without mutating lat/lng/timestamp
    const stationaryRadius = Math.min(22, Math.max(4, normalizedSample.accuracy * 0.8));
    const isStationary =
      distMeters < stationaryRadius &&
      (normalizedSample.speed === null || normalizedSample.speed < 0.65) &&
      impliedSpeedMps < 0.7;
    const derivedHeading =
      normalizedSample.heading !== null && Number.isFinite(normalizedSample.heading)
        ? ((normalizedSample.heading % 360) + 360) % 360
        : !isStationary && distMeters >= Math.max(4, normalizedSample.accuracy * 0.35)
          ? computeBearingDegrees(
              prevSample.latitude,
              prevSample.longitude,
              normalizedSample.latitude,
              normalizedSample.longitude
            )
          : prevSample.heading ?? null;

    normalizedSample = {
      ...normalizedSample,
      speed: isStationary ? 0 : (normalizedSample.speed ?? impliedSpeedMps),
      heading: isStationary ? (prevSample.heading ?? normalizedSample.heading) : derivedHeading,
    };
  }

  return {
    kind: 'publish',
    normalizedSample,
    capturedAtIso: new Date(normalizedSample.timestamp).toISOString(),
  };
}

/**
 * Records a successfully published live GPS sample so duplicate future-skewed
 * fixes are suppressed without blocking subsequent real-time fixes.
 */
export function recordPublishedSample(
  state: PublishSampleTrackerState,
  rawSample: GpsSample,
  normalizedSample: GpsSample,
  now = Date.now()
): void {
  state.lastPublishedAt = now;
  state.lastPublishedSampleTimestamp = normalizedSample.timestamp;
  state.lastPublishedSample = normalizedSample;
  if (rawSample.timestamp > now) {
    state.seenAheadTimestamps.add(rawSample.timestamp);
  }
  for (const ts of state.seenAheadTimestamps) {
    if (ts <= normalizedSample.timestamp) {
      state.seenAheadTimestamps.delete(ts);
    }
  }
}

export function shouldPollSharedLocationViewer(params: {
  refreshEnabled: boolean;
  isPageVisible: boolean;
  hasActiveSession: boolean;
}): boolean {
  return params.refreshEnabled && params.isPageVisible && params.hasActiveSession;
}

export function shouldPollPauseStates(params: {
  refreshEnabled: boolean;
  isPageVisible: boolean;
  publishableSessionCount: number;
}): boolean {
  return params.refreshEnabled && params.isPageVisible && params.publishableSessionCount > 0;
}

export function shouldPublishSharedLocation(params: {
  hasCurrentUser: boolean;
  unpausedSessionCount: number;
}): boolean {
  return params.hasCurrentUser && params.unpausedSessionCount > 0;
}

export type SharedLocationGpsStage =
  | 'idle'
  | 'acquiring'
  | 'active'
  | 'permission_denied'
  | 'location_services_disabled'
  | 'signal_unavailable';

export type SharedLocationPublishStage =
  | 'idle'
  | 'paused'
  | 'waiting_for_gps'
  | 'publishing'
  | 'succeeded'
  | 'failed';

export type SharedLocationRetrievalStage =
  | 'idle'
  | 'loading'
  | 'empty'
  | 'succeeded'
  | 'failed';

export interface SharedLocationStageError {
  message: string;
  diagnosticTag: string | null;
}

export interface SharedLocationDiagnostics {
  gpsStage: SharedLocationGpsStage;
  gpsError: SharedLocationStageError | null;
  publishStage: SharedLocationPublishStage;
  publishError: SharedLocationStageError | null;
  publishRetrying?: boolean;
  retrievalStage: SharedLocationRetrievalStage;
  retrievalError: SharedLocationStageError | null;
  pauseError: SharedLocationStageError | null;
  hasCompletedInitialRead: boolean;
}

export const INITIAL_SHARED_LOCATION_DIAGNOSTICS: SharedLocationDiagnostics = {
  gpsStage: 'idle',
  gpsError: null,
  publishStage: 'idle',
  publishError: null,
  publishRetrying: false,
  retrievalStage: 'idle',
  retrievalError: null,
  pauseError: null,
  hasCompletedInitialRead: false,
};

/**
 * Formats distinct stage failures into a single backward-compatible error summary
 * without letting a publishing/GPS error silently hide a coordinate retrieval or
 * pause-sync failure.
 */
export function composeSharedLocationErrorMessages(params: {
  gpsError: SharedLocationStageError | null;
  publishError: SharedLocationStageError | null;
  retrievalError: SharedLocationStageError | null;
  pauseError: SharedLocationStageError | null;
}): string | null {
  const ordered = [
    params.publishError,
    params.retrievalError,
    params.gpsError,
    params.pauseError,
  ];
  const seen = new Set<string>();
  const parts: string[] = [];

  for (const item of ordered) {
    if (!item?.message) continue;
    const formatted = item.diagnosticTag
      ? `${item.message} (${item.diagnosticTag})`
      : item.message;
    if (seen.has(formatted)) continue;
    seen.add(formatted);
    parts.push(formatted);
  }

  return parts.length > 0 ? parts.join(' ') : null;
}

export interface SharedLocationOverlayNotice {
  title: string;
  description: string;
  tone: 'loading' | 'waiting' | 'error';
  details: string[];
}

export function deriveSharedLocationOverlayNotice(params: {
  isLoading: boolean;
  isOwnLocationPaused: boolean;
  permissionStatus: string;
  diagnostics: SharedLocationDiagnostics;
}): SharedLocationOverlayNotice {
  const { isLoading, isOwnLocationPaused, permissionStatus, diagnostics } = params;
  const details: string[] = [];

  if (diagnostics.gpsError) {
    details.push(
      diagnostics.gpsError.diagnosticTag
        ? `Your GPS: ${diagnostics.gpsError.message} (${diagnostics.gpsError.diagnosticTag})`
        : `Your GPS: ${diagnostics.gpsError.message}`
    );
  }
  if (diagnostics.publishError) {
    details.push(
      diagnostics.publishError.diagnosticTag
        ? `Location upload: ${diagnostics.publishError.message} (${diagnostics.publishError.diagnosticTag})`
        : `Location upload: ${diagnostics.publishError.message}`
    );
  }
  if (diagnostics.retrievalError) {
    details.push(
      diagnostics.retrievalError.diagnosticTag
        ? `Location fetch: ${diagnostics.retrievalError.message} (${diagnostics.retrievalError.diagnosticTag})`
        : `Location fetch: ${diagnostics.retrievalError.message}`
    );
  }

  if (details.length > 0) {
    const primaryTitle = diagnostics.retrievalError
      ? 'Could not load shared locations'
      : diagnostics.publishError
        ? diagnostics.publishRetrying
          ? 'Retrying location upload'
          : 'Could not upload your location'
        : diagnostics.gpsStage === 'location_services_disabled'
          ? 'Location services are off'
          : diagnostics.gpsStage === 'permission_denied'
            ? 'Location permission needed'
            : 'GPS location unavailable';
    return {
      title: primaryTitle,
      description: details[0],
      tone: 'error',
      details,
    };
  }

  if (isLoading && !diagnostics.hasCompletedInitialRead) {
    return {
      title: 'Finding shared locations…',
      description: 'Acquiring GPS and checking active session coordinates.',
      tone: 'loading',
      details: [],
    };
  }

  if (permissionStatus === 'denied' || diagnostics.gpsStage === 'permission_denied') {
    return {
      title: 'Location permission needed',
      description: 'Allow location access in device or browser settings to share your position.',
      tone: 'error',
      details: [],
    };
  }

  if (diagnostics.gpsStage === 'location_services_disabled') {
    return {
      title: 'Location services are off',
      description: 'Enable device Location in system settings to share your live position.',
      tone: 'error',
      details: [],
    };
  }

  const ownStatusCopy = isOwnLocationPaused
    ? 'Your live updates are paused.'
    : diagnostics.publishStage === 'succeeded'
      ? 'Your location uploaded; waiting for your friend.'
      : diagnostics.gpsStage === 'active'
        ? 'GPS fix acquired; uploading your position…'
        : 'Acquiring your GPS fix…';

  const peerStatusCopy =
    diagnostics.retrievalStage === 'empty'
      ? 'Server returned no published coordinates for this session yet.'
      : 'Waiting for shared coordinates.';

  return {
    title: 'Waiting for locations',
    description: `${ownStatusCopy} ${peerStatusCopy}`,
    tone: 'waiting',
    details: [],
  };
}
