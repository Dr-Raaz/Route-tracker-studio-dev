import type { LiveLocation } from '../../services/locationSharing/locationSharingService';

export type SharedMapFitDecision =
  | { kind: 'none' }
  | { kind: 'single'; center: [number, number]; zoom: number }
  | { kind: 'bounds'; bounds: [[number, number], [number, number]] };

export function distanceBetweenCoordsMeters(
  aLat: number,
  aLng: number,
  bLat: number,
  bLng: number
): number {
  const radians = (value: number) => (value * Math.PI) / 180;
  const dLat = radians(bLat - aLat);
  const dLng = radians(bLng - aLng);
  const value =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(radians(aLat)) * Math.cos(radians(bLat)) * Math.sin(dLng / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(value), Math.sqrt(1 - value));
}

export function isValidCoordinatePair(latitude: number, longitude: number): boolean {
  return (
    Number.isFinite(latitude) &&
    Number.isFinite(longitude) &&
    latitude >= -90 &&
    latitude <= 90 &&
    longitude >= -180 &&
    longitude <= 180
  );
}

/**
 * Computes a safe camera target for 1 or more valid shared locations, collapsing
 * degenerate near-identical bounds onto a centered zoom instead of a zero-area box.
 */
export function computeSharedMapBounds(
  locations: readonly Pick<LiveLocation, 'latitude' | 'longitude'>[]
): SharedMapFitDecision {
  const valid = locations.filter((item) => isValidCoordinatePair(item.latitude, item.longitude));
  if (valid.length === 0) {
    return { kind: 'none' };
  }
  if (valid.length === 1) {
    return {
      kind: 'single',
      center: [valid[0].longitude, valid[0].latitude],
      zoom: 15,
    };
  }

  let minLng = Number.POSITIVE_INFINITY;
  let maxLng = Number.NEGATIVE_INFINITY;
  let minLat = Number.POSITIVE_INFINITY;
  let maxLat = Number.NEGATIVE_INFINITY;
  for (const item of valid) {
    if (item.longitude < minLng) minLng = item.longitude;
    if (item.longitude > maxLng) maxLng = item.longitude;
    if (item.latitude < minLat) minLat = item.latitude;
    if (item.latitude > maxLat) maxLat = item.latitude;
  }

  if (Math.abs(maxLng - minLng) < 1e-5 && Math.abs(maxLat - minLat) < 1e-5) {
    return {
      kind: 'single',
      center: [(minLng + maxLng) / 2, (minLat + maxLat) / 2],
      zoom: 15,
    };
  }

  return {
    kind: 'bounds',
    bounds: [
      [minLng, minLat],
      [maxLng, maxLat],
    ],
  };
}

/**
 * Fits the map automatically when the first participant appears AND re-fits once
 * when the second participant joins, unless the user has manually panned/zoomed.
 */
export function decideSharedMapAutoFit(params: {
  previousFittedCount: number;
  locations: readonly Pick<LiveLocation, 'latitude' | 'longitude'>[];
  userInteracted: boolean;
}): { decision: SharedMapFitDecision; nextFittedCount: number } {
  const validCount = params.locations.filter((item) =>
    isValidCoordinatePair(item.latitude, item.longitude)
  ).length;
  if (validCount === 0 || params.userInteracted || validCount <= params.previousFittedCount) {
    return {
      decision: { kind: 'none' },
      nextFittedCount: params.previousFittedCount,
    };
  }
  return {
    decision: computeSharedMapBounds(params.locations),
    nextFittedCount: validCount,
  };
}

/**
 * Applies slight horizontal screen-space separation when both participants are
 * practically co-located (<15m) so neither pin/label obscures the other.
 */
export function computeOverlappingMarkerOffsets(
  ownLocation: Pick<LiveLocation, 'latitude' | 'longitude'> | undefined,
  peerLocation: Pick<LiveLocation, 'latitude' | 'longitude'> | undefined
): { own: [number, number]; peer: [number, number] } {
  if (
    !ownLocation ||
    !peerLocation ||
    !isValidCoordinatePair(ownLocation.latitude, ownLocation.longitude) ||
    !isValidCoordinatePair(peerLocation.latitude, peerLocation.longitude)
  ) {
    return { own: [0, 0], peer: [0, 0] };
  }

  const separationMeters = distanceBetweenCoordsMeters(
    ownLocation.latitude,
    ownLocation.longitude,
    peerLocation.latitude,
    peerLocation.longitude
  );

  if (separationMeters < 15) {
    return { own: [-22, 0], peer: [22, 0] };
  }
  return { own: [0, 0], peer: [0, 0] };
}

/** Returns true only when a shared participant's numeric coordinates changed. */
export function hasSharedMarkerCoordinateChanged(
  previous: Pick<LiveLocation, 'latitude' | 'longitude'> | undefined,
  next: Pick<LiveLocation, 'latitude' | 'longitude'> | undefined
): boolean {
  if (!previous || !next) return Boolean(previous) !== Boolean(next);
  return previous.latitude !== next.latitude || previous.longitude !== next.longitude;
}

/** Compares a MapLibre marker's current pixel offset with the next offset. */
export function hasSharedMarkerOffsetChanged(
  previous: { x: number; y: number },
  next: readonly [number, number]
): boolean {
  return previous.x !== next[0] || previous.y !== next[1];
}
