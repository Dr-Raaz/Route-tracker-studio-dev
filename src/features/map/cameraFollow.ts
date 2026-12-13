import { haversineDistanceMeters } from '../../utils/geo';

export interface CameraFollowDecisionInput {
  mode: 'live' | 'details' | 'playback';
  followCurrentPosition: boolean;
  hasAutoCentered: boolean;
  isUserInteracting: boolean;
  isProgrammaticAnimating: boolean;
  nowMs: number;
  gestureCooldownUntilMs: number;
  lastCameraUpdateMs: number;
  targetLat: number;
  targetLng: number;
  currentCenterLat: number;
  currentCenterLng: number;
  currentZoom: number;
}

export type CameraFollowAction =
  | { kind: 'none' }
  | { kind: 'initial_center'; center: [number, number]; zoom: number }
  | { kind: 'follow_jump'; center: [number, number] };

const EARTH_CIRCUMFERENCE_METERS = 40_075_016.686;
const TILE_SIZE_PX = 256;

export function metersPerPixelAtZoom(latitude: number, zoom: number): number {
  const safeLat = Math.max(-85, Math.min(85, latitude));
  const safeZoom = Math.max(0, Math.min(22, zoom));
  return (
    (EARTH_CIRCUMFERENCE_METERS * Math.cos((safeLat * Math.PI) / 180)) /
    (TILE_SIZE_PX * Math.pow(2, safeZoom))
  );
}

/**
 * Pure Layer-C camera follow policy for JourneyMap.
 * Avoids redundant 60Hz `jumpTo` calls on sub-pixel drift and protects active user
 * pan/zoom/rotate/pitch interactions as well as programmatic `recenter` easing.
 */
export function decideLiveCameraFollow(input: CameraFollowDecisionInput): CameraFollowAction {
  if (input.mode !== 'live' || !input.followCurrentPosition) {
    return { kind: 'none' };
  }

  if (!input.hasAutoCentered) {
    return {
      kind: 'initial_center',
      center: [input.targetLng, input.targetLat],
      zoom: 16,
    };
  }

  if (
    input.isUserInteracting ||
    input.isProgrammaticAnimating ||
    input.nowMs < input.gestureCooldownUntilMs
  ) {
    return { kind: 'none' };
  }

  // Throttle redundant sub-frame camera calls while preserving smooth ~60Hz motion
  if (input.lastCameraUpdateMs > 0 && input.nowMs - input.lastCameraUpdateMs < 14) {
    return { kind: 'none' };
  }

  const driftMeters = haversineDistanceMeters(
    input.currentCenterLat,
    input.currentCenterLng,
    input.targetLat,
    input.targetLng
  );
  const mPerPx = metersPerPixelAtZoom(input.targetLat, input.currentZoom);
  const driftPx = mPerPx > 0 ? driftMeters / mPerPx : driftMeters;

  // Deadzone prevents micro-jitter / redundant camera updates when center hasn't
  // shifted by a perceptible pixel delta (~1.25px and >= 0.4m).
  if (driftPx < 1.25 || driftMeters < 0.4) {
    return { kind: 'none' };
  }

  return {
    kind: 'follow_jump',
    center: [input.targetLng, input.targetLat],
  };
}
