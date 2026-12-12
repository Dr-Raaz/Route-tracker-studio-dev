/**
 * Pure formatting and adaptive refresh scheduling helpers for live-location
 * freshness labels in SharedLocationMap.
 */
export interface LocationFreshnessOptions {
  isOffline?: boolean;
  hasUploadError?: boolean;
  hasFetchError?: boolean;
}

export function formatLocationFreshnessLabel(
  timestamp: string,
  nowMs = Date.now(),
  options: LocationFreshnessOptions = {}
): string {
  const time = Date.parse(timestamp);
  if (!Number.isFinite(time)) return 'Time unavailable';

  const seconds = Math.max(0, Math.floor((nowMs - time) / 1000));
  if (seconds >= 20) {
    let elapsed: string;
    if (seconds < 60) {
      elapsed = `${seconds}s`;
    } else if (seconds < 3600) {
      elapsed = `${Math.floor(seconds / 60)}m`;
    } else {
      elapsed = `${Math.floor(seconds / 3600)}h`;
    }
    if (options.isOffline) {
      return `Offline · last seen ${elapsed} ago`;
    }
    if (options.hasUploadError) {
      return `Upload failed · last seen ${elapsed} ago`;
    }
    if (options.hasFetchError) {
      return `Connection issue · last seen ${elapsed} ago`;
    }
    return `GPS signal lost · last seen ${elapsed} ago`;
  }

  if (seconds < 10) return 'Updated just now';
  return `Updated ${seconds}s ago`;
}

/**
 * Computes milliseconds until the freshness label next needs a refresh, or null
 * if the timestamp cannot be parsed. Updates every second under 60s, then slows
 * to boundary/15s checks once elapsed >= 60s.
 */
export function getLocationFreshnessRefreshDelayMs(
  timestamp: string,
  nowMs = Date.now()
): number | null {
  const time = Date.parse(timestamp);
  if (!Number.isFinite(time)) return null;

  const elapsedMs = Math.max(0, nowMs - time);
  if (elapsedMs < 60_000) {
    const remainder = elapsedMs % 1000;
    return Math.max(250, 1000 - remainder);
  }

  const nextMinuteRemainder = 60_000 - (elapsedMs % 60_000);
  return Math.min(15_000, Math.max(1000, nextMinuteRemainder));
}
