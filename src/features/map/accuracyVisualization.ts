import type {
  GeoJsonFeatureCollection,
  GeoJsonPolygonGeometry,
} from '../../types/journey';

export type AccuracyTier = 'good' | 'fair' | 'poor';
export type AccuracyParticipantRole = 'self' | 'own' | 'peer';

/**
 * Matches LIVE_GPS_MAX_ACCURACY_METERS and Android LocationSampleMapper.UNKNOWN_ACCURACY_METERS (9999)
 * exclusion: measurements strictly worse than 5,000 m or unknown sentinel are never drawn as valid fixes.
 */
export const MAX_VALID_ACCURACY_METERS = 5_000;

/**
 * Visual safeguard capping enormous valid accuracies (e.g., kilometer-wide cell-tower fixes)
 * so the polygon does not flood the entire viewport while keeping underlying sample accuracy intact.
 */
export const MAX_DISPLAY_ACCURACY_METERS = 250;

/** Fixes older than 2 minutes without a fresh update are treated as stale and stop showing a live uncertainty ring. */
export const DEFAULT_ACCURACY_STALE_AGE_MS = 120_000;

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
  timestampMs?: number | null;
  nowMs?: number;
  maxAgeMs?: number;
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
 * Never mutates the caller's raw accuracy or coordinates.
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

  if (input.timestampMs !== null && input.timestampMs !== undefined) {
    if (!Number.isFinite(input.timestampMs) || input.timestampMs <= 0) {
      return null;
    }
    const nowMs = input.nowMs ?? Date.now();
    const maxAgeMs = input.maxAgeMs ?? DEFAULT_ACCURACY_STALE_AGE_MS;
    if (nowMs - input.timestampMs > maxAgeMs) {
      return null;
    }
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
 * Produces a stable dirty-check key so stationary ticks and settled animations do
 * not rebuild or upload identical GeoJSON accuracy polygons on every frame.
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

export function resolveSharedParticipantAccuracyCircles(params: {
  participants: readonly SharedAccuracyParticipantInput[];
  renderedCoordinates?: ReadonlyMap<string, { latitude: number; longitude: number }>;
  nowMs?: number;
  maxAgeMs?: number;
}): ResolvedAccuracyCircleSpec[] {
  const nowMs = params.nowMs ?? Date.now();
  const specs: ResolvedAccuracyCircleSpec[] = [];
  for (const participant of params.participants) {
    const rendered = params.renderedCoordinates?.get(participant.userId);
    const spec = resolveAccuracyCircleSpec({
      latitude: rendered?.latitude ?? participant.latitude,
      longitude: rendered?.longitude ?? participant.longitude,
      accuracyMeters: participant.accuracyMeters,
      timestampMs: participant.timestampMs,
      nowMs,
      maxAgeMs: params.maxAgeMs,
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

