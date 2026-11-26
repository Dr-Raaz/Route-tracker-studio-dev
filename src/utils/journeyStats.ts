import type { GpsSample } from '../types/gps';
import type { GeoCoordinate, JourneyMetadata, FilteredRoutePoint } from '../types/journey';
import {
  buildFilteredRoutePoints,
  buildPreviewCoordinates,
  tryAcceptFilteredRoutePoint,
} from './geo';

export const CURRENT_STATISTICS_VERSION = 1;

export interface JourneyStatistics {
  endedAt: number;
  durationMs: number;
  distanceMeters: number;
  averageSpeedMps: number | null;
  maxSpeedMps: number | null;
  sampleCount: number;
  filteredPointCount: number;
  startLocation: GeoCoordinate | null;
  endLocation: GeoCoordinate | null;
  previewCoordinates: [number, number][];
  filteredPoints: FilteredRoutePoint[];
}

export function validateGpsSample(sample: GpsSample): string | null {
  if (!sample || typeof sample !== 'object') return 'GPS provider returned no measurement.';
  if (!Number.isFinite(sample.latitude) || sample.latitude < -90 || sample.latitude > 90) {
    return 'GPS measurement has an invalid latitude.';
  }
  if (!Number.isFinite(sample.longitude) || sample.longitude < -180 || sample.longitude > 180) {
    return 'GPS measurement has an invalid longitude.';
  }
  if (!Number.isSafeInteger(sample.timestamp) || Math.abs(sample.timestamp) > 8.64e15) {
    return 'GPS measurement has an invalid timestamp.';
  }
  if (!Number.isFinite(sample.accuracy) || sample.accuracy < 0) {
    return 'GPS measurement has invalid accuracy.';
  }
  if (sample.altitude !== null && !Number.isFinite(sample.altitude)) {
    return 'GPS measurement has invalid altitude.';
  }
  if (sample.speed !== null && (!Number.isFinite(sample.speed) || sample.speed < 0)) {
    return 'GPS measurement has invalid speed.';
  }
  if (
    sample.heading !== null &&
    (!Number.isFinite(sample.heading) || sample.heading < 0 || sample.heading > 360)
  ) {
    return 'GPS measurement has invalid heading.';
  }
  return null;
}

/**
 * Canonical, deterministic statistics calculation. Version 0 preserves the
 * pre-Phase-1 route calculation for recovery of old interrupted journeys.
 * Version 1 filters chronologically while retaining all measurements as raw data.
 */
export function calculateJourneyStatistics(
  rawSamples: GpsSample[],
  startedAt: number,
  lifecycleBoundary: number,
  version = CURRENT_STATISTICS_VERSION
): JourneyStatistics {
  const orderedSamples = version === 0
    ? [...rawSamples].sort((a, b) => a.timestamp - b.timestamp)
    : rawSamples;
  const filteredPoints = buildFilteredRoutePoints(orderedSamples, version);
  const distanceMeters = filteredPoints.at(-1)?.cumulativeDistanceMeters ?? 0;
  const durationMs = Math.max(0, lifecycleBoundary - startedAt);
  let maxSpeedMps: number | null = null;
  for (let i = 0; i < rawSamples.length; i++) {
    const speed = rawSamples[i].speed;
    if (speed !== null && Number.isFinite(speed) && speed >= 0) {
      maxSpeedMps = maxSpeedMps === null ? speed : Math.max(maxSpeedMps, speed);
    }
  }
  const first = orderedSamples[0];
  const last = orderedSamples[orderedSamples.length - 1];

  return {
    endedAt: lifecycleBoundary,
    durationMs,
    distanceMeters,
    averageSpeedMps: durationMs > 0 ? distanceMeters / (durationMs / 1000) : null,
    maxSpeedMps,
    sampleCount: rawSamples.length,
    filteredPointCount: filteredPoints.length,
    startLocation: first ? { latitude: first.latitude, longitude: first.longitude } : null,
    endLocation: last ? { latitude: last.latitude, longitude: last.longitude } : null,
    previewCoordinates: buildPreviewCoordinates(filteredPoints),
    filteredPoints,
  };
}

/**
 * Incremental O(1)-per-sample statistics accumulator matching
 * calculateJourneyStatistics(..., version >= 1) identically without
 * rescanning prior raw samples on every GPS update.
 */
export class IncrementalJourneyStats {
  private readonly startedAt: number;
  private readonly version: number;
  private sampleCount = 0;
  private filteredPoints: FilteredRoutePoint[] = [];
  private lastFilteredPoint: FilteredRoutePoint | undefined = undefined;
  private cachedPreviewCoordinates: [number, number][] = [];
  private distanceMeters = 0;
  private maxSpeedMps: number | null = null;
  private startLocation: GeoCoordinate | null = null;
  private endLocation: GeoCoordinate | null = null;

  constructor(startedAt: number, version = CURRENT_STATISTICS_VERSION) {
    if (version < 1) {
      throw new Error('IncrementalJourneyStats requires statistics version >= 1.');
    }
    this.startedAt = startedAt;
    this.version = version;
  }

  static fromSamples(
    rawSamples: GpsSample[],
    startedAt: number,
    lifecycleBoundary: number,
    version = CURRENT_STATISTICS_VERSION
  ): { accumulator: IncrementalJourneyStats; statistics: JourneyStatistics } {
    const accumulator = new IncrementalJourneyStats(startedAt, version);
    const statistics = calculateJourneyStatistics(rawSamples, startedAt, lifecycleBoundary, version);
    accumulator.sampleCount = statistics.sampleCount;
    accumulator.filteredPoints = statistics.filteredPoints.slice();
    accumulator.lastFilteredPoint = accumulator.filteredPoints.at(-1);
    accumulator.cachedPreviewCoordinates = statistics.previewCoordinates.slice();
    accumulator.distanceMeters = statistics.distanceMeters;
    accumulator.maxSpeedMps = statistics.maxSpeedMps;
    accumulator.startLocation = statistics.startLocation;
    accumulator.endLocation = statistics.endLocation;
    return { accumulator, statistics };
  }

  pushSample(
    sample: GpsSample,
    lifecycleBoundary: number
  ): { statistics: JourneyStatistics; acceptedPoint: FilteredRoutePoint | null } {
    const rawIndex = this.sampleCount++;
    if (!this.startLocation) {
      this.startLocation = { latitude: sample.latitude, longitude: sample.longitude };
    }
    this.endLocation = { latitude: sample.latitude, longitude: sample.longitude };
    if (sample.speed !== null && Number.isFinite(sample.speed) && sample.speed >= 0) {
      this.maxSpeedMps =
        this.maxSpeedMps === null ? sample.speed : Math.max(this.maxSpeedMps, sample.speed);
    }

    const acceptedPoint = tryAcceptFilteredRoutePoint(
      this.lastFilteredPoint,
      sample,
      rawIndex,
      this.version
    );
    if (acceptedPoint) {
      this.filteredPoints.push(acceptedPoint);
      this.lastFilteredPoint = acceptedPoint;
      this.distanceMeters = acceptedPoint.cumulativeDistanceMeters;
      if (this.filteredPoints.length <= 64) {
        this.cachedPreviewCoordinates.push([
          acceptedPoint.sample.longitude,
          acceptedPoint.sample.latitude,
        ]);
      } else {
        this.cachedPreviewCoordinates = buildPreviewCoordinates(this.filteredPoints);
      }
    }

    const durationMs = Math.max(0, lifecycleBoundary - this.startedAt);

    return {
      acceptedPoint,
      statistics: {
        endedAt: lifecycleBoundary,
        durationMs,
        distanceMeters: this.distanceMeters,
        averageSpeedMps: durationMs > 0 ? this.distanceMeters / (durationMs / 1000) : null,
        maxSpeedMps: this.maxSpeedMps,
        sampleCount: this.sampleCount,
        filteredPointCount: this.filteredPoints.length,
        startLocation: this.startLocation,
        endLocation: this.endLocation,
        previewCoordinates: this.cachedPreviewCoordinates.slice(),
        filteredPoints: this.filteredPoints,
      },
    };
  }
}

export function applyJourneyStatistics(
  metadata: JourneyMetadata,
  statistics: JourneyStatistics
): JourneyMetadata {
  const { filteredPoints: _filteredPoints, ...values } = statistics;
  return { ...metadata, ...values };
}
