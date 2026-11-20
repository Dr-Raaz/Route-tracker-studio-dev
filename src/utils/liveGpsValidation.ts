import type { GpsSample } from '../types/gps';

export const LIVE_GPS_MAX_AGE_MS = 120_000;
export const LIVE_GPS_FUTURE_TOLERANCE_MS = 30_000;
export const LIVE_GPS_MAX_ACCURACY_METERS = 5_000;

/** Returns a user-safe reason when a measurement must not be published. */
export function validateLiveGpsSample(sample: GpsSample, now = Date.now()): string | null {
  if (!sample || typeof sample !== 'object') return 'GPS did not provide a location measurement.';
  if (!Number.isFinite(sample.latitude) || sample.latitude < -90 || sample.latitude > 90 ||
      !Number.isFinite(sample.longitude) || sample.longitude < -180 || sample.longitude > 180) {
    return 'GPS returned invalid coordinates. Waiting for a valid position.';
  }
  if (!Number.isSafeInteger(sample.timestamp) || sample.timestamp <= 0) {
    return 'GPS returned an invalid measurement timestamp. Waiting for a fresh position.';
  }
  const ageMs = now - sample.timestamp;
  if (ageMs > LIVE_GPS_MAX_AGE_MS) {
    return 'GPS measurement is stale. Waiting for a fresh position before sharing.';
  }
  if (ageMs < -LIVE_GPS_FUTURE_TOLERANCE_MS) {
    return 'GPS measurement timestamp is ahead of device time. Check your device clock.';
  }
  if (!Number.isFinite(sample.accuracy) || sample.accuracy < 0) {
    return 'GPS accuracy is unavailable. Waiting for a reliable position.';
  }
  if (sample.accuracy > LIVE_GPS_MAX_ACCURACY_METERS) {
    return 'GPS signal is too weak to share reliably (accuracy worse than 5 km). Waiting for a better signal.';
  }
  if (sample.speed !== null && (!Number.isFinite(sample.speed) || sample.speed < 0)) {
    return 'GPS returned an invalid speed measurement.';
  }
  if (sample.heading !== null && (!Number.isFinite(sample.heading) || sample.heading < 0 || sample.heading > 360)) {
    return 'GPS returned an invalid heading measurement.';
  }
  return null;
}

/**
 * Clamps slightly future-dated timestamps within the permitted +30s tolerance
 * down to wall-clock `now`, preventing them from blocking subsequent real-time
 * samples while leaving normal (<= now) and invalid (> now + 30s) timestamps untouched.
 */
export function clampFutureToleranceSample(sample: GpsSample, now = Date.now()): GpsSample {
  if (
    !Number.isFinite(sample.timestamp) ||
    sample.timestamp <= now ||
    sample.timestamp > now + LIVE_GPS_FUTURE_TOLERANCE_MS
  ) {
    return sample;
  }
  return { ...sample, timestamp: now };
}
