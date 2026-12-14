import type {
  GeoJsonFeatureCollection,
  GeoJsonPolygonGeometry,
} from '../../types/journey';
import {
  LIVE_GPS_FUTURE_TOLERANCE_MS,
  LIVE_GPS_MAX_ACCURACY_METERS,
  LIVE_GPS_MAX_AGE_MS,
} from '../../utils/liveGpsValidation';

export type AccuracyTier = 'good' | 'fair' | 'poor';
export type AccuracyParticipantRole = 'self' | 'own' | 'peer';

/**
 * Matches LIVE_GPS_MAX_ACCURACY_METERS and Android LocationSampleMapper.UNKNOWN_ACCURACY_METERS (9999)
 * exclusion: measurements strictly worse than 5,000 m or unknown sentinel are never drawn as valid fixes.
 */
export const MAX_VALID_ACCURACY_METERS = LIVE_GPS_MAX_ACCURACY_METERS;

/**
 * Visual safeguard capping enormous valid accuracies (e.g., kilometer-wide cell-tower fixes)
 * so the polygon does not flood the entire viewport while keeping underlying sample accuracy intact.
 */
export const MAX_DISPLAY_ACCURACY_METERS = 250;

/** Fixes older than 2 minutes without a fresh update are treated as stale and stop showing a live uncertainty ring. */
export const DEFAULT_ACCURACY_STALE_AGE_MS = LIVE_GPS_MAX_AGE_MS;

/** Matches live-GPS future clock-skew tolerance (+30 seconds). */
export const DEFAULT_ACCURACY_FUTURE_TOLERANCE_MS = LIVE_GPS_FUTURE_TOLERANCE_MS;

export interface AccuracyTierStyle {
  fillColor: string;
  strokeColor: string;
  fillOpacity: number;
  cappedFillOpacity: number;
  strokeOpacity: number;
  strokeWidth: number;
}

export const ACCURACY_TIER_STYLES: Record<AccuracyTier, AccuracyTierStyle> = {
  good: {
    fillColor: '#2563EB',
    strokeColor: '#3B82F6',
    fillOpacity: 0.10,
    cappedFillOpacity: 0.07,
    strokeOpacity: 0.40,
    strokeWidth: 1.25,
  },
  fair: {
    fillColor: '#0EA5E9',
    strokeColor: '#0284C7',
    fillOpacity: 0.15,
    cappedFillOpacity: 0.09,
    strokeOpacity: 0.52,
    strokeWidth: 1.5,
  },
  poor: {
    fillColor: '#D97706',
    strokeColor: '#F59E0B',
    fillOpacity: 0.12,
    cappedFillOpacity: 0.08,
    strokeOpacity: 0.62,
    strokeWidth: 1.75,
  },
};

export interface ResolveAccuracyCircleInput {
  latitude: number | null | undefined;
  longitude: number | null | undefined;
  accuracyMeters: number | null | undefined;
  timestampMs: number | null | undefined;
  nowMs?: number;
  maxAgeMs?: number;
  maxFutureToleranceMs?: number;
  isSignalLost?: boolean;
  isPaused?: boolean;
  status?: string | null;
  role?: AccuracyParticipantRole;
  userId?: string;
}

export interface ResolvedAccuracyCircleSpec {
  latitude: number;
  longitude: number;
  reportedAccuracyMeters: number;
  renderedRadiusMeters: number;
  isCapped: boolean;
  tier: AccuracyTier;
  role: AccuracyParticipantRole;
  userId?: string;
}

const SUPPRESSED_STATUSES = new Set(['stale', 'offline', 'paused', 'unavailable']);

export function classifyAccuracyTier(accuracyMeters: number): AccuracyTier {
  if (accuracyMeters <= 15) return 'good';
  if (accuracyMeters <= 45) return 'fair';
  return 'poor';
}

export function isValidAccuracyMeasurement(accuracyMeters: number | null | undefined): accuracyMeters is number {
  return (
    typeof accuracyMeters === 'number' &&
    Number.isFinite(accuracyMeters) &&
    accuracyMeters > 0 &&
    accuracyMeters <= MAX_VALID_ACCURACY_METERS
  );
}

/**
 * Pure resolution of a GPS accuracy visualization spec from authoritative fix state.
 * Requires a valid, finite, positive timestamp within the accepted freshness window
 * and never mutates raw accuracy or coordinates.
 */
export function resolveAccuracyCircleSpec(
  input: ResolveAccuracyCircleInput
): ResolvedAccuracyCircleSpec | null {
  if (input.isSignalLost || input.isPaused) {
    return null;
  }
  if (typeof input.status === 'string' && SUPPRESSED_STATUSES.has(input.status.toLowerCase())) {
    return null;
  }

  const lat = input.latitude;
  const lng = input.longitude;
  if (
    typeof lat !== 'number' ||
    typeof lng !== 'number' ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    lat < -90 ||
    lat > 90 ||
    lng < -180 ||
    lng > 180
  ) {
    return null;
  }

  if (!isValidAccuracyMeasurement(input.accuracyMeters)) {
    return null;
  }

  if (
    typeof input.timestampMs !== 'number' ||
    !Number.isFinite(input.timestampMs) ||
    input.timestampMs <= 0
  ) {
    return null;
  }

  const nowMs = input.nowMs ?? Date.now();
  const maxAgeMs = input.maxAgeMs ?? DEFAULT_ACCURACY_STALE_AGE_MS;
  const maxFutureToleranceMs =
    input.maxFutureToleranceMs ?? DEFAULT_ACCURACY_FUTURE_TOLERANCE_MS;
  const ageMs = nowMs - input.timestampMs;
  if (ageMs > maxAgeMs || ageMs < -maxFutureToleranceMs) {
    return null;
  }

  const reportedAccuracyMeters = input.accuracyMeters;
  const isCapped = reportedAccuracyMeters > MAX_DISPLAY_ACCURACY_METERS;
  const renderedRadiusMeters = isCapped ? MAX_DISPLAY_ACCURACY_METERS : reportedAccuracyMeters;

  return {
    latitude: lat,
    longitude: lng,
    reportedAccuracyMeters,
    renderedRadiusMeters,
    isCapped,
    tier: classifyAccuracyTier(reportedAccuracyMeters),
    role: input.role ?? 'self',
    ...(input.userId ? { userId: input.userId } : {}),
  };
}

export function createAccuracyCircleFeature(
  spec: ResolvedAccuracyCircleSpec,
  steps = 40
) {
  const latRad = (spec.latitude * Math.PI) / 180;
  const metersPerDegLat = 111132.954;
  const metersPerDegLng = 111132.954 * Math.max(0.1, Math.cos(latRad));

  const ring: [number, number][] = [];
  for (let i = 0; i <= steps; i++) {
    const angle = (i / steps) * Math.PI * 2;
    const dx = Math.cos(angle) * spec.renderedRadiusMeters;
    const dy = Math.sin(angle) * spec.renderedRadiusMeters;
    ring.push([
      spec.longitude + dx / metersPerDegLng,
      spec.latitude + dy / metersPerDegLat,
    ]);
  }

  return {
    type: 'Feature' as const,
    properties: {
      tier: spec.tier,
      reportedAccuracyMeters: spec.reportedAccuracyMeters,
      renderedRadiusMeters: spec.renderedRadiusMeters,
      isCapped: spec.isCapped,
      role: spec.role,
      userId: spec.userId ?? '',
    },
    geometry: {
      type: 'Polygon' as const,
      coordinates: [ring],
    },
  };
}

export function createAccuracyCirclesFeatureCollection(
  specs: readonly (ResolvedAccuracyCircleSpec | null | undefined)[],
  steps = 40
): GeoJsonFeatureCollection<GeoJsonPolygonGeometry> {
  const features = specs
    .filter((spec): spec is ResolvedAccuracyCircleSpec => Boolean(spec))
    .map((spec) => createAccuracyCircleFeature(spec, steps));

  return {
    type: 'FeatureCollection',
    features,
  };
}

/**
 * Produces a stable dirty-check key so unchanged authoritative state and cleared states
 * do not rebuild or upload identical GeoJSON accuracy polygons redundantly.
 */
export function computeAccuracyCircleRenderKey(
  specs: readonly (ResolvedAccuracyCircleSpec | null | undefined)[]
): string {
  const active = specs.filter((spec): spec is ResolvedAccuracyCircleSpec => Boolean(spec));
  if (active.length === 0) return 'empty';
  return active
    .map(
      (spec) =>
        `${spec.role}:${spec.userId ?? ''}:${spec.latitude.toFixed(6)},${spec.longitude.toFixed(6)}:${spec.renderedRadiusMeters.toFixed(1)}:${spec.tier}:${spec.isCapped ? 1 : 0}`
    )
    .join('|');
}

export interface GeoJsonPolygonSourceLike {
  setData(data: GeoJsonFeatureCollection<GeoJsonPolygonGeometry>): void;
}

export function reconcileAccuracyCircleSource(params: {
  source: GeoJsonPolygonSourceLike | undefined;
  previousRenderKey: string;
  specs: readonly (ResolvedAccuracyCircleSpec | null | undefined)[];
}): { nextRenderKey: string; updated: boolean } {
  if (!params.source) {
    return { nextRenderKey: params.previousRenderKey, updated: false };
  }
  const nextRenderKey = computeAccuracyCircleRenderKey(params.specs);
  if (nextRenderKey === params.previousRenderKey) {
    return { nextRenderKey, updated: false };
  }
  params.source.setData(createAccuracyCirclesFeatureCollection(params.specs));
  return { nextRenderKey, updated: true };
}

export function resolveJourneyAccuracyCircleSpec(params: {
  mode: 'live' | 'details' | 'playback';
  coordinate: { latitude: number; longitude: number } | null | undefined;
  accuracyMeters: number | null | undefined;
  timestampMs: number | null | undefined;
  isSignalLost?: boolean;
  nowMs?: number;
  maxAgeMs?: number;
  maxFutureToleranceMs?: number;
}): ResolvedAccuracyCircleSpec | null {
  if (params.mode !== 'live' || !params.coordinate) {
    return null;
  }
  return resolveAccuracyCircleSpec({
    latitude: params.coordinate.latitude,
    longitude: params.coordinate.longitude,
    accuracyMeters: params.accuracyMeters,
    timestampMs: params.timestampMs,
    nowMs: params.nowMs,
    maxAgeMs: params.maxAgeMs,
    maxFutureToleranceMs: params.maxFutureToleranceMs,
    isSignalLost: params.isSignalLost,
    role: 'self',
  });
}

export const ACCURACY_FILL_PAINT = {
  'fill-color': [
    'match',
    ['get', 'tier'],
    'poor',
    ACCURACY_TIER_STYLES.poor.fillColor,
    'fair',
    ACCURACY_TIER_STYLES.fair.fillColor,
    ACCURACY_TIER_STYLES.good.fillColor,
  ] as unknown as string,
  'fill-opacity': [
    'case',
    ['boolean', ['get', 'isCapped'], false],
    [
      'match',
      ['get', 'tier'],
      'poor',
      ACCURACY_TIER_STYLES.poor.cappedFillOpacity,
      'fair',
      ACCURACY_TIER_STYLES.fair.cappedFillOpacity,
      ACCURACY_TIER_STYLES.good.cappedFillOpacity,
    ],
    [
      'match',
      ['get', 'tier'],
      'poor',
      ACCURACY_TIER_STYLES.poor.fillOpacity,
      'fair',
      ACCURACY_TIER_STYLES.fair.fillOpacity,
      ACCURACY_TIER_STYLES.good.fillOpacity,
    ],
  ] as unknown as number,
};

export const ACCURACY_STROKE_PAINT = {
  'line-color': [
    'match',
    ['get', 'tier'],
    'poor',
    ACCURACY_TIER_STYLES.poor.strokeColor,
    'fair',
    ACCURACY_TIER_STYLES.fair.strokeColor,
    ACCURACY_TIER_STYLES.good.strokeColor,
  ] as unknown as string,
  'line-width': [
    'match',
    ['get', 'tier'],
    'poor',
    ACCURACY_TIER_STYLES.poor.strokeWidth,
    'fair',
    ACCURACY_TIER_STYLES.fair.strokeWidth,
    ACCURACY_TIER_STYLES.good.strokeWidth,
  ] as unknown as number,
  'line-opacity': [
    'match',
    ['get', 'tier'],
    'poor',
    ACCURACY_TIER_STYLES.poor.strokeOpacity,
    'fair',
    ACCURACY_TIER_STYLES.fair.strokeOpacity,
    ACCURACY_TIER_STYLES.good.strokeOpacity,
  ] as unknown as number,
};

export interface SharedAccuracyParticipantInput {
  userId: string;
  isOwn: boolean;
  latitude: number;
  longitude: number;
  accuracyMeters: number | null | undefined;
  timestampMs: number | null | undefined;
  isPaused?: boolean;
  status?: string | null;
}

/**
 * Resolves independent accuracy circles strictly anchored at each participant's
 * authoritative GPS measurement coordinates (never interpolated display frames).
 */
export function resolveSharedParticipantAccuracyCircles(params: {
  participants: readonly SharedAccuracyParticipantInput[];
  nowMs?: number;
  maxAgeMs?: number;
  maxFutureToleranceMs?: number;
}): ResolvedAccuracyCircleSpec[] {
  const nowMs = params.nowMs ?? Date.now();
  const specs: ResolvedAccuracyCircleSpec[] = [];
  for (const participant of params.participants) {
    const spec = resolveAccuracyCircleSpec({
      latitude: participant.latitude,
      longitude: participant.longitude,
      accuracyMeters: participant.accuracyMeters,
      timestampMs: participant.timestampMs,
      nowMs,
      maxAgeMs: params.maxAgeMs,
      maxFutureToleranceMs: params.maxFutureToleranceMs,
      isPaused: participant.isPaused,
      status: participant.status,
      role: participant.isOwn ? 'own' : 'peer',
      userId: participant.userId,
    });
    if (spec) {
      specs.push(spec);
    }
  }
  return specs;
}
