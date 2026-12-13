import { computeBearingDegrees, haversineDistanceMeters } from './geo';

export interface SmoothMarkerTarget {
  latitude: number;
  longitude: number;
  accuracyMeters?: number | null;
  headingDegrees?: number | null;
  speedMps?: number | null;
  timestampMs: number;
}

export interface SmoothMarkerFrame {
  latitude: number;
  longitude: number;
  accuracyMeters: number | null;
  headingDegrees: number | null;
  hasHeading: boolean;
  isStationary: boolean;
  isAnimating: boolean;
  isRoadGuided?: boolean;
  isStale?: boolean;
}

export interface MarkerMotionConfig {
  minDurationMs: number;
  maxDurationMs: number;
  maxSmoothSweepMeters: number;
  stationarySpeedEnterMps: number;
  movingSpeedThresholdMps: number;
  maxRoadSnapDistanceMeters: number;
  longGapResetMs: number;
  maxRecoveryDurationMs: number;
  staleTimeoutMs: number;
  maxQueueLength: number;
}

export const DEFAULT_MARKER_MOTION_CONFIG: MarkerMotionConfig = {
  minDurationMs: 350,
  maxDurationMs: 11_000,
  maxSmoothSweepMeters: 1500,
  stationarySpeedEnterMps: 0.55,
  movingSpeedThresholdMps: 0.72,
  maxRoadSnapDistanceMeters: 85,
  longGapResetMs: 14_000,
  maxRecoveryDurationMs: 2600,
  staleTimeoutMs: 30_000,
  maxQueueLength: 6,
};

export type RoadPolylineCoordinate = readonly [number, number];

export interface QueuedMarkerTarget {
  latitude: number;
  longitude: number;
  accuracyMeters: number | null;
  headingDegrees: number | null;
  speedMps: number | null;
  timestampMs: number;
  receivedAtMs: number;
}

export interface RoadGuidedSegment {
  waypoints: [number, number][];
  cumulativeMeters: number[];
  totalRoadMeters: number;
  fromOffsetLat: number;
  fromOffsetLng: number;
  toOffsetLat: number;
  toOffsetLng: number;
}

export interface SmoothMarkerMotionState {
  hasPosition: boolean;
  fromLat: number;
  fromLng: number;
  toLat: number;
  toLng: number;
  currentLat: number;
  currentLng: number;
  fromAccuracyMeters: number | null;
  toAccuracyMeters: number | null;
  currentAccuracyMeters: number | null;
  fromHeadingDegrees: number | null;
  toHeadingDegrees: number | null;
  currentHeadingDegrees: number | null;
  hasHeading: boolean;
  isStationary: boolean;
  lastTargetTimestampMs: number;
  anchorLat: number;
  anchorLng: number;
  startTimeMs: number;
  endTimeMs: number;
  isAnimating: boolean;
  isHalted?: boolean;
  isStale?: boolean;
  targetQueue: QueuedMarkerTarget[];
  lastTargetReceivedAtMs: number;
  estimatedCadenceMs: number;
  deliveryJitterMs: number;
  activeRoadSegment: RoadGuidedSegment | null;
  roadGuideActive: boolean;
}

const EARTH_RADIUS_METERS = 6371008.8;

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return value <= 0 ? 0 : value >= 1 ? 1 : value;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function easeSmoothMove(t: number): number {
  const c = clamp01(t);
  if (c === 0 || c === 1) return c;
  // Blend linear progress with smooth cosine curve so consecutive fixes flow
  // continuously without abrupt stop-start pulses.
  const cosine = 0.5 - 0.5 * Math.cos(Math.PI * c);
  return 0.72 * c + 0.28 * cosine;
}

function easeOutHeading(t: number): number {
  const c = clamp01(t);
  return 1 - (1 - c) * (1 - c);
}

export function normalizeAngleDegrees(deg: number): number {
  if (!Number.isFinite(deg)) return 0;
  const wrapped = ((deg % 360) + 360) % 360;
  return wrapped === 360 ? 0 : wrapped;
}

export function shortestAngleDeltaDegrees(fromDeg: number, toDeg: number): number {
  const from = normalizeAngleDegrees(fromDeg);
  const to = normalizeAngleDegrees(toDeg);
  const delta = ((to - from + 540) % 360) - 180;
  return delta === -180 ? 180 : delta;
}

export function lerpAngleDegrees(fromDeg: number, toDeg: number, t: number): number {
  return normalizeAngleDegrees(fromDeg + shortestAngleDeltaDegrees(fromDeg, toDeg) * clamp01(t));
}

function isValidTarget(target: SmoothMarkerTarget): boolean {
  return (
    Number.isFinite(target.latitude) &&
    target.latitude >= -90 &&
    target.latitude <= 90 &&
    Number.isFinite(target.longitude) &&
    target.longitude >= -180 &&
    target.longitude <= 180 &&
    Number.isFinite(target.timestampMs) &&
    target.timestampMs > 0
  );
}

function isValidRoadCoordinate(coord: RoadPolylineCoordinate | undefined): coord is [number, number] {
  return Boolean(
    coord &&
      coord.length >= 2 &&
      Number.isFinite(coord[0]) &&
      coord[0] >= -180 &&
      coord[0] <= 180 &&
      Number.isFinite(coord[1]) &&
      coord[1] >= -90 &&
      coord[1] <= 90
  );
}

function sanitizeAccuracy(accuracyMeters: number | null | undefined): number | null {
  if (accuracyMeters === null || accuracyMeters === undefined) return null;
  return Number.isFinite(accuracyMeters) && accuracyMeters >= 0 ? accuracyMeters : null;
}

function sanitizeSpeed(speedMps: number | null | undefined): number | null {
  if (speedMps === null || speedMps === undefined) return null;
  return Number.isFinite(speedMps) && speedMps >= 0 ? speedMps : null;
}

function sanitizeHeading(headingDegrees: number | null | undefined): number | null {
  if (headingDegrees === null || headingDegrees === undefined) return null;
  if (!Number.isFinite(headingDegrees) || headingDegrees < 0 || headingDegrees > 360) {
    return null;
  }
  return normalizeAngleDegrees(headingDegrees);
}

interface PolylineProjection {
  segmentIndex: number;
  fraction: number;
  lng: number;
  lat: number;
  distanceAlongMeters: number;
  distanceToRoadMeters: number;
}

function toLocalMeters(
  lat: number,
  lng: number,
  refLat: number,
  refLng: number
): { x: number; y: number } {
  const rad = Math.PI / 180;
  const x = (lng - refLng) * rad * EARTH_RADIUS_METERS * Math.cos(refLat * rad);
  const y = (lat - refLat) * rad * EARTH_RADIUS_METERS;
  return { x, y };
}

function buildPolylineCumulativeDistances(coords: readonly [number, number][]): number[] {
  const cum = new Array<number>(coords.length);
  cum[0] = 0;
  for (let i = 1; i < coords.length; i++) {
    cum[i] =
      cum[i - 1] +
      haversineDistanceMeters(coords[i - 1][1], coords[i - 1][0], coords[i][1], coords[i][0]);
  }
  return cum;
}

function projectPointOntoPolyline(
  lat: number,
  lng: number,
  polyline: readonly [number, number][],
  cumDistances: readonly number[]
): PolylineProjection | null {
  if (polyline.length < 2) return null;
  let best: PolylineProjection | null = null;

  for (let i = 0; i < polyline.length - 1; i++) {
    const [aLng, aLat] = polyline[i];
    const [bLng, bLat] = polyline[i + 1];
    const refLat = (aLat + bLat) * 0.5;
    const refLng = (aLng + bLng) * 0.5;
    const pA = toLocalMeters(aLat, aLng, refLat, refLng);
    const pB = toLocalMeters(bLat, bLng, refLat, refLng);
    const pP = toLocalMeters(lat, lng, refLat, refLng);

    const dx = pB.x - pA.x;
    const dy = pB.y - pA.y;
    const lenSq = dx * dx + dy * dy;
    let t = 0;
    if (lenSq > 1e-6) {
      t = clamp01(((pP.x - pA.x) * dx + (pP.y - pA.y) * dy) / lenSq);
    }

    const projLng = aLng + t * (bLng - aLng);
    const projLat = aLat + t * (bLat - aLat);
    const distToRoad = haversineDistanceMeters(lat, lng, projLat, projLng);

    if (!best || distToRoad < best.distanceToRoadMeters) {
      const segLen = cumDistances[i + 1] - cumDistances[i];
      best = {
        segmentIndex: i,
        fraction: t,
        lng: projLng,
        lat: projLat,
        distanceAlongMeters: cumDistances[i] + t * segLen,
        distanceToRoadMeters: distToRoad,
      };
    }
  }

  return best;
}

function extractRoadSliceWaypoints(
  polyline: readonly [number, number][],
  fromProj: PolylineProjection,
  toProj: PolylineProjection
): [number, number][] {
  const waypoints: [number, number][] = [[fromProj.lng, fromProj.lat]];
  const forward = toProj.distanceAlongMeters >= fromProj.distanceAlongMeters;

  if (forward) {
    for (let idx = fromProj.segmentIndex + 1; idx <= toProj.segmentIndex; idx++) {
      const pt = polyline[idx];
      const prev = waypoints[waypoints.length - 1];
      if (pt[0] !== prev[0] || pt[1] !== prev[1]) {
        waypoints.push([pt[0], pt[1]]);
      }
    }
  } else {
    for (let idx = fromProj.segmentIndex; idx >= toProj.segmentIndex + 1; idx--) {
      const pt = polyline[idx];
      const prev = waypoints[waypoints.length - 1];
      if (pt[0] !== prev[0] || pt[1] !== prev[1]) {
        waypoints.push([pt[0], pt[1]]);
      }
    }
  }

  const last = waypoints[waypoints.length - 1];
  if (last[0] !== toProj.lng || last[1] !== toProj.lat) {
    waypoints.push([toProj.lng, toProj.lat]);
  }
  return waypoints;
}

/**
 * Resolves a Layer-C visual road-guided interpolation path for [from -> to] along
 * an existing OSRM road polyline. Returns null when road geometry is missing,
 * disconnected from the endpoints, or implies an implausible detour so callers
 * cleanly fall back to straight-line interpolation.
 */
export function resolveRoadGuidedSegment(
  fromCoord: { latitude: number; longitude: number },
  toCoord: { latitude: number; longitude: number },
  roadPolyline: readonly RoadPolylineCoordinate[] | null | undefined,
  maxSnapDistanceMeters = DEFAULT_MARKER_MOTION_CONFIG.maxRoadSnapDistanceMeters
): RoadGuidedSegment | null {
  if (!roadPolyline || roadPolyline.length < 2) return null;

  const cleanCoords: [number, number][] = [];
  for (const coord of roadPolyline) {
    if (isValidRoadCoordinate(coord)) {
      const prev = cleanCoords[cleanCoords.length - 1];
      if (!prev || prev[0] !== coord[0] || prev[1] !== coord[1]) {
        cleanCoords.push([coord[0], coord[1]]);
      }
    }
  }
  if (cleanCoords.length < 2) return null;

  const directMeters = haversineDistanceMeters(
    fromCoord.latitude,
    fromCoord.longitude,
    toCoord.latitude,
    toCoord.longitude
  );
  if (directMeters < 1.5) return null;

  const cum = buildPolylineCumulativeDistances(cleanCoords);
  const fromProj = projectPointOntoPolyline(fromCoord.latitude, fromCoord.longitude, cleanCoords, cum);
  const toProj = projectPointOntoPolyline(toCoord.latitude, toCoord.longitude, cleanCoords, cum);
  if (!fromProj || !toProj) return null;

  if (
    fromProj.distanceToRoadMeters > maxSnapDistanceMeters ||
    toProj.distanceToRoadMeters > maxSnapDistanceMeters
  ) {
    return null;
  }

  const sliceMeters = Math.abs(toProj.distanceAlongMeters - fromProj.distanceAlongMeters);
  if (sliceMeters < 2.0) return null;

  const maxPlausibleRoadMeters = Math.max(directMeters * 3.2 + 40, directMeters + 120);
  if (sliceMeters > maxPlausibleRoadMeters) {
    return null;
  }

  const waypoints = extractRoadSliceWaypoints(cleanCoords, fromProj, toProj);
  if (waypoints.length < 2) return null;

  const sliceCum = buildPolylineCumulativeDistances(waypoints);
  const totalRoadMeters = sliceCum[sliceCum.length - 1];
  if (!Number.isFinite(totalRoadMeters) || totalRoadMeters < 2.0) return null;

  return {
    waypoints,
    cumulativeMeters: sliceCum,
    totalRoadMeters,
    fromOffsetLat: fromCoord.latitude - fromProj.lat,
    fromOffsetLng: fromCoord.longitude - fromProj.lng,
    toOffsetLat: toCoord.latitude - toProj.lat,
    toOffsetLng: toCoord.longitude - toProj.lng,
  };
}

function sampleRawPolylineAtDistance(
  waypoints: readonly [number, number][],
  cumulativeMeters: readonly number[],
  distanceMeters: number
): [number, number] {
  const total = cumulativeMeters[cumulativeMeters.length - 1];
  const d = clamp(distanceMeters, 0, total);
  if (d <= 0) return waypoints[0];
  if (d >= total) return waypoints[waypoints.length - 1];

  let lo = 0;
  let hi = cumulativeMeters.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (cumulativeMeters[mid] <= d) {
      lo = mid;
    } else {
      hi = mid;
    }
  }

  const segStartDist = cumulativeMeters[lo];
  const segLen = cumulativeMeters[lo + 1] - segStartDist;
  const t = segLen > 1e-6 ? clamp01((d - segStartDist) / segLen) : 0;
  const [aLng, aLat] = waypoints[lo];
  const [bLng, bLat] = waypoints[lo + 1];
  return [aLng + (bLng - aLng) * t, aLat + (bLat - aLat) * t];
}

export function sampleRoadGuidedSegment(
  segment: RoadGuidedSegment,
  fraction: number
): { latitude: number; longitude: number; tangentHeadingDegrees: number } {
  const f = clamp01(fraction);
  const targetDist = f * segment.totalRoadMeters;
  const [roadLng, roadLat] = sampleRawPolylineAtDistance(
    segment.waypoints,
    segment.cumulativeMeters,
    targetDist
  );

  // Preserve exact GPS start (f=0) and exact real target end (f=1) with zero jump,
  // while gently converging toward the road centerline mid-segment around curves.
  const centerlinePull = 1 - 0.65 * Math.sin(Math.PI * f);
  const offsetLat =
    ((1 - f) * segment.fromOffsetLat + f * segment.toOffsetLat) * centerlinePull;
  const offsetLng =
    ((1 - f) * segment.fromOffsetLng + f * segment.toOffsetLng) * centerlinePull;

  const halfWindow = Math.min(8, segment.totalRoadMeters * 0.25);
  const backDist = Math.max(0, targetDist - halfWindow);
  const aheadDist = Math.min(segment.totalRoadMeters, targetDist + halfWindow);
  const [bLng, bLat] = sampleRawPolylineAtDistance(
    segment.waypoints,
    segment.cumulativeMeters,
    backDist
  );
  const [aLng, aLat] = sampleRawPolylineAtDistance(
    segment.waypoints,
    segment.cumulativeMeters,
    aheadDist
  );

  const tangentDist = haversineDistanceMeters(bLat, bLng, aLat, aLng);
  const tangentHeadingDegrees =
    tangentDist >= 0.25
      ? computeBearingDegrees(bLat, bLng, aLat, aLng)
      : computeBearingDegrees(
          segment.waypoints[0][1],
          segment.waypoints[0][0],
          segment.waypoints[segment.waypoints.length - 1][1],
          segment.waypoints[segment.waypoints.length - 1][0]
        );

  return {
    latitude: roadLat + offsetLat,
    longitude: roadLng + offsetLng,
    tangentHeadingDegrees,
  };
}

export function createMarkerMotionState(): SmoothMarkerMotionState {
  return {
    hasPosition: false,
    fromLat: 0,
    fromLng: 0,
    toLat: 0,
    toLng: 0,
    currentLat: 0,
    currentLng: 0,
    fromAccuracyMeters: null,
    toAccuracyMeters: null,
    currentAccuracyMeters: null,
    fromHeadingDegrees: null,
    toHeadingDegrees: null,
    currentHeadingDegrees: null,
    hasHeading: false,
    isStationary: false,
    lastTargetTimestampMs: 0,
    anchorLat: 0,
    anchorLng: 0,
    startTimeMs: 0,
    endTimeMs: 0,
    isAnimating: false,
    isHalted: false,
    isStale: false,
    targetQueue: [],
    lastTargetReceivedAtMs: 0,
    estimatedCadenceMs: 0,
    deliveryJitterMs: 0,
    activeRoadSegment: null,
    roadGuideActive: false,
  };
}

export function clearMarkerMotion(): SmoothMarkerMotionState {
  return createMarkerMotionState();
}

export function haltMarkerMotion(state: SmoothMarkerMotionState): SmoothMarkerMotionState {
  if (!state.hasPosition) return state;
  if (!state.isAnimating && state.targetQueue.length === 0 && state.isHalted) {
    return state;
  }
  return {
    ...state,
    fromLat: state.currentLat,
    fromLng: state.currentLng,
    toLat: state.currentLat,
    toLng: state.currentLng,
    fromAccuracyMeters: state.currentAccuracyMeters,
    toAccuracyMeters: state.currentAccuracyMeters,
    fromHeadingDegrees: state.currentHeadingDegrees,
    toHeadingDegrees: state.currentHeadingDegrees,
    startTimeMs: 0,
    endTimeMs: 0,
    isAnimating: false,
    isHalted: true,
    targetQueue: [],
    activeRoadSegment: null,
    roadGuideActive: false,
  };
}

export function isMarkerMotionStale(
  state: SmoothMarkerMotionState,
  nowMs: number,
  config: MarkerMotionConfig = DEFAULT_MARKER_MOTION_CONFIG
): boolean {
  if (!state.hasPosition || state.isAnimating || state.targetQueue.length > 0) {
    return false;
  }
  if (state.lastTargetReceivedAtMs <= 0) return false;
  return nowMs - state.lastTargetReceivedAtMs >= config.staleTimeoutMs;
}

export function toMarkerFrame(state: SmoothMarkerMotionState): SmoothMarkerFrame | null {
  if (!state.hasPosition) return null;
  return {
    latitude: state.currentLat,
    longitude: state.currentLng,
    accuracyMeters: state.currentAccuracyMeters,
    headingDegrees: state.currentHeadingDegrees,
    hasHeading: state.hasHeading && state.currentHeadingDegrees !== null,
    isStationary: state.isStationary,
    isAnimating: state.isAnimating,
    isRoadGuided: state.roadGuideActive,
    isStale: Boolean(state.isStale),
  };
}

function computeAdaptiveDurationMs(params: {
  dtTargetMs: number;
  estimatedCadenceMs: number;
  deliveryJitterMs: number;
  queueDepthAhead: number;
  isGapRecovery: boolean;
  sameTimestampRecovery: boolean;
  config: MarkerMotionConfig;
}): number {
  const {
    dtTargetMs,
    estimatedCadenceMs,
    deliveryJitterMs,
    queueDepthAhead,
    isGapRecovery,
    sameTimestampRecovery,
    config,
  } = params;

  if (sameTimestampRecovery) {
    return clamp(650, config.minDurationMs, config.maxRecoveryDurationMs);
  }

  if (isGapRecovery || dtTargetMs > config.longGapResetMs) {
    const baseRecovery = estimatedCadenceMs > 0 ? estimatedCadenceMs * 0.45 : 1800;
    return clamp(baseRecovery, Math.max(config.minDurationMs, 1100), config.maxRecoveryDurationMs);
  }

  let baseDurationMs: number;
  if (dtTargetMs <= 2100) {
    // High-frequency (~1s-2s) GPS updates flow smoothly with tiny jitter headroom
    const microHeadroom = Math.min(220, deliveryJitterMs * 0.2);
    baseDurationMs = dtTargetMs * 0.96 + microHeadroom;
  } else {
    // Slower publishing intervals (~5s Chat, ~8s Family): pace across the real cadence
    // + bounded delivery-jitter cushion so consecutive updates stay continuously in motion
    // without fabricating positions if updates stop.
    const jitterCushion = Math.min(1250, deliveryJitterMs * 0.35);
    baseDurationMs = dtTargetMs * 1.02 + jitterCushion;
  }

  // When buffered targets are queued ahead (e.g., network delivered a delayed burst),
  // speed up smoothly so visual playback catches up without skipping intermediate real fixes.
  if (queueDepthAhead > 0) {
    const catchUpScale = Math.max(0.32, 1 / (1 + queueDepthAhead * 0.65));
    baseDurationMs *= catchUpScale;
  }

  return clamp(baseDurationMs, config.minDurationMs, config.maxDurationMs);
}

function startNextSegmentFromCurrentState(
  state: SmoothMarkerMotionState,
  target: QueuedMarkerTarget,
  segmentStartTimeMs: number,
  config: MarkerMotionConfig,
  roadPolyline: readonly RoadPolylineCoordinate[] | null | undefined,
  queueDepthAhead: number,
  sameTimestampRecovery = false
): SmoothMarkerMotionState {
  const dtTargetMs = sameTimestampRecovery
    ? Math.max(config.minDurationMs, 650)
    : Math.max(100, target.timestampMs - state.lastTargetTimestampMs);
  const dtSeconds = Math.max(0.25, dtTargetMs / 1000);
  const isGapRecovery = !sameTimestampRecovery && dtTargetMs > config.longGapResetMs;

  const arrivalDeltaMs =
    state.lastTargetReceivedAtMs > 0
      ? Math.max(0, target.receivedAtMs - state.lastTargetReceivedAtMs)
      : dtTargetMs;

  let nextCadenceMs = state.estimatedCadenceMs;
  let nextJitterMs = state.deliveryJitterMs;
  if (!sameTimestampRecovery && !isGapRecovery) {
    const clampedDt = clamp(dtTargetMs, 500, config.longGapResetMs);
    nextCadenceMs =
      state.estimatedCadenceMs > 0
        ? 0.65 * state.estimatedCadenceMs + 0.35 * clampedDt
        : clampedDt;
    if (state.lastTargetReceivedAtMs > 0) {
      const jitterSample = Math.min(4000, Math.abs(arrivalDeltaMs - dtTargetMs));
      nextJitterMs = 0.7 * state.deliveryJitterMs + 0.3 * jitterSample;
    }
  }

  const distFromAnchor = haversineDistanceMeters(
    state.anchorLat,
    state.anchorLng,
    target.latitude,
    target.longitude
  );
  const distFromPrevTarget = haversineDistanceMeters(
    state.toLat,
    state.toLng,
    target.latitude,
    target.longitude
  );
  const distFromCurrentVisual = haversineDistanceMeters(
    state.currentLat,
    state.currentLng,
    target.latitude,
    target.longitude
  );

  const impliedFromAnchorSpeed = distFromAnchor / dtSeconds;
  const stationaryRadius = clamp((target.accuracyMeters ?? 10) * 0.35, 3.0, 15.0);

  const isMoving =
    sameTimestampRecovery ||
    (target.speedMps !== null && target.speedMps >= config.movingSpeedThresholdMps) ||
    distFromAnchor >= stationaryRadius ||
    impliedFromAnchorSpeed >= config.movingSpeedThresholdMps;

  const isStationary =
    !isMoving &&
    (state.isStationary
      ? distFromAnchor < stationaryRadius
      : distFromAnchor < stationaryRadius * 0.8 &&
        (target.speedMps === null || target.speedMps < config.stationarySpeedEnterMps));

  if (isStationary) {
    return {
      ...state,
      lastTargetTimestampMs: target.timestampMs,
      lastTargetReceivedAtMs: target.receivedAtMs,
      toAccuracyMeters: target.accuracyMeters,
      currentAccuracyMeters: target.accuracyMeters,
      estimatedCadenceMs: nextCadenceMs,
      deliveryJitterMs: nextJitterMs,
      isStationary: true,
      isAnimating: false,
      isHalted: false,
      isStale: false,
      activeRoadSegment: null,
      roadGuideActive: false,
    };
  }

  const minBearingDisplacement = Math.max(3.5, Math.min(12, (target.accuracyMeters ?? 10) * 0.35));
  let resolvedHeading: number | null = state.toHeadingDegrees;
  if (
    target.headingDegrees !== null &&
    (target.speedMps === null ||
      target.speedMps >= config.movingSpeedThresholdMps ||
      distFromPrevTarget >= minBearingDisplacement)
  ) {
    resolvedHeading = target.headingDegrees;
  } else if (distFromPrevTarget >= minBearingDisplacement) {
    resolvedHeading = computeBearingDegrees(
      state.toLat,
      state.toLng,
      target.latitude,
      target.longitude
    );
  }

  const startHeading = state.currentHeadingDegrees ?? resolvedHeading;
  const headingChanged =
    resolvedHeading !== null &&
    startHeading !== null &&
    Math.abs(shortestAngleDeltaDegrees(startHeading, resolvedHeading)) > 0.5;

  const shouldSnap =
    distFromCurrentVisual > config.maxSmoothSweepMeters ||
    (distFromCurrentVisual < 0.35 && !headingChanged);

  const durationMs = shouldSnap
    ? 0
    : computeAdaptiveDurationMs({
        dtTargetMs,
        estimatedCadenceMs: nextCadenceMs,
        deliveryJitterMs: nextJitterMs,
        queueDepthAhead,
        isGapRecovery,
        sameTimestampRecovery,
        config,
      });

  const roadSegment =
    durationMs > 0
      ? resolveRoadGuidedSegment(
          { latitude: state.currentLat, longitude: state.currentLng },
          { latitude: target.latitude, longitude: target.longitude },
          roadPolyline,
          config.maxRoadSnapDistanceMeters
        )
      : null;

  let endHeading = resolvedHeading;
  if (roadSegment) {
    const endTangent = sampleRoadGuidedSegment(roadSegment, 1).tangentHeadingDegrees;
    endHeading = endTangent;
  }

  return {
    hasPosition: true,
    fromLat: shouldSnap ? target.latitude : state.currentLat,
    fromLng: shouldSnap ? target.longitude : state.currentLng,
    toLat: target.latitude,
    toLng: target.longitude,
    currentLat: shouldSnap ? target.latitude : state.currentLat,
    currentLng: shouldSnap ? target.longitude : state.currentLng,
    fromAccuracyMeters: shouldSnap ? target.accuracyMeters : state.currentAccuracyMeters,
    toAccuracyMeters: target.accuracyMeters,
    currentAccuracyMeters: shouldSnap ? target.accuracyMeters : state.currentAccuracyMeters,
    fromHeadingDegrees: shouldSnap ? endHeading : startHeading ?? endHeading,
    toHeadingDegrees: endHeading,
    currentHeadingDegrees: shouldSnap ? endHeading : startHeading ?? endHeading,
    hasHeading: (endHeading ?? startHeading) !== null,
    isStationary: false,
    lastTargetTimestampMs: target.timestampMs,
    anchorLat: target.latitude,
    anchorLng: target.longitude,
    startTimeMs: segmentStartTimeMs,
    endTimeMs: segmentStartTimeMs + durationMs,
    isAnimating: durationMs > 0,
    isHalted: false,
    isStale: false,
    targetQueue: state.targetQueue,
    lastTargetReceivedAtMs: target.receivedAtMs,
    estimatedCadenceMs: nextCadenceMs,
    deliveryJitterMs: nextJitterMs,
    activeRoadSegment: roadSegment,
    roadGuideActive: roadSegment !== null,
  };
}

export function stepMarkerMotion(
  state: SmoothMarkerMotionState,
  nowMs: number,
  config: MarkerMotionConfig = DEFAULT_MARKER_MOTION_CONFIG,
  roadPolyline: readonly RoadPolylineCoordinate[] | null | undefined = null
): { state: SmoothMarkerMotionState; frame: SmoothMarkerFrame | null } {
  if (!state.hasPosition) {
    return { state, frame: null };
  }

  let current = state;

  // Consume any completed segments synchronously when buffered targets exist
  while (
    current.isAnimating &&
    current.endTimeMs > current.startTimeMs &&
    nowMs >= current.endTimeMs
  ) {
    const settledHeading =
      current.roadGuideActive && current.activeRoadSegment
        ? sampleRoadGuidedSegment(current.activeRoadSegment, 1).tangentHeadingDegrees
        : current.toHeadingDegrees;

    const settled: SmoothMarkerMotionState = {
      ...current,
      currentLat: current.toLat,
      currentLng: current.toLng,
      currentAccuracyMeters: current.toAccuracyMeters,
      currentHeadingDegrees: settledHeading,
      toHeadingDegrees: settledHeading,
      hasHeading: settledHeading !== null,
      isAnimating: false,
      activeRoadSegment: null,
      roadGuideActive: false,
    };

    if (settled.targetQueue.length === 0) {
      const stale = isMarkerMotionStale(settled, nowMs, config);
      const finalSettled =
        stale !== Boolean(settled.isStale) ? { ...settled, isStale: stale } : settled;
      return { state: finalSettled, frame: toMarkerFrame(finalSettled) };
    }

    const [nextTarget, ...restQueue] = settled.targetQueue;
    const handoffTimeMs = settled.endTimeMs;
    current = startNextSegmentFromCurrentState(
      { ...settled, targetQueue: restQueue },
      nextTarget,
      handoffTimeMs,
      config,
      roadPolyline,
      restQueue.length
    );
  }

  // Handle degenerate idle or non-animating segment with queued follow-up targets
  if (!current.isAnimating && current.targetQueue.length > 0) {
    while (!current.isAnimating && current.targetQueue.length > 0) {
      const [nextTarget, ...restQueue] = current.targetQueue;
      current = startNextSegmentFromCurrentState(
        { ...current, targetQueue: restQueue },
        nextTarget,
        nowMs,
        config,
        roadPolyline,
        restQueue.length
      );
      if (current.isAnimating && nowMs < current.endTimeMs) {
        break;
      }
      if (current.isAnimating && nowMs >= current.endTimeMs) {
        return stepMarkerMotion(current, nowMs, config, roadPolyline);
      }
    }
  }

  if (!current.isAnimating || current.endTimeMs <= current.startTimeMs || nowMs >= current.endTimeMs) {
    const stale = isMarkerMotionStale(current, nowMs, config);
    const settled =
      current.isAnimating ||
      current.currentLat !== current.toLat ||
      current.currentLng !== current.toLng ||
      stale !== Boolean(current.isStale)
        ? {
            ...current,
            currentLat: current.toLat,
            currentLng: current.toLng,
            currentAccuracyMeters: current.toAccuracyMeters,
            currentHeadingDegrees: current.toHeadingDegrees,
            isAnimating: false,
            isStale: stale,
          }
        : current;
    return { state: settled, frame: toMarkerFrame(settled) };
  }

  const rawT = clamp01((nowMs - current.startTimeMs) / (current.endTimeMs - current.startTimeMs));
  const posT = easeSmoothMove(rawT);

  let nextLat: number;
  let nextLng: number;
  let nextHeading = current.toHeadingDegrees;

  if (current.roadGuideActive && current.activeRoadSegment) {
    const roadSample = sampleRoadGuidedSegment(current.activeRoadSegment, posT);
    nextLat = roadSample.latitude;
    nextLng = roadSample.longitude;

    if (current.fromHeadingDegrees !== null) {
      // Blend smoothly from prior heading into road-tangent heading over early part of curve
      const entryBlend = easeOutHeading(clamp01(rawT * 3.2));
      nextHeading = lerpAngleDegrees(
        current.fromHeadingDegrees,
        roadSample.tangentHeadingDegrees,
        entryBlend
      );
    } else {
      nextHeading = roadSample.tangentHeadingDegrees;
    }
  } else {
    nextLat = current.fromLat + (current.toLat - current.fromLat) * posT;
    nextLng = current.fromLng + (current.toLng - current.fromLng) * posT;

    if (current.fromHeadingDegrees !== null && current.toHeadingDegrees !== null) {
      nextHeading = lerpAngleDegrees(
        current.fromHeadingDegrees,
        current.toHeadingDegrees,
        easeOutHeading(rawT)
      );
    }
  }

  let nextAccuracy = current.toAccuracyMeters;
  if (current.fromAccuracyMeters !== null && current.toAccuracyMeters !== null) {
    nextAccuracy =
      current.fromAccuracyMeters + (current.toAccuracyMeters - current.fromAccuracyMeters) * posT;
  }

  const stepped: SmoothMarkerMotionState = {
    ...current,
    currentLat: nextLat,
    currentLng: nextLng,
    currentAccuracyMeters: nextAccuracy,
    currentHeadingDegrees: nextHeading,
    hasHeading: nextHeading !== null,
    isAnimating: rawT < 1,
    isStale: false,
  };
  return { state: stepped, frame: toMarkerFrame(stepped) };
}

export function pushMarkerTarget(
  state: SmoothMarkerMotionState,
  target: SmoothMarkerTarget,
  nowMs: number,
  config: MarkerMotionConfig = DEFAULT_MARKER_MOTION_CONFIG,
  roadPolyline: readonly RoadPolylineCoordinate[] | null | undefined = null
): SmoothMarkerMotionState {
  if (!isValidTarget(target)) {
    return state;
  }

  const queueTail =
    state.targetQueue.length > 0 ? state.targetQueue[state.targetQueue.length - 1] : null;
  const highestTimestampMs = queueTail ? queueTail.timestampMs : state.lastTargetTimestampMs;

  const sameTimestampRecovery =
    state.isHalted === true &&
    state.targetQueue.length === 0 &&
    target.timestampMs === state.lastTargetTimestampMs &&
    (target.latitude !== state.currentLat || target.longitude !== state.currentLng);

  // Reject duplicate or older out-of-order timestamps monotonically unless recovering from a halt
  if (state.hasPosition && !sameTimestampRecovery && target.timestampMs <= highestTimestampMs) {
    return state;
  }

  const acc = sanitizeAccuracy(target.accuracyMeters);
  const speed = sanitizeSpeed(target.speedMps);
  const rawHeading = sanitizeHeading(target.headingDegrees);

  if (!state.hasPosition) {
    const initialStationary = speed !== null && speed < config.stationarySpeedEnterMps;
    return {
      hasPosition: true,
      fromLat: target.latitude,
      fromLng: target.longitude,
      toLat: target.latitude,
      toLng: target.longitude,
      currentLat: target.latitude,
      currentLng: target.longitude,
      fromAccuracyMeters: acc,
      toAccuracyMeters: acc,
      currentAccuracyMeters: acc,
      fromHeadingDegrees: rawHeading,
      toHeadingDegrees: rawHeading,
      currentHeadingDegrees: rawHeading,
      hasHeading: rawHeading !== null,
      isStationary: initialStationary,
      lastTargetTimestampMs: target.timestampMs,
      anchorLat: target.latitude,
      anchorLng: target.longitude,
      startTimeMs: nowMs,
      endTimeMs: nowMs,
      isAnimating: false,
      isHalted: false,
      isStale: false,
      targetQueue: [],
      lastTargetReceivedAtMs: nowMs,
      estimatedCadenceMs: 0,
      deliveryJitterMs: 0,
      activeRoadSegment: null,
      roadGuideActive: false,
    };
  }

  const { state: currentVisual } = stepMarkerMotion(state, nowMs, config, roadPolyline);
  const queuedItem: QueuedMarkerTarget = {
    latitude: target.latitude,
    longitude: target.longitude,
    accuracyMeters: acc,
    headingDegrees: rawHeading,
    speedMps: speed,
    timestampMs: target.timestampMs,
    receivedAtMs: nowMs,
  };

  // If no animation is currently running, launch immediately from currentVisual
  if (!currentVisual.isAnimating) {
    return startNextSegmentFromCurrentState(
      { ...currentVisual, targetQueue: [] },
      queuedItem,
      nowMs,
      config,
      roadPolyline,
      0,
      sameTimestampRecovery
    );
  }

  // Mid-flight arrival: buffer monotonically behind active target so consecutive
  // real positions play continuously without corner-cutting, while gently accelerating
  // remaining active flight time so latency never drifts unboundedly.
  const nextQueue = [...currentVisual.targetQueue, queuedItem];
  while (nextQueue.length > config.maxQueueLength) {
    // Drop oldest intermediate buffered stop while preserving the latest target
    nextQueue.shift();
  }

  const remainingMs = Math.max(80, currentVisual.endTimeMs - nowMs);
  const compressionScale =
    nextQueue.length === 1
      ? 0.72
      : Math.max(0.35, 1 / (1 + nextQueue.length * 0.65));
  const adjustedRemainingMs = Math.max(
    Math.min(remainingMs, Math.max(120, remainingMs * compressionScale)),
    Math.min(remainingMs, 220)
  );

  // Re-anchor current active segment seamlessly at exact currentVisual (zero jump)
  const reanchoredRoad = resolveRoadGuidedSegment(
    { latitude: currentVisual.currentLat, longitude: currentVisual.currentLng },
    { latitude: currentVisual.toLat, longitude: currentVisual.toLng },
    roadPolyline,
    config.maxRoadSnapDistanceMeters
  );

  return {
    ...currentVisual,
    fromLat: currentVisual.currentLat,
    fromLng: currentVisual.currentLng,
    fromAccuracyMeters: currentVisual.currentAccuracyMeters,
    fromHeadingDegrees: currentVisual.currentHeadingDegrees,
    startTimeMs: nowMs,
    endTimeMs: nowMs + adjustedRemainingMs,
    isHalted: false,
    isStale: false,
    targetQueue: nextQueue,
    activeRoadSegment: reanchoredRoad,
    roadGuideActive: reanchoredRoad !== null,
  };
}

/**
 * Transitions an active or queued flight cleanly onto updated OSRM road geometry
 * (or back to straight-line if cleared) at `nowMs` without marker teleportation.
 */
export function updateMarkerRoadGeometry(
  state: SmoothMarkerMotionState,
  roadPolyline: readonly RoadPolylineCoordinate[] | null | undefined,
  nowMs: number,
  config: MarkerMotionConfig = DEFAULT_MARKER_MOTION_CONFIG
): SmoothMarkerMotionState {
  if (!state.hasPosition || !state.isAnimating) {
    return state;
  }

  const { state: currentVisual } = stepMarkerMotion(state, nowMs, config, roadPolyline);
  if (!currentVisual.isAnimating) {
    return currentVisual;
  }

  const remainingMs = currentVisual.endTimeMs - nowMs;
  if (remainingMs <= 80) {
    return currentVisual;
  }

  const nextRoadSegment = resolveRoadGuidedSegment(
    { latitude: currentVisual.currentLat, longitude: currentVisual.currentLng },
    { latitude: currentVisual.toLat, longitude: currentVisual.toLng },
    roadPolyline,
    config.maxRoadSnapDistanceMeters
  );

  let nextToHeading = currentVisual.toHeadingDegrees;
  if (nextRoadSegment) {
    nextToHeading = sampleRoadGuidedSegment(nextRoadSegment, 1).tangentHeadingDegrees;
  } else {
    const directDist = haversineDistanceMeters(
      currentVisual.currentLat,
      currentVisual.currentLng,
      currentVisual.toLat,
      currentVisual.toLng
    );
    if (directDist >= 3.5) {
      nextToHeading = computeBearingDegrees(
        currentVisual.currentLat,
        currentVisual.currentLng,
        currentVisual.toLat,
        currentVisual.toLng
      );
    }
  }

  return {
    ...currentVisual,
    fromLat: currentVisual.currentLat,
    fromLng: currentVisual.currentLng,
    fromAccuracyMeters: currentVisual.currentAccuracyMeters,
    fromHeadingDegrees: currentVisual.currentHeadingDegrees,
    toHeadingDegrees: nextToHeading,
    startTimeMs: nowMs,
    endTimeMs: nowMs + remainingMs,
    activeRoadSegment: nextRoadSegment,
    roadGuideActive: nextRoadSegment !== null,
  };
}

export function reconcileMarkerOnResume(
  state: SmoothMarkerMotionState,
  authoritativeTarget: SmoothMarkerTarget | null,
  nowMs: number
): SmoothMarkerMotionState {
  if (!authoritativeTarget || !isValidTarget(authoritativeTarget)) {
    return haltMarkerMotion(state);
  }
  if (state.hasPosition && authoritativeTarget.timestampMs < state.lastTargetTimestampMs) {
    return haltMarkerMotion(state);
  }
  const acc = sanitizeAccuracy(authoritativeTarget.accuracyMeters);
  const rawHeading = sanitizeHeading(authoritativeTarget.headingDegrees);
  const speed = sanitizeSpeed(authoritativeTarget.speedMps);
  const resolvedHeading = rawHeading ?? state.toHeadingDegrees ?? state.currentHeadingDegrees;

  return {
    hasPosition: true,
    fromLat: authoritativeTarget.latitude,
    fromLng: authoritativeTarget.longitude,
    toLat: authoritativeTarget.latitude,
    toLng: authoritativeTarget.longitude,
    currentLat: authoritativeTarget.latitude,
    currentLng: authoritativeTarget.longitude,
    fromAccuracyMeters: acc,
    toAccuracyMeters: acc,
    currentAccuracyMeters: acc,
    fromHeadingDegrees: resolvedHeading,
    toHeadingDegrees: resolvedHeading,
    currentHeadingDegrees: resolvedHeading,
    hasHeading: resolvedHeading !== null,
    isStationary: speed !== null && speed < DEFAULT_MARKER_MOTION_CONFIG.stationarySpeedEnterMps,
    lastTargetTimestampMs: authoritativeTarget.timestampMs,
    anchorLat: authoritativeTarget.latitude,
    anchorLng: authoritativeTarget.longitude,
    startTimeMs: nowMs,
    endTimeMs: nowMs,
    isAnimating: false,
    isHalted: false,
    isStale: false,
    targetQueue: [],
    lastTargetReceivedAtMs: nowMs,
    estimatedCadenceMs: state.estimatedCadenceMs,
    deliveryJitterMs: state.deliveryJitterMs,
    activeRoadSegment: null,
    roadGuideActive: false,
  };
}

export interface KeyedSmoothMarkerTarget extends SmoothMarkerTarget {
  userId: string;
  isPaused?: boolean;
}

/**
 * Coordinates independent Layer-C buffered interpolation states across multiple shared
 * participants (e.g., Chat friend + self, Family child + parent) with optional OSRM road
 * polyline guidance and without cross-user contamination.
 */
export class SharedMarkerMotionCoordinator {
  private readonly states = new Map<string, SmoothMarkerMotionState>();
  private readonly config: MarkerMotionConfig;
  private roadRouteCoordinates: [number, number][] | null = null;

  constructor(config: MarkerMotionConfig = DEFAULT_MARKER_MOTION_CONFIG) {
    this.config = config;
  }

  getState(userId: string): SmoothMarkerMotionState | undefined {
    return this.states.get(userId);
  }

  getRoadRouteCoordinates(): readonly [number, number][] | null {
    return this.roadRouteCoordinates;
  }

  setRoadRouteCoordinates(
    coords: readonly RoadPolylineCoordinate[] | null,
    nowMs: number
  ): void {
    const normalized: [number, number][] | null =
      coords && coords.length >= 2
        ? coords.filter(isValidRoadCoordinate).map((c) => [c[0], c[1]])
        : null;

    const next = normalized && normalized.length >= 2 ? normalized : null;
    if (arePolylinesEqual(this.roadRouteCoordinates, next)) {
      return;
    }

    this.roadRouteCoordinates = next;
    for (const [userId, state] of this.states.entries()) {
      this.states.set(userId, updateMarkerRoadGeometry(state, next, nowMs, this.config));
    }
  }

  updateUsers(targets: readonly KeyedSmoothMarkerTarget[], nowMs: number): void {
    const activeIds = new Set<string>();
    for (const target of targets) {
      if (!target.userId || !isValidTarget(target)) continue;
      activeIds.add(target.userId);
      const prev = this.states.get(target.userId) ?? createMarkerMotionState();
      if (target.isPaused) {
        if (!prev.hasPosition) {
          this.states.set(
            target.userId,
            reconcileMarkerOnResume(prev, target, nowMs)
          );
        } else {
          this.states.set(target.userId, haltMarkerMotion(prev));
        }
        continue;
      }
      this.states.set(
        target.userId,
        pushMarkerTarget(prev, target, nowMs, this.config, this.roadRouteCoordinates)
      );
    }

    for (const userId of this.states.keys()) {
      if (!activeIds.has(userId)) {
        this.states.delete(userId);
      }
    }
  }

  reconcileOnResume(targets: readonly KeyedSmoothMarkerTarget[], nowMs: number): void {
    const activeIds = new Set<string>();
    for (const target of targets) {
      if (!target.userId || !isValidTarget(target)) continue;
      activeIds.add(target.userId);
      const prev = this.states.get(target.userId) ?? createMarkerMotionState();
      this.states.set(target.userId, reconcileMarkerOnResume(prev, target, nowMs));
    }

    for (const userId of this.states.keys()) {
      if (!activeIds.has(userId)) {
        this.states.delete(userId);
      }
    }
  }

  stepAll(nowMs: number): { frames: Map<string, SmoothMarkerFrame>; hasActiveAnimations: boolean } {
    const frames = new Map<string, SmoothMarkerFrame>();
    let hasActiveAnimations = false;

    for (const [userId, state] of this.states.entries()) {
      const { state: nextState, frame } = stepMarkerMotion(
        state,
        nowMs,
        this.config,
        this.roadRouteCoordinates
      );
      this.states.set(userId, nextState);
      if (frame) {
        frames.set(userId, frame);
        if (frame.isAnimating) {
          hasActiveAnimations = true;
        }
      }
    }

    return { frames, hasActiveAnimations };
  }

  removeUser(userId: string): void {
    this.states.delete(userId);
  }

  resetAll(): void {
    this.states.clear();
    this.roadRouteCoordinates = null;
  }
}

function arePolylinesEqual(
  a: readonly [number, number][] | null,
  b: readonly [number, number][] | null
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  if (a.length === 0) return true;
  if (
    a[0][0] !== b[0][0] ||
    a[0][1] !== b[0][1] ||
    a[a.length - 1][0] !== b[b.length - 1][0] ||
    a[a.length - 1][1] !== b[b.length - 1][1]
  ) {
    return false;
  }
  for (let i = 1; i < a.length - 1; i++) {
    if (a[i][0] !== b[i][0] || a[i][1] !== b[i][1]) return false;
  }
  return true;
}
