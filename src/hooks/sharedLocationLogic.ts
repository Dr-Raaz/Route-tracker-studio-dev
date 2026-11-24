import type { GpsSample } from '../types/gps';
import { clampFutureToleranceSample, validateLiveGpsSample } from '../utils/liveGpsValidation';

export const LIVE_LOCATION_PUBLISH_INTERVAL_MS = 5000;
export const LIVE_LOCATION_VIEWER_POLL_INTERVAL_MS = 4000;

export interface PublishSampleTrackerState {
  lastPublishedAt: number;
  lastPublishedSampleTimestamp: number;
  seenAheadTimestamps: Set<number>;
}

export type PublishSampleDecision =
  | { kind: 'publish'; normalizedSample: GpsSample; capturedAtIso: string }
  | { kind: 'invalid'; error: string }
  | { kind: 'drop'; reason: 'duplicate_ahead' | 'non_monotonic' | 'throttled' };

export function createPublishSampleTrackerState(): PublishSampleTrackerState {
  return {
    lastPublishedAt: 0,
    lastPublishedSampleTimestamp: 0,
    seenAheadTimestamps: new Set<number>(),
  };
}

/**
 * Validates, deduplicates, future-clamps, monotonically orders, and rate-limits
 * an outgoing live location GPS sample without mutating prior tracker state.
 */
export function evaluatePublishSample(
  state: PublishSampleTrackerState,
  sample: GpsSample,
  now = Date.now()
): PublishSampleDecision {
  const validationError = validateLiveGpsSample(sample, now);
  if (validationError) {
    return { kind: 'invalid', error: validationError };
  }

  if (state.seenAheadTimestamps.has(sample.timestamp)) {
    return { kind: 'drop', reason: 'duplicate_ahead' };
  }

  const normalizedSample = clampFutureToleranceSample(sample, now);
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
