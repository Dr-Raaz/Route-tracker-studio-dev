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
}

export interface MarkerMotionConfig {
  minDurationMs: number;
  maxDurationMs: number;
  maxSmoothSweepMeters: number;
  stationarySpeedEnterMps: number;
  movingSpeedThresholdMps: number;
}

export const DEFAULT_MARKER_MOTION_CONFIG: MarkerMotionConfig = {
  minDurationMs: 350,
  maxDurationMs: 2200,
  maxSmoothSweepMeters: 1500,
  stationarySpeedEnterMps: 0.55,
  movingSpeedThresholdMps: 0.72,
};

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
}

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
  return 0.65 * c + 0.35 * cosine;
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
  };
}

export function clearMarkerMotion(): SmoothMarkerMotionState {
  return createMarkerMotionState();
}

export function haltMarkerMotion(state: SmoothMarkerMotionState): SmoothMarkerMotionState {
  if (!state.hasPosition || !state.isAnimating) return state;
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
  };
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
  };
}

export function stepMarkerMotion(
  state: SmoothMarkerMotionState,
  nowMs: number,
  _config: MarkerMotionConfig = DEFAULT_MARKER_MOTION_CONFIG
): { state: SmoothMarkerMotionState; frame: SmoothMarkerFrame | null } {
  if (!state.hasPosition) {
    return { state, frame: null };
  }
  if (!state.isAnimating || state.endTimeMs <= state.startTimeMs || nowMs >= state.endTimeMs) {
    const settled =
      state.isAnimating ||
      state.currentLat !== state.toLat ||
      state.currentLng !== state.toLng
        ? {
            ...state,
            currentLat: state.toLat,
            currentLng: state.toLng,
            currentAccuracyMeters: state.toAccuracyMeters,
            currentHeadingDegrees: state.toHeadingDegrees,
            isAnimating: false,
          }
        : state;
    return { state: settled, frame: toMarkerFrame(settled) };
  }

  const rawT = clamp01((nowMs - state.startTimeMs) / (state.endTimeMs - state.startTimeMs));
  const posT = easeSmoothMove(rawT);
  const nextLat = state.fromLat + (state.toLat - state.fromLat) * posT;
  const nextLng = state.fromLng + (state.toLng - state.fromLng) * posT;

  let nextAccuracy = state.toAccuracyMeters;
  if (state.fromAccuracyMeters !== null && state.toAccuracyMeters !== null) {
    nextAccuracy = state.fromAccuracyMeters + (state.toAccuracyMeters - state.fromAccuracyMeters) * posT;
  }

  let nextHeading = state.toHeadingDegrees;
  if (state.fromHeadingDegrees !== null && state.toHeadingDegrees !== null) {
    nextHeading = lerpAngleDegrees(
      state.fromHeadingDegrees,
      state.toHeadingDegrees,
      easeOutHeading(rawT)
    );
  }

  const stepped: SmoothMarkerMotionState = {
    ...state,
    currentLat: nextLat,
    currentLng: nextLng,
    currentAccuracyMeters: nextAccuracy,
    currentHeadingDegrees: nextHeading,
    isAnimating: rawT < 1,
  };
  return { state: stepped, frame: toMarkerFrame(stepped) };
}

export function pushMarkerTarget(
  state: SmoothMarkerMotionState,
  target: SmoothMarkerTarget,
  nowMs: number,
  config: MarkerMotionConfig = DEFAULT_MARKER_MOTION_CONFIG
): SmoothMarkerMotionState {
  if (!isValidTarget(target)) {
    return state;
  }
  const sameTimestampRecovery =
    state.isHalted === true &&
    target.timestampMs === state.lastTargetTimestampMs &&
    (target.latitude !== state.currentLat || target.longitude !== state.currentLng);
  // Reject duplicate or older out-of-order timestamps monotonically unless recovering from a signal-loss halt
  if (state.hasPosition && !sameTimestampRecovery && target.timestampMs <= state.lastTargetTimestampMs) {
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
    };
  }

  // Advance visual position cleanly to nowMs before retargeting mid-flight
  const { state: currentVisual } = stepMarkerMotion(state, nowMs, config);
  const dtTargetMs = sameTimestampRecovery
    ? Math.max(config.minDurationMs, 650)
    : Math.max(100, target.timestampMs - state.lastTargetTimestampMs);
  const dtSeconds = Math.max(0.25, dtTargetMs / 1000);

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
    currentVisual.currentLat,
    currentVisual.currentLng,
    target.latitude,
    target.longitude
  );

  const impliedFromAnchorSpeed = distFromAnchor / dtSeconds;
  const stationaryRadius = clamp((acc ?? 10) * 0.35, 3.0, 15.0);

  const isMoving =
    sameTimestampRecovery ||
    (speed !== null && speed >= config.movingSpeedThresholdMps) ||
    distFromAnchor >= stationaryRadius ||
    impliedFromAnchorSpeed >= config.movingSpeedThresholdMps;

  const isStationary = !isMoving && (
    state.isStationary
      ? distFromAnchor < stationaryRadius
      : distFromAnchor < stationaryRadius * 0.8 &&
        (speed === null || speed < config.stationarySpeedEnterMps)
  );

  // Hold visual position & heading steady against stationary GPS drift noise
  if (isStationary) {
    return {
      ...currentVisual,
      lastTargetTimestampMs: target.timestampMs,
      toAccuracyMeters: acc,
      currentAccuracyMeters: acc,
      isStationary: true,
      isHalted: false,
    };
  }

  // Resolve target heading: explicit when moving, or derived from displacement if moving >= threshold
  const minBearingDisplacement = Math.max(3.5, Math.min(12, (acc ?? 10) * 0.35));
  let resolvedHeading: number | null = state.toHeadingDegrees;
  if (rawHeading !== null && (speed === null || speed >= config.movingSpeedThresholdMps || distFromPrevTarget >= minBearingDisplacement)) {
    resolvedHeading = rawHeading;
  } else if (distFromPrevTarget >= minBearingDisplacement) {
    resolvedHeading = computeBearingDegrees(
      state.toLat,
      state.toLng,
      target.latitude,
      target.longitude
    );
  }

  const startHeading = currentVisual.currentHeadingDegrees ?? resolvedHeading;
  const headingChanged =
    resolvedHeading !== null &&
    startHeading !== null &&
    Math.abs(shortestAngleDeltaDegrees(startHeading, resolvedHeading)) > 0.5;

  // Avoid sweeping across an entire city block after huge long-gap jumps
  const shouldSnap = distFromCurrentVisual > config.maxSmoothSweepMeters || (distFromCurrentVisual < 0.35 && !headingChanged);
  const durationMs = shouldSnap
    ? 0
    : clamp(dtTargetMs * 0.92, config.minDurationMs, config.maxDurationMs);

  return {
    hasPosition: true,
    fromLat: shouldSnap ? target.latitude : currentVisual.currentLat,
    fromLng: shouldSnap ? target.longitude : currentVisual.currentLng,
    toLat: target.latitude,
    toLng: target.longitude,
    currentLat: shouldSnap ? target.latitude : currentVisual.currentLat,
    currentLng: shouldSnap ? target.longitude : currentVisual.currentLng,
    fromAccuracyMeters: shouldSnap ? acc : currentVisual.currentAccuracyMeters,
    toAccuracyMeters: acc,
    currentAccuracyMeters: shouldSnap ? acc : currentVisual.currentAccuracyMeters,
    fromHeadingDegrees: shouldSnap ? resolvedHeading : startHeading,
    toHeadingDegrees: resolvedHeading,
    currentHeadingDegrees: shouldSnap ? resolvedHeading : startHeading,
    hasHeading: resolvedHeading !== null,
    isStationary: false,
    lastTargetTimestampMs: target.timestampMs,
    anchorLat: target.latitude,
    anchorLng: target.longitude,
    startTimeMs: nowMs,
    endTimeMs: nowMs + durationMs,
    isAnimating: durationMs > 0,
    isHalted: false,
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
  };
}

export interface KeyedSmoothMarkerTarget extends SmoothMarkerTarget {
  userId: string;
}

/**
 * Coordinates independent Layer-C interpolation states across multiple shared participants
 * (e.g., Chat friend + self, Family child + parent) without cross-user contamination.
 */
export class SharedMarkerMotionCoordinator {
  private readonly states = new Map<string, SmoothMarkerMotionState>();
  private readonly config: MarkerMotionConfig;

  constructor(config: MarkerMotionConfig = DEFAULT_MARKER_MOTION_CONFIG) {
    this.config = config;
  }

  getState(userId: string): SmoothMarkerMotionState | undefined {
    return this.states.get(userId);
  }

  updateUsers(targets: readonly KeyedSmoothMarkerTarget[], nowMs: number): void {
    const activeIds = new Set<string>();
    for (const target of targets) {
      if (!target.userId || !isValidTarget(target)) continue;
      activeIds.add(target.userId);
      const prev = this.states.get(target.userId) ?? createMarkerMotionState();
      this.states.set(target.userId, pushMarkerTarget(prev, target, nowMs, this.config));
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
      const { state: nextState, frame } = stepMarkerMotion(state, nowMs, this.config);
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
  }
}
