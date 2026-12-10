import assert from 'node:assert/strict';
import test from 'node:test';
import type { GpsError, GpsPermissionStatus, GpsSample } from '../../types/gps';
import {
  AndroidSharedLocationProvider,
  SharedGpsProvider,
} from './GpsProvider';
import { WaylineNativeGpsProvider } from './WaylineNativeGpsProvider';
import type {
  WaylinePermissionAlias,
  WaylinePermissionStatus,
  WaylineTrackingPluginInterface,
} from './WaylineTrackingPlugin';

function makeSample(timestamp: number, lat = 59.9139, lng = 10.7522): GpsSample {
  return {
    latitude: lat,
    longitude: lng,
    timestamp,
    accuracy: 8,
    altitude: null,
    speed: 0,
    heading: null,
  };
}

function createPermissionOnlyPlugin(
  initialStatus: WaylinePermissionStatus,
  afterRequestStatus: WaylinePermissionStatus
): {
  plugin: WaylineTrackingPluginInterface;
  requestCalls: WaylinePermissionAlias[][];
  startCalls: number;
} {
  let currentStatus = { ...initialStatus };
  const requestCalls: WaylinePermissionAlias[][] = [];
  let startCalls = 0;

  const plugin: WaylineTrackingPluginInterface = {
    async startLiveSharing() {
      return { started: false };
    },
    async stopLiveSharing() {
      return { stopped: true };
    },
    async startFamilyLiveSharing() {
      return { started: false };
    },
    async stopFamilyLiveSharing() {
      return { stopped: true };
    },
    async updateLiveSharingAuth() {
      return { updated: false };
    },
    async clearLiveSharingAuth() {
      return { cleared: true };
    },
    async getLiveSharingCredentials() {
      return { available: false };
    },
    async getLiveSharingStatus() {
      return {
        gpsStage: 'idle',
        gpsError: null,
        locationAvailable: true,
        chatSessionCount: 0,
        chatPublishStage: 'idle',
        chatLastPublishedAt: null,
        chatError: null,
        familyEnabled: false,
        familyPublishStage: 'idle',
        familyLastPublishedAt: null,
        familyError: null,
      };
    },
    async checkPermissions() {
      return { ...currentStatus };
    },
    async requestPermissions(options) {
      requestCalls.push([...(options?.permissions ?? [])]);
      currentStatus = { ...afterRequestStatus };
      return { ...currentStatus };
    },
    async startTracking() {
      startCalls += 1;
      throw new Error('Route tracking must never be started by chat live location sharing.');
    },
    async stopTracking() {
      throw new Error('Route tracking must never be stopped by chat live location sharing.');
    },
    async getTrackingState() {
      return {
        phase: 'idle',
        activeSessionId: null,
        sampleCount: 0,
        lastSampleTimestampMs: null,
        isLocationAvailable: true,
        lastError: null,
      };
    },
    async getSamples(options) {
      return {
        sessionId: options.sessionId,
        afterSampleId: options.afterSampleId ?? 0,
        count: 0,
        samples: [],
        nextAfterSampleId: options.afterSampleId ?? 0,
        hasMore: false,
      };
    },
    async getSessions() {
      return {
        count: 0,
        sessions: [],
        state: {
          phase: 'idle',
          activeSessionId: null,
          sampleCount: 0,
          lastSampleTimestampMs: null,
          isLocationAvailable: true,
          lastError: null,
        },
      };
    },
    async reconcileOrphanedSessions() {
      return {
        reconciledCount: 0,
        reconciledSessionIds: [],
        reconciledSessions: [],
        activeSessionId: null,
        state: {
          phase: 'idle',
          activeSessionId: null,
          sampleCount: 0,
          lastSampleTimestampMs: null,
          isLocationAvailable: true,
          lastError: null,
        },
      };
    },
    async addListener() {
      return { remove: async () => undefined };
    },
  };

  return { plugin, requestCalls, get startCalls() { return startCalls; } };
}

test('AndroidSharedLocationProvider requests runtime location & notification permissions when prompt without starting route tracking', async () => {
  const now = Date.now();
  const mock = createPermissionOnlyPlugin(
    {
      fineLocation: 'prompt',
      coarseLocation: 'prompt',
      locationGranted: false,
      notifications: 'prompt',
      notificationsRequiredByPlatform: true,
      locationServicesEnabled: true,
    },
    {
      fineLocation: 'granted',
      coarseLocation: 'granted',
      locationGranted: true,
      notifications: 'granted',
      notificationsRequiredByPlatform: true,
      locationServicesEnabled: true,
    }
  );

  const nativeProvider = new WaylineNativeGpsProvider({
    plugin: mock.plugin,
    isNativePlatform: () => true,
    isAndroidPlatform: () => true,
    initialPositionFetcher: async () => makeSample(now),
  });

  let backgroundWatchStarted = 0;
  let foregroundWatchStarted = 0;
  const bgHandle: { emit: ((sample: GpsSample) => void) | null } = { emit: null };

  const shared = new SharedGpsProvider(
    new AndroidSharedLocationProvider(nativeProvider, {
      watchBackgroundPosition: async (_options, onSample) => {
        backgroundWatchStarted += 1;
        bgHandle.emit = onSample;
        return () => undefined;
      },
      watchForegroundPosition: async () => {
        foregroundWatchStarted += 1;
        return () => undefined;
      },
    })
  );

  assert.equal(shared.supportsReliableBackgroundTracking, true);

  const receivedSamples: GpsSample[] = [];
  const receivedErrors: GpsError[] = [];
  const stop = shared.startWatching(
    {
      targetIntervalMs: 4000,
      highAccuracy: true,
      background: true,
      distanceFilterMeters: 0,
    },
    {
      onSample: (sample) => receivedSamples.push(sample),
      onError: (err) => receivedErrors.push(err),
    }
  );

  await new Promise((r) => setTimeout(r, 30));

  assert.equal(mock.startCalls, 0);
  assert.deepEqual(mock.requestCalls, [['location', 'notifications']]);
  assert.equal(backgroundWatchStarted, 1);
  assert.equal(foregroundWatchStarted, 0);
  assert.ok(bgHandle.emit);

  bgHandle.emit(makeSample(now));
  assert.equal(receivedSamples.length, 1);
  assert.equal(receivedErrors.length, 0);

  stop();
});

test('AndroidSharedLocationProvider uses foreground watcher when permission is approximate-only and does not fail background service check', async () => {
  const now = Date.now();
  const nativeProvider = new WaylineNativeGpsProvider({
    plugin: createPermissionOnlyPlugin(
      {
        fineLocation: 'denied',
        coarseLocation: 'granted',
        locationGranted: true,
        notifications: 'granted',
        notificationsRequiredByPlatform: false,
        locationServicesEnabled: true,
      },
      {
        fineLocation: 'denied',
        coarseLocation: 'granted',
        locationGranted: true,
        notifications: 'granted',
        notificationsRequiredByPlatform: false,
        locationServicesEnabled: true,
      }
    ).plugin,
    isNativePlatform: () => true,
    isAndroidPlatform: () => true,
  });

  let backgroundCalls = 0;
  let foregroundCalls = 0;
  const fgHandle: { emit: ((sample: GpsSample) => void) | null } = { emit: null };

  const provider = new AndroidSharedLocationProvider(nativeProvider, {
    watchBackgroundPosition: async () => {
      backgroundCalls += 1;
      return () => undefined;
    },
    watchForegroundPosition: async (_options, onSample) => {
      foregroundCalls += 1;
      fgHandle.emit = onSample;
      return () => undefined;
    },
  });

  const samples: GpsSample[] = [];
  const errors: GpsError[] = [];
  const stop = provider.startWatching(
    { targetIntervalMs: 4000, highAccuracy: true, background: true, distanceFilterMeters: 0 },
    {
      onSample: (sample) => samples.push(sample),
      onError: (err) => errors.push(err),
    }
  );

  await new Promise((r) => setTimeout(r, 30));
  assert.equal(backgroundCalls, 0);
  assert.equal(foregroundCalls, 1);
  assert.ok(fgHandle.emit);

  fgHandle.emit(makeSample(now));
  assert.equal(samples.length, 1);
  assert.equal(errors.length, 0);

  stop();
});

test('AndroidSharedLocationProvider falls back cleanly to foreground watch if BackgroundGeolocation emits startup service error', async () => {
  const now = Date.now();
  const nativeProvider = new WaylineNativeGpsProvider({
    plugin: createPermissionOnlyPlugin(
      {
        fineLocation: 'granted',
        coarseLocation: 'granted',
        locationGranted: true,
        notifications: 'granted',
        notificationsRequiredByPlatform: false,
        locationServicesEnabled: true,
      },
      {
        fineLocation: 'granted',
        coarseLocation: 'granted',
        locationGranted: true,
        notifications: 'granted',
        notificationsRequiredByPlatform: false,
        locationServicesEnabled: true,
      }
    ).plugin,
    isNativePlatform: () => true,
    isAndroidPlatform: () => true,
  });

  let bgStopped = false;
  let foregroundCalls = 0;
  const fgHandle: { emit: ((sample: GpsSample) => void) | null } = { emit: null };

  const provider = new AndroidSharedLocationProvider(nativeProvider, {
    watchBackgroundPosition: async (_options, _onSample, onError) => {
      setTimeout(() => {
        onError({
          code: 'UNKNOWN',
          message: 'Service not running.',
          timestamp: now,
        });
      }, 5);
      return () => {
        bgStopped = true;
      };
    },
    watchForegroundPosition: async (_options, onSample) => {
      foregroundCalls += 1;
      fgHandle.emit = onSample;
      return () => undefined;
    },
  });

  const samples: GpsSample[] = [];
  const errors: GpsError[] = [];
  const stop = provider.startWatching(
    { targetIntervalMs: 4000, highAccuracy: true, background: true, distanceFilterMeters: 0 },
    {
      onSample: (sample) => samples.push(sample),
      onError: (err) => errors.push(err),
    }
  );

  await new Promise((r) => setTimeout(r, 40));
  assert.equal(bgStopped, true);
  assert.equal(foregroundCalls, 1);
  assert.equal(errors.length, 0);
  assert.ok(fgHandle.emit);

  fgHandle.emit(makeSample(now));
  assert.equal(samples.length, 1);

  stop();
});

test('AndroidSharedLocationProvider reports PERMISSION_DENIED when user denies runtime prompt', async () => {
  const nativeProvider = new WaylineNativeGpsProvider({
    plugin: createPermissionOnlyPlugin(
      {
        fineLocation: 'prompt',
        coarseLocation: 'prompt',
        locationGranted: false,
        notifications: 'prompt',
        notificationsRequiredByPlatform: false,
        locationServicesEnabled: true,
      },
      {
        fineLocation: 'denied',
        coarseLocation: 'denied',
        locationGranted: false,
        notifications: 'denied',
        notificationsRequiredByPlatform: false,
        locationServicesEnabled: true,
      }
    ).plugin,
    isNativePlatform: () => true,
    isAndroidPlatform: () => true,
  });

  let watchStarted = 0;
  const provider = new AndroidSharedLocationProvider(nativeProvider, {
    requestPermission: async (): Promise<GpsPermissionStatus> => 'denied',
    watchBackgroundPosition: async () => {
      watchStarted += 1;
      return () => undefined;
    },
    watchForegroundPosition: async () => {
      watchStarted += 1;
      return () => undefined;
    },
  });

  const errors: GpsError[] = [];
  const stop = provider.startWatching(
    { targetIntervalMs: 4000, highAccuracy: true, background: true, distanceFilterMeters: 0 },
    {
      onSample: () => undefined,
      onError: (err) => errors.push(err),
    }
  );

  await new Promise((r) => setTimeout(r, 30));
  assert.equal(watchStarted, 0);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, 'PERMISSION_DENIED');

  stop();
});
