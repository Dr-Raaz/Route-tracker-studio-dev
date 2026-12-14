import assert from 'node:assert/strict';
import test from 'node:test';
import 'fake-indexeddb/auto';
import { BrowserGeolocationProvider } from './GpsProvider';
import { mapWaylineSampleToGpsSample, type WaylinePersistedSample } from './WaylineTrackingPlugin';
import { IndexedDbService } from '../storage/IndexedDbService';
import { clampFutureToleranceSample } from '../../utils/liveGpsValidation';
import { validateGpsSample } from '../../utils/journeyStats';

test('mapWaylineSampleToGpsSample preserves rich native GPS metadata without fabricating missing accuracy', () => {
  const persisted: WaylinePersistedSample = {
    id: 42,
    sessionId: 'jrn-meta-1',
    ordinal: 7,
    sampleKey: 'jrn-meta-1:7',
    latitude: 59.9139,
    longitude: 10.7522,
    timestamp: 1_800_000_010_000,
    capturedAt: 1_800_000_010_120,
    elapsedRealtimeNanos: 987_654_321_000,
    accuracy: 11.5,
    altitude: 24.2,
    verticalAccuracy: 3.4,
    speed: 2.8,
    speedAccuracy: 0.45,
    bearing: 132.5,
    bearingAccuracy: 8.2,
    provider: 'fused',
    source: 'gps',
    isMock: true,
  };

  const mapped = mapWaylineSampleToGpsSample(persisted);
  assert.equal(mapped.latitude, 59.9139);
  assert.equal(mapped.longitude, 10.7522);
  assert.equal(mapped.timestamp, 1_800_000_010_000);
  assert.equal(mapped.capturedAt, 1_800_000_010_120);
  assert.equal(mapped.elapsedRealtimeNanos, 987_654_321_000);
  assert.equal(mapped.accuracy, 11.5);
  assert.equal(mapped.altitude, 24.2);
  assert.equal(mapped.verticalAccuracy, 3.4);
  assert.equal(mapped.speed, 2.8);
  assert.equal(mapped.speedAccuracy, 0.45);
  assert.equal(mapped.heading, 132.5);
  assert.equal(mapped.bearingAccuracy, 8.2);
  assert.equal(mapped.provider, 'fused');
  assert.equal(mapped.source, 'gps');
  assert.equal(mapped.isMock, true);

  const missingAccuracy = mapWaylineSampleToGpsSample({
    ...persisted,
    accuracy: Number.NaN,
    verticalAccuracy: -2,
    speedAccuracy: Number.NaN,
    bearingAccuracy: -1,
  });
  assert.equal(missingAccuracy.accuracy, -1);
  assert.equal(missingAccuracy.verticalAccuracy, null);
  assert.equal(missingAccuracy.speedAccuracy, null);
  assert.equal(missingAccuracy.bearingAccuracy, null);
  assert.ok(validateGpsSample(missingAccuracy));
});

test('BrowserGeolocationProvider preserves altitudeAccuracy and refuses to fabricate 25m default accuracy', async () => {
  const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis.navigator, 'geolocation');
  const provider = new BrowserGeolocationProvider();

  try {
    let nextCoords: GeolocationCoordinates = {
      latitude: 59.9139,
      longitude: 10.7522,
      accuracy: 9.2,
      altitude: 18.5,
      altitudeAccuracy: 4.1,
      speed: 1.9,
      heading: 75,
      toJSON: () => ({}),
    };

    Object.defineProperty(globalThis.navigator, 'geolocation', {
      configurable: true,
      value: {
        getCurrentPosition: (success: PositionCallback) => {
          success({
            coords: nextCoords,
            timestamp: 1_800_000_050_000,
            toJSON: () => ({}),
          } as GeolocationPosition);
        },
        watchPosition: () => 1,
        clearWatch: () => undefined,
      },
    });

    const initial = await provider.requestInitialPosition();
    assert.equal(initial.accuracy, 9.2);
    assert.equal(initial.verticalAccuracy, 4.1);
    assert.equal(initial.capturedAt, 1_800_000_050_000);
    assert.equal(initial.provider, 'browser-geolocation');
    assert.equal(initial.source, 'gps');

    nextCoords = {
      ...nextCoords,
      accuracy: Number.NaN,
      altitudeAccuracy: null,
    };
    const unavailableAccuracy = await provider.requestInitialPosition();
    assert.equal(unavailableAccuracy.accuracy, -1);
    assert.equal(unavailableAccuracy.verticalAccuracy, null);
    assert.ok(validateGpsSample(unavailableAccuracy));
  } finally {
    if (originalDescriptor) {
      Object.defineProperty(globalThis.navigator, 'geolocation', originalDescriptor);
    }
  }
});

test('clampFutureToleranceSample and IndexedDbService preserve rich GPS metadata across persistence round-trip', async () => {
  const now = 1_800_000_100_000;
  const dbName = `wayline-meta-test-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const storage = new IndexedDbService(dbName);

  try {
    const initialMeta: import('../../types/journey').JourneyMetadata = {
      id: 'jrn-db-meta',
      name: 'Metadata Preserve Test',
      createdAt: now - 5_000,
      startedAt: now - 5_000,
      endedAt: null,
      durationMs: 0,
      sampleCount: 0,
      filteredPointCount: 0,
      distanceMeters: 0,
      averageSpeedMps: null,
      maxSpeedMps: null,
      status: 'recording',
      source: 'gps',
      providerKind: 'capacitor-native',
      sampleRevision: 0,
      startLocation: null,
      endLocation: null,
      previewCoordinates: [],
      statisticsVersion: 1,
      finalizationToken: null,
    };
    await storage.createRecording(initialMeta);

    const aheadSample = {
      latitude: 59.914,
      longitude: 10.7525,
      timestamp: now + 5_000,
      capturedAt: now + 5_000,
      elapsedRealtimeNanos: 42_000_000_000,
      accuracy: 7.4,
      altitude: 15,
      verticalAccuracy: 2.1,
      speed: 2.5,
      speedAccuracy: 0.3,
      heading: 88,
      bearingAccuracy: 5.5,
      provider: 'fused',
      source: 'gps',
      isMock: false,
    };

    const clamped = clampFutureToleranceSample(aheadSample, now);
    assert.equal(clamped.timestamp, now);
    assert.equal(clamped.capturedAt, now + 5_000);
    assert.equal(clamped.verticalAccuracy, 2.1);
    assert.equal(clamped.speedAccuracy, 0.3);
    assert.equal(clamped.bearingAccuracy, 5.5);
    assert.equal(clamped.elapsedRealtimeNanos, 42_000_000_000);
    assert.equal(clamped.provider, 'fused');
    assert.equal(clamped.isMock, false);

    const result = await storage.appendSampleAndMeta(
      'jrn-db-meta',
      0,
      now,
      clamped,
      {
        ...initialMeta,
        durationMs: 5_000,
        sampleCount: 1,
        filteredPointCount: 1,
        sampleRevision: 1,
        checkpointCaptureAt: now,
        startLocation: { latitude: clamped.latitude, longitude: clamped.longitude },
        endLocation: { latitude: clamped.latitude, longitude: clamped.longitude },
        previewCoordinates: [[clamped.longitude, clamped.latitude]],
      }
    );
    assert.equal(result, 'committed');

    const snapshot = await storage.getJourneySnapshot('jrn-db-meta');
    assert.ok(snapshot);
    assert.equal(snapshot.rawSamples.length, 1);
    assert.deepEqual(snapshot.rawSamples[0], clamped);
  } finally {
    storage.close();
  }
});
