import test from 'node:test';
import assert from 'node:assert/strict';
import type { GpsSample } from '../types/gps';
import {
  calculateJourneyStatistics,
  CURRENT_STATISTICS_VERSION,
  IncrementalJourneyStats,
  validateGpsSample,
} from './journeyStats';

const start = 1_760_000_000_000;

function sample(offset: number, longitude = -122.45, speed: number | null = 2): GpsSample {
  return {
    latitude: 37.8,
    longitude,
    timestamp: start + offset,
    accuracy: 5,
    altitude: 10,
    speed,
    heading: 90,
  };
}

test('canonical statistics keep raw count and maximum speed for route-rejected points', () => {
  const raw = [
    sample(0),
    sample(10_000, -122.449),
    sample(5_000, -122.4485, 70), // earlier than the last accepted point
    sample(15_000, -122.448),
    sample(20_000, -122.1, 70), // poor-position outlier rejected from the route
  ];
  const stats = calculateJourneyStatistics(raw, start, start + 20_000);

  assert.equal(stats.sampleCount, 5);
  assert.equal(stats.filteredPointCount, 3);
  assert.equal(stats.maxSpeedMps, 70);
  assert.equal(stats.endedAt, start + 20_000);
  assert.equal(stats.durationMs, 20_000);
  assert.deepEqual(stats.previewCoordinates, [
    [-122.45, 37.8],
    [-122.449, 37.8],
    [-122.448, 37.8],
  ]);
});

test('sample validation rejects malformed measurements without route-filter involvement', () => {
  assert.equal(validateGpsSample(sample(0)), null);
  assert.match(validateGpsSample({ ...sample(0), latitude: 91 }) ?? '', /latitude/);
  assert.match(validateGpsSample({ ...sample(0), timestamp: 1.5 }) ?? '', /timestamp/);
  assert.match(validateGpsSample({ ...sample(0), accuracy: -1 }) ?? '', /accuracy/);
});

test('statistics version is explicit and deterministic for one raw sequence and boundary', () => {
  const raw = [sample(0), sample(5_000, -122.449), sample(10_000, -122.448)];
  const live = calculateJourneyStatistics(raw, start, start + 11_000, CURRENT_STATISTICS_VERSION);
  const finalized = calculateJourneyStatistics(raw, start, start + 11_000, CURRENT_STATISTICS_VERSION);
  const recovered = calculateJourneyStatistics(raw, start, start + 11_000, CURRENT_STATISTICS_VERSION);

  assert.deepEqual(live, finalized);
  assert.deepEqual(finalized, recovered);
});

test('IncrementalJourneyStats matches calculateJourneyStatistics identically across mixed and long streams', () => {
  const raw: GpsSample[] = [];
  for (let i = 0; i < 300; i++) {
    if (i === 50) {
      // Out-of-order sample (rejected by route filter, preserved in raw count/maxSpeed)
      raw.push(sample(40 * 5000, -122.44, 18));
    } else if (i === 120) {
      // Poor-accuracy multipath jump (rejected by route filter)
      raw.push({ ...sample(i * 5000, -122.0, 25), accuracy: 400 });
    } else {
      raw.push(sample(i * 5000, -122.45 + i * 0.0001, i % 7 === 0 ? null : 2.5 + (i % 5)));
    }
  }

  const incremental = new IncrementalJourneyStats(start, CURRENT_STATISTICS_VERSION);
  for (let i = 0; i < raw.length; i++) {
    const boundary = start + i * 5000 + 250;
    const { statistics } = incremental.pushSample(raw[i], boundary);
    if (i < 25 || i === raw.length - 1 || i === 50 || i === 120) {
      const expected = calculateJourneyStatistics(raw.slice(0, i + 1), start, boundary, CURRENT_STATISTICS_VERSION);
      assert.deepEqual(statistics, expected);
    }
  }
});

test('IncrementalJourneyStats matches canonical calculation across 10,500+ samples with stationary, duplicate, and rejected outliers and preserves immutability', () => {
  const totalSamples = 10_500;
  const raw: GpsSample[] = [];
  let currentLon = -122.45;

  for (let i = 0; i < totalSamples; i++) {
    if (i > 0 && i % 500 === 0) {
      // Duplicate timestamp (rejected from route points, kept in raw count)
      raw.push(sample((i - 1) * 2000, currentLon, 0));
    } else if (i % 700 === 13) {
      // Stationary pause with speed null
      raw.push(sample(i * 2000, currentLon, null));
    } else if (i % 1200 === 27) {
      // Poor-accuracy multipath spike (rejected from route points, max speed still tracked)
      raw.push({ ...sample(i * 2000, -121.9, 42), accuracy: 350 });
    } else {
      currentLon += 0.00004;
      raw.push(sample(i * 2000, currentLon, 3.2 + (i % 6)));
    }
  }

  const incremental = new IncrementalJourneyStats(start, CURRENT_STATISTICS_VERSION);
  let lastStats = calculateJourneyStatistics([], start, start, CURRENT_STATISTICS_VERSION);
  let previewBeforeMutate: [number, number][] = [];

  for (let i = 0; i < raw.length; i++) {
    const boundary = start + i * 2000 + 100;
    const { statistics } = incremental.pushSample(raw[i], boundary);
    lastStats = statistics;
    if (i === 50) {
      previewBeforeMutate = statistics.previewCoordinates;
      previewBeforeMutate.push([0, 0]);
    }
  }

  const finalBoundary = start + (totalSamples - 1) * 2000 + 100;
  const expected = calculateJourneyStatistics(raw, start, finalBoundary, CURRENT_STATISTICS_VERSION);

  assert.equal(lastStats.sampleCount, totalSamples);
  assert.deepEqual(lastStats, expected);
  // External mutation of a returned previewCoordinates snapshot did not corrupt subsequent incremental results
  assert.equal(
    lastStats.previewCoordinates.some(([lng, lat]) => lng === 0 && lat === 0),
    false
  );
});
