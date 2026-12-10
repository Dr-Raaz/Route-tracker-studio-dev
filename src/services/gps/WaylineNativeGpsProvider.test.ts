import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import type { PluginListenerHandle } from '@capacitor/core';
import {
  isManagedGpsProvider,
  type GpsError,
  type GpsSample,
  type GpsWatchCallbacks,
} from '../../types/gps';
import { IndexedDbService } from '../storage/IndexedDbService';
import { RecordingOwnership, type WebLockManagerLike } from './RecordingOwnership';
import { getPersistenceAlertState, TrackingEngine } from './TrackingEngine';
import { calculateJourneyStatistics, CURRENT_STATISTICS_VERSION } from '../../utils/journeyStats';
import {
  AndroidSharedLocationProvider,
  browserGeolocationProvider,
  capacitorNativeGpsProvider,
  createPlatformGpsProvider,
  createPlatformSharedLocationProvider,
  devTestGpsProvider,
  platformGpsProvider,
  selectPlatformGpsProvider,
  SharedGpsProvider,
} from './GpsProvider';
import {
  createWaylineListenerRegistry,
  mapWaylinePermissionStatus,
  normalizeWaylineError,
  type WaylineGetSamplesOptions,
  type WaylineGetSamplesResult,
  type WaylineGetSessionsOptions,
  type WaylineGetSessionsResult,
  type WaylineLiveShareRotatedCredentials,
  type WaylineLiveShareStatusSnapshot,
  type WaylinePermissionAlias,
  type WaylinePermissionStatus,
  type WaylinePersistedSample,
  type WaylineReconcileOrphanedSessionsResult,
  type WaylineStartTrackingOptions,
  type WaylineStartTrackingResult,
  type WaylineStopTrackingResult,
  type WaylineTrackingErrorEvent,
  type WaylineTrackingPluginInterface,
  type WaylineTrackingStateSnapshot,
} from './WaylineTrackingPlugin';
import { WaylineNativeGpsProvider } from './WaylineNativeGpsProvider';

let dbCounter = 0;
const nextDbName = () => `wayline-native-test-${Date.now()}-${++dbCounter}`;

class TestLockManager implements WebLockManagerLike {
  private held = false;

  async request<T>(
    _name: string,
    _options: { mode: 'exclusive'; ifAvailable: true },
    callback: (lock: Lock | null) => T | PromiseLike<T>
  ): Promise<T> {
    if (this.held) return callback(null);
    this.held = true;
    try {
      return await callback({} as Lock);
    } finally {
      this.held = false;
    }
  }
}

function makeSample(index: number, baseTime: number, intervalMs = 5000): GpsSample {
  return {
    latitude: 37.8 + index * 0.0001,
    longitude: -122.45 + index * 0.0001,
    timestamp: baseTime + index * intervalMs,
    accuracy: 5,
    altitude: 12,
    speed: 2.5,
    heading: 90,
  };
}

function makePersistedSample(
  id: number,
  sessionId: string,
  timestamp: number,
  index: number
): WaylinePersistedSample {
  return {
    id,
    sessionId,
    ordinal: index,
    sampleKey: `k-${id}`,
    latitude: 37.8 + index * 0.0001,
    longitude: -122.45 + index * 0.0001,
    timestamp,
    capturedAt: timestamp + 10,
    elapsedRealtimeNanos: id * 1_000_000_000,
    accuracy: 5,
    altitude: 14,
    verticalAccuracy: 3,
    speed: 2.5,
    speedAccuracy: 0.4,
    bearing: 88,
    bearingAccuracy: 5,
    provider: 'fused',
    source: 'gps',
    isMock: false,
  };
}

class FakeWaylineTrackingPlugin implements WaylineTrackingPluginInterface {
  permissionStatus: WaylinePermissionStatus = {
    fineLocation: 'granted',
    coarseLocation: 'granted',
    locationGranted: true,
    notifications: 'granted',
    notificationsRequiredByPlatform: true,
    locationServicesEnabled: true,
  };
  requestedPermissionCalls: Array<WaylinePermissionAlias[] | undefined> = [];
  permissionRequestOutcome: WaylinePermissionStatus | null = null;

  state: WaylineTrackingStateSnapshot = {
    phase: 'idle',
    activeSessionId: null,
    sampleCount: 0,
    lastSampleTimestampMs: null,
    isLocationAvailable: true,
    lastError: null,
  };

  startCalls: WaylineStartTrackingOptions[] = [];
  stopCalls = 0;
  getSamplesCalls: WaylineGetSamplesOptions[] = [];
  inFlightGetSamplesCount = 0;
  maxConcurrentGetSamplesCount = 0;

  readonly samplesBySession = new Map<string, WaylinePersistedSample[]>();

  private stateListeners = new Set<(state: WaylineTrackingStateSnapshot) => void>();
  private errorListeners = new Set<(error: WaylineTrackingErrorEvent) => void>();
  public removedListenersCount = 0;

  onStartTracking?: (
    options: WaylineStartTrackingOptions
  ) => Promise<WaylineStartTrackingResult> | WaylineStartTrackingResult;
  onStopTracking?: () => Promise<WaylineStopTrackingResult> | WaylineStopTrackingResult;
  onGetTrackingState?: () =>
    | Promise<WaylineTrackingStateSnapshot>
    | WaylineTrackingStateSnapshot;
  onGetSamples?: (
    options: WaylineGetSamplesOptions
  ) => Promise<WaylineGetSamplesResult> | WaylineGetSamplesResult;
  onGetSessions?: (
    options?: WaylineGetSessionsOptions
  ) => Promise<WaylineGetSessionsResult> | WaylineGetSessionsResult;

  get activeStateListenerCount(): number {
    return this.stateListeners.size;
  }

  get activeErrorListenerCount(): number {
    return this.errorListeners.size;
  }

  emitState(snapshot: WaylineTrackingStateSnapshot): void {
    this.state = snapshot;
    for (const listener of [...this.stateListeners]) {
      listener(snapshot);
    }
  }

  emitError(event: WaylineTrackingErrorEvent): void {
    for (const listener of [...this.errorListeners]) {
      listener(event);
    }
  }

  pushSample(sessionId: string, sample: WaylinePersistedSample): void {
    const existing = this.samplesBySession.get(sessionId) ?? [];
    existing.push(sample);
    this.samplesBySession.set(sessionId, existing);
  }

  async startLiveSharing() {
    return { started: false };
  }

  async stopLiveSharing() {
    return { stopped: true };
  }

  async startFamilyLiveSharing() {
    return { started: false };
  }

  async stopFamilyLiveSharing() {
    return { stopped: true };
  }

  async updateLiveSharingAuth() {
    return { updated: false };
  }

  async clearLiveSharingAuth() {
    return { cleared: true };
  }

  async getLiveSharingCredentials() {
    return { available: false };
  }

  async getLiveSharingStatus() {
    return {
      gpsStage: 'idle' as const,
      gpsError: null,
      locationAvailable: true,
      chatSessionCount: 0,
      chatPublishStage: 'idle' as const,
      chatLastPublishedAt: null,
      chatError: null,
      familyEnabled: false,
      familyPublishStage: 'idle' as const,
      familyLastPublishedAt: null,
      familyError: null,
    };
  }

  async checkPermissions(): Promise<WaylinePermissionStatus> {
    return { ...this.permissionStatus };
  }

  async requestPermissions(options?: {
    permissions?: WaylinePermissionAlias[];
  }): Promise<WaylinePermissionStatus> {
    this.requestedPermissionCalls.push(options?.permissions);
    if (this.permissionRequestOutcome) {
      this.permissionStatus = { ...this.permissionRequestOutcome };
    }
    return { ...this.permissionStatus };
  }

  async startTracking(
    options: WaylineStartTrackingOptions
  ): Promise<WaylineStartTrackingResult> {
    this.startCalls.push(options);
    if (this.onStartTracking) {
      return this.onStartTracking(options);
    }
    if (!this.samplesBySession.has(options.sessionId)) {
      this.samplesBySession.set(options.sessionId, []);
    }
    this.state = {
      phase: 'recording',
      activeSessionId: options.sessionId,
      sampleCount: this.samplesBySession.get(options.sessionId)?.length ?? 0,
      lastSampleTimestampMs: null,
      isLocationAvailable: true,
      lastError: null,
    };
    return {
      dispatched: true,
      started: true,
      alreadyActive: false,
      outcome: 'dispatched',
      sessionId: options.sessionId,
      sessionName: options.sessionName ?? 'GPS Journey',
      state: { ...this.state },
    };
  }

  async stopTracking(): Promise<WaylineStopTrackingResult> {
    this.stopCalls++;
    if (this.onStopTracking) {
      return this.onStopTracking();
    }
    this.state = {
      phase: 'idle',
      activeSessionId: null,
      sampleCount: 0,
      lastSampleTimestampMs: null,
      isLocationAvailable: true,
      lastError: null,
    };
    return {
      stopped: true,
      outcome: 'dispatched',
      state: { ...this.state },
    };
  }

  async getTrackingState(): Promise<WaylineTrackingStateSnapshot> {
    if (this.onGetTrackingState) {
      return this.onGetTrackingState();
    }
    return { ...this.state };
  }

  async getSamples(options: WaylineGetSamplesOptions): Promise<WaylineGetSamplesResult> {
    this.getSamplesCalls.push(options);
    this.inFlightGetSamplesCount++;
    if (this.inFlightGetSamplesCount > this.maxConcurrentGetSamplesCount) {
      this.maxConcurrentGetSamplesCount = this.inFlightGetSamplesCount;
    }
    try {
      if (this.onGetSamples) {
        return await this.onGetSamples(options);
      }
      return this.defaultGetSamples(options);
    } finally {
      this.inFlightGetSamplesCount--;
    }
  }

  async getSessions(options?: WaylineGetSessionsOptions): Promise<WaylineGetSessionsResult> {
    if (this.onGetSessions) {
      return this.onGetSessions(options);
    }
    return {
      count: 0,
      sessions: [],
      state: { ...this.state },
    };
  }

  async reconcileOrphanedSessions(): Promise<WaylineReconcileOrphanedSessionsResult> {
    return {
      reconciledCount: 0,
      reconciledSessionIds: [],
      reconciledSessions: [],
      activeSessionId: this.state.activeSessionId,
      state: { ...this.state },
    };
  }

  defaultGetSamples(options: WaylineGetSamplesOptions): WaylineGetSamplesResult {
    const all = this.samplesBySession.get(options.sessionId);
    if (!all) {
      const err = new Error(`Tracking session '${options.sessionId}' does not exist.`);
      (err as unknown as { code: string }).code = 'SESSION_NOT_FOUND';
      throw err;
    }
    const afterId = options.afterSampleId ?? 0;
    const limit = options.limit ?? 100;
    const filtered = all.filter((s) => s.id > afterId).sort((a, b) => a.id - b.id);
    const page = filtered.slice(0, limit);
    const hasMore = filtered.length > limit;
    const nextAfterSampleId = page.reduce((max, s) => Math.max(max, s.id), afterId);
    return {
      sessionId: options.sessionId,
      afterSampleId: afterId,
      nextAfterSampleId,
      hasMore,
      count: page.length,
      samples: page,
    };
  }

  async addListener(
    eventName: 'trackingStateChanged',
    listenerFunc: (state: WaylineTrackingStateSnapshot) => void
  ): Promise<PluginListenerHandle>;
  async addListener(
    eventName: 'trackingError',
    listenerFunc: (error: WaylineTrackingErrorEvent) => void
  ): Promise<PluginListenerHandle>;
  async addListener(
    eventName: 'liveShareStatusChanged',
    listenerFunc: (status: WaylineLiveShareStatusSnapshot) => void
  ): Promise<PluginListenerHandle>;
  async addListener(
    eventName: 'liveShareCredentialsRotated',
    listenerFunc: (credentials: WaylineLiveShareRotatedCredentials) => void
  ): Promise<PluginListenerHandle>;
  async addListener(
    eventName:
      | 'trackingStateChanged'
      | 'trackingError'
      | 'liveShareStatusChanged'
      | 'liveShareCredentialsRotated',
    listenerFunc:
      | ((state: WaylineTrackingStateSnapshot) => void)
      | ((error: WaylineTrackingErrorEvent) => void)
      | ((status: WaylineLiveShareStatusSnapshot) => void)
      | ((credentials: WaylineLiveShareRotatedCredentials) => void)
  ): Promise<PluginListenerHandle> {
    if (eventName === 'trackingStateChanged') {
      const fn = listenerFunc as (state: WaylineTrackingStateSnapshot) => void;
      this.stateListeners.add(fn);
      return {
        remove: async () => {
          if (this.stateListeners.delete(fn)) {
            this.removedListenersCount++;
          }
        },
      };
    }
    if (eventName === 'trackingError') {
      const fn = listenerFunc as (error: WaylineTrackingErrorEvent) => void;
      this.errorListeners.add(fn);
      return {
        remove: async () => {
          if (this.errorListeners.delete(fn)) {
            this.removedListenersCount++;
          }
        },
      };
    }
    return { remove: async () => undefined };
  }

  async removeAllListeners(): Promise<void> {
    this.removedListenersCount += this.stateListeners.size + this.errorListeners.size;
    this.stateListeners.clear();
    this.errorListeners.clear();
  }
}

test('WaylineTrackingPlugin permission mapping and native error normalization preserve granularity and nativeCode', () => {
  assert.equal(
    mapWaylinePermissionStatus({
      fineLocation: 'granted',
      coarseLocation: 'granted',
      locationGranted: true,
      notifications: 'granted',
      notificationsRequiredByPlatform: true,
      locationServicesEnabled: true,
    }),
    'granted'
  );

  assert.equal(
    mapWaylinePermissionStatus({
      fineLocation: 'denied',
      coarseLocation: 'granted',
      locationGranted: true,
      notifications: 'denied',
      notificationsRequiredByPlatform: true,
      locationServicesEnabled: true,
    }),
    'approximate'
  );

  assert.equal(
    mapWaylinePermissionStatus({
      fineLocation: 'denied',
      coarseLocation: 'denied',
      locationGranted: false,
      notifications: 'denied',
      notificationsRequiredByPlatform: false,
      locationServicesEnabled: true,
    }),
    'denied'
  );

  assert.equal(
    mapWaylinePermissionStatus({
      fineLocation: 'prompt-with-rationale',
      coarseLocation: 'prompt',
      locationGranted: false,
      notifications: 'prompt',
      notificationsRequiredByPlatform: true,
      locationServicesEnabled: true,
    }),
    'prompt'
  );

  const fgRestricted = normalizeWaylineError(
    {
      code: 'FOREGROUND_START_NOT_ALLOWED',
      message: 'App must be in foreground to start location service.',
    },
    12345
  );
  assert.equal(fgRestricted.code, 'POSITION_UNAVAILABLE');
  assert.equal(fgRestricted.nativeCode, 'FOREGROUND_START_NOT_ALLOWED');
  assert.equal(fgRestricted.timestamp, 12345);

  const permMissing = normalizeWaylineError(
    {
      message: 'Permission missing',
      data: { error: { code: 'PERMISSION_MISSING', message: 'Grant location permission.' } },
    },
    12346
  );
  assert.equal(permMissing.code, 'PERMISSION_DENIED');
  assert.equal(permMissing.nativeCode, 'PERMISSION_MISSING');
  assert.equal(permMissing.message, 'Grant location permission.');

  const conflict = normalizeWaylineError({
    code: 'SESSION_CONFLICT',
    message: "Tracking session 'other-id' is already active.",
  });
  assert.equal(conflict.code, 'UNKNOWN');
  assert.equal(conflict.nativeCode, 'SESSION_CONFLICT');
});

test('WaylineNativeGpsProvider requests location and Android 13+ notifications without background location permission', async () => {
  const plugin = new FakeWaylineTrackingPlugin();
  plugin.permissionStatus = {
    fineLocation: 'prompt',
    coarseLocation: 'prompt',
    locationGranted: false,
    notifications: 'prompt',
    notificationsRequiredByPlatform: true,
    locationServicesEnabled: true,
  };
  plugin.permissionRequestOutcome = {
    fineLocation: 'denied',
    coarseLocation: 'granted',
    locationGranted: true,
    notifications: 'denied',
    notificationsRequiredByPlatform: true,
    locationServicesEnabled: true,
  };

  const baseTime = Date.now() - 10_000;
  const provider = new WaylineNativeGpsProvider({
    plugin,
    isNativePlatform: () => true,
    isAndroidPlatform: () => true,
    initialPositionFetcher: async () => makeSample(0, baseTime),
    pollIntervalMs: 40,
  });

  assert.equal(provider.supportsReliableBackgroundTracking, true);
  assert.equal(await provider.checkPermission(), 'prompt');

  const handle = await provider.startManagedWatch(
    {
      targetIntervalMs: 5000,
      highAccuracy: true,
      background: true,
      sessionId: 'sess-perm-1',
    },
    { onSample: () => {}, onError: () => {} }
  );

  assert.deepEqual(plugin.requestedPermissionCalls, [['location', 'notifications']]);
  assert.equal(await provider.checkPermission(), 'approximate');

  // Ensure ACCESS_BACKGROUND_LOCATION was never requested
  const flattened = plugin.requestedPermissionCalls.flat();
  assert.equal(flattened.includes('backgroundLocation' as WaylinePermissionAlias), false);

  await handle.stopAndDrain();
  handle.dispose();
});

test('TrackingEngine with WaylineNativeGpsProvider avoids orphaned IndexedDB recordings on native start failures', async (t) => {
  const baseTime = Date.now() - 10_000;
  const locks = new TestLockManager();
  const storage = new IndexedDbService(nextDbName(), new RecordingOwnership(() => locks));
  const ownership = new RecordingOwnership(() => locks);
  const plugin = new FakeWaylineTrackingPlugin();

  const provider = new WaylineNativeGpsProvider({
    plugin,
    isNativePlatform: () => true,
    isAndroidPlatform: () => true,
    initialPositionFetcher: async () => makeSample(0, baseTime),
    pollIntervalMs: 50,
  });

  const engine = new TrackingEngine({ storage, ownership, liveProvider: provider });
  t.after(() => {
    engine.cleanup();
    storage.close();
  });

  const errorCodes = [
    'FOREGROUND_START_NOT_ALLOWED',
    'PERMISSION_MISSING',
    'SESSION_CONFLICT',
    'LOCATION_ENGINE_FAILURE',
  ] as const;

  for (const nativeCode of errorCodes) {
    plugin.onStartTracking = () => {
      const err = new Error(`Native start rejected: ${nativeCode}`);
      (err as unknown as { code: string }).code = nativeCode;
      throw err;
    };

    const started = await engine.startTracking({ useTestMode: false });
    assert.equal(started, false);
    const snap = engine.getSnapshot();
    assert.equal(snap.phase, 'error');
    assert.equal(snap.activeJourneyId, null);
    assert.equal(snap.error?.nativeCode, nativeCode);
    assert.equal((await storage.listJourneys()).length, 0);

    const lease = await ownership.tryAcquire();
    assert.ok(lease, `Ownership lock must be released after ${nativeCode}`);
    await lease.release();
    assert.equal(plugin.activeStateListenerCount, 0);
    assert.equal(plugin.activeErrorListenerCount, 0);
  }
});

test('WaylineNativeGpsProvider confirms dispatched startup via trackingStateChanged, aligns session IDs, paginates Room cursor, handles empty pages, deduplicates, and sorts out-of-order samples', async (t) => {
  let fakeNow = 1_800_000_000_000;
  const locks = new TestLockManager();
  const storage = new IndexedDbService(nextDbName(), new RecordingOwnership(() => locks));
  const ownership = new RecordingOwnership(() => locks);
  const plugin = new FakeWaylineTrackingPlugin();

  plugin.onStartTracking = (options) => {
    plugin.samplesBySession.set(options.sessionId, []);
    plugin.state = {
      phase: 'starting',
      activeSessionId: options.sessionId,
      sampleCount: 0,
      lastSampleTimestampMs: null,
      isLocationAvailable: true,
      lastError: null,
    };
    setTimeout(() => {
      plugin.emitState({
        phase: 'recording',
        activeSessionId: options.sessionId,
        sampleCount: 0,
        lastSampleTimestampMs: null,
        isLocationAvailable: true,
        lastError: null,
      });
    }, 15);
    return {
      dispatched: true,
      started: false,
      alreadyActive: false,
      outcome: 'dispatched',
      sessionId: options.sessionId,
      sessionName: options.sessionName ?? 'GPS Journey',
      state: { ...plugin.state },
    };
  };

  const provider = new WaylineNativeGpsProvider({
    plugin,
    isNativePlatform: () => true,
    isAndroidPlatform: () => true,
    initialPositionFetcher: async () => makeSample(0, fakeNow),
    pollIntervalMs: 30,
    pageLimit: 2,
    now: () => fakeNow,
  });

  const engine = new TrackingEngine({
    storage,
    ownership,
    liveProvider: provider,
    now: () => fakeNow,
  });
  t.after(() => {
    engine.cleanup();
    storage.close();
  });

  const started = await engine.startTracking({ useTestMode: false, customName: 'Native Paginated Run' });
  assert.equal(started, true);
  const activeJourneyId = engine.getSnapshot().activeJourneyId!;
  assert.ok(activeJourneyId);
  assert.equal(plugin.startCalls[0].sessionId, activeJourneyId);

  // Advance clock & insert multi-page out-of-order timestamps + distinct same-timestamp records + duplicate ID re-poll
  fakeNow += 25_000;
  // Page 1 (limit=2): id 1 (t+10s), id 2 (t+5s) -> out-of-order within page, sorted to t+5s then t+10s
  plugin.pushSample(activeJourneyId, makePersistedSample(1, activeJourneyId, fakeNow - 15_000, 2));
  plugin.pushSample(activeJourneyId, makePersistedSample(2, activeJourneyId, fakeNow - 20_000, 1));
  // Page 2 (limit=2): id 3 (t+15s) and id 4 (t+15s with distinct id/ordinal/sampleKey), id 5 (t+20s)
  plugin.pushSample(activeJourneyId, makePersistedSample(3, activeJourneyId, fakeNow - 10_000, 3));
  plugin.pushSample(activeJourneyId, makePersistedSample(4, activeJourneyId, fakeNow - 10_000, 4));
  plugin.pushSample(activeJourneyId, makePersistedSample(5, activeJourneyId, fakeNow - 5_000, 5));

  plugin.emitState({
    phase: 'recording',
    activeSessionId: activeJourneyId,
    sampleCount: 5,
    lastSampleTimestampMs: fakeNow - 5_000,
    isLocationAvailable: true,
    lastError: null,
  });

  // Wait for multi-page drain (initial + ids 1..5 = 6 samples)
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Timed out waiting for paginated samples')), 1500);
    const unsub = engine.subscribe((snap) => {
      if (snap.rawSamples.length >= 6) {
        clearTimeout(timeout);
        unsub();
        resolve();
      }
    });
  });

  // Also allow an empty poll cycle (`samples: [], hasMore: false`)
  await new Promise((r) => setTimeout(r, 45));

  // Final stop triggers native stop -> waits for idle -> final drain
  fakeNow += 5_000;
  let releaseStop!: () => void;
  plugin.onStopTracking = async () => {
    plugin.emitState({
      phase: 'stopping',
      activeSessionId: activeJourneyId,
      sampleCount: 5,
      lastSampleTimestampMs: fakeNow - 10_000,
      isLocationAvailable: true,
      lastError: null,
    });
    // Native service flushes one final sample (id 6) before reaching idle
    setTimeout(() => {
      plugin.pushSample(activeJourneyId, makePersistedSample(6, activeJourneyId, fakeNow, 6));
      plugin.emitState({
        phase: 'idle',
        activeSessionId: null,
        sampleCount: 0,
        lastSampleTimestampMs: null,
        isLocationAvailable: true,
        lastError: null,
      });
      releaseStop?.();
    }, 20);
    return {
      stopped: true,
      outcome: 'dispatched',
      state: { ...plugin.state },
    };
  };

  const stopPromise = engine.stopTracking();
  await new Promise<void>((r) => {
    releaseStop = r;
  });

  const saved = await stopPromise;
  assert.ok(saved);
  assert.equal(saved.id, activeJourneyId);
  assert.equal(saved.status, 'completed');
  // Initial (1) + 5 distinct chronological Room samples (id 2, 1, 3, 4, 5) + final drained (id 6) = 7
  assert.equal(saved.sampleCount, 7);
  assert.deepEqual(
    saved.rawSamples.map((s) => s.timestamp),
    [
      1_800_000_000_000,
      1_800_000_005_000,
      1_800_000_010_000,
      1_800_000_015_000,
      1_800_000_015_000,
      1_800_000_020_000,
      1_800_000_030_000,
    ]
  );
  assert.equal(plugin.activeStateListenerCount, 0);
  assert.equal(plugin.activeErrorListenerCount, 0);
});

test('WaylineNativeGpsProvider catches up Room samples older than 120s after WebView background suspension', async (t) => {
  let fakeNow = 1_800_000_000_000;
  const locks = new TestLockManager();
  const storage = new IndexedDbService(nextDbName(), new RecordingOwnership(() => locks));
  const ownership = new RecordingOwnership(() => locks);
  const plugin = new FakeWaylineTrackingPlugin();
  const resumeHolder: { trigger: (() => void) | null } = { trigger: null };

  const provider = new WaylineNativeGpsProvider({
    plugin,
    isNativePlatform: () => true,
    isAndroidPlatform: () => true,
    initialPositionFetcher: async () => makeSample(0, fakeNow),
    pollIntervalMs: 10_000, // Long poll interval; catch-up relies on visibility resume + final drain
    now: () => fakeNow,
    subscribeVisibility: (onVisible) => {
      resumeHolder.trigger = onVisible;
      return () => {
        resumeHolder.trigger = null;
      };
    },
  });

  const engine = new TrackingEngine({
    storage,
    ownership,
    liveProvider: provider,
    now: () => fakeNow,
  });
  t.after(() => {
    engine.cleanup();
    storage.close();
  });

  assert.equal(await engine.startTracking({ useTestMode: false }), true);
  const sessionId = engine.getSnapshot().activeJourneyId!;

  // Simulate 5 minutes passing while WebView was suspended in background
  const sessionStart = fakeNow;
  fakeNow += 300_000;
  plugin.pushSample(sessionId, makePersistedSample(1, sessionId, sessionStart + 30_000, 1));
  plugin.pushSample(sessionId, makePersistedSample(2, sessionId, sessionStart + 120_000, 2));
  plugin.pushSample(sessionId, makePersistedSample(3, sessionId, sessionStart + 240_000, 3));

  resumeHolder.trigger?.();

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for catch-up samples')), 1500);
    const unsub = engine.subscribe((snap) => {
      if (snap.rawSamples.length === 4) {
        clearTimeout(timer);
        unsub();
        resolve();
      }
    });
  });

  assert.equal(engine.getSnapshot().error, null);
  const saved = await engine.stopTracking();
  assert.ok(saved);
  assert.equal(saved.sampleCount, 4);
});

test('WaylineNativeGpsProvider guarantees single-flight non-overlapping polls, listener cleanup across re-registration, and stale session isolation', async () => {
  const fakeNow = 1_800_000_000_000;
  const plugin = new FakeWaylineTrackingPlugin();
  const visibilityHolder: { trigger: (() => void) | null } = { trigger: null };

  let releaseSlowPoll!: () => void;
  let slowPollGate: Promise<void> | null = new Promise<void>((resolve) => {
    releaseSlowPoll = resolve;
  });

  plugin.onGetSamples = async (options) => {
    if (slowPollGate) {
      const gate = slowPollGate;
      slowPollGate = null;
      await gate;
    }
    return {
      sessionId: options.sessionId,
      afterSampleId: options.afterSampleId ?? 0,
      nextAfterSampleId: 1,
      hasMore: false,
      count: 1,
      samples: [makePersistedSample(1, options.sessionId, fakeNow + 5000, 1)],
    };
  };

  const provider = new WaylineNativeGpsProvider({
    plugin,
    isNativePlatform: () => true,
    isAndroidPlatform: () => true,
    initialPositionFetcher: async () => makeSample(0, fakeNow),
    pollIntervalMs: 15,
    now: () => fakeNow + 20_000,
    subscribeVisibility: (onVisible) => {
      visibilityHolder.trigger = onVisible;
      return () => {
        visibilityHolder.trigger = null;
      };
    },
  });

  const sessionASamples: GpsSample[] = [];
  const callbacksA: GpsWatchCallbacks = {
    onSample: (s) => sessionASamples.push(s),
    onError: () => {},
  };

  const handleA = await provider.startManagedWatch(
    { targetIntervalMs: 5000, highAccuracy: true, sessionId: 'sess-A' },
    callbacksA
  );

  // Trigger concurrent poll requests while first getSamples is blocked
  visibilityHolder.trigger?.();
  plugin.emitState({
    phase: 'recording',
    activeSessionId: 'sess-A',
    sampleCount: 1,
    lastSampleTimestampMs: fakeNow + 5000,
    isLocationAvailable: true,
    lastError: null,
  });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(plugin.maxConcurrentGetSamplesCount, 1);

  // Dispose session A and start session B BEFORE session A's slow getSamples resolves
  handleA.dispose();
  const sessionBSamples: GpsSample[] = [];
  plugin.onGetSamples = async (options) => {
    if (options.sessionId === 'sess-A') {
      return {
        sessionId: 'sess-A',
        afterSampleId: 0,
        nextAfterSampleId: 1,
        hasMore: false,
        count: 1,
        samples: [makePersistedSample(1, 'sess-A', fakeNow + 5000, 1)],
      };
    }
    return {
      sessionId: 'sess-B',
      afterSampleId: 0,
      nextAfterSampleId: 2,
      hasMore: false,
      count: 1,
      samples: [makePersistedSample(2, 'sess-B', fakeNow + 15_000, 2)],
    };
  };

  const handleB = await provider.startManagedWatch(
    { targetIntervalMs: 5000, highAccuracy: true, sessionId: 'sess-B' },
    {
      onSample: (s) => sessionBSamples.push(s),
      onError: () => {},
    }
  );

  releaseSlowPoll();
  await new Promise((r) => setTimeout(r, 40));

  // Stale session A poll did NOT leak into session A after dispose or into session B
  assert.equal(sessionASamples.length, 0);
  assert.equal(sessionBSamples.length, 1);
  assert.equal(sessionBSamples[0].timestamp, fakeNow + 15_000);
  assert.equal(plugin.activeStateListenerCount, 1);
  assert.equal(plugin.activeErrorListenerCount, 1);

  await handleB.stopAndDrain();
  handleB.dispose();
  assert.equal(plugin.activeStateListenerCount, 0);
  assert.equal(plugin.activeErrorListenerCount, 0);

  // Also test createWaylineListenerRegistry async-handle deduplication
  let resolveSlowSubscribe!: (handle: PluginListenerHandle) => void;
  let removedSlowHandle = false;
  const registry = createWaylineListenerRegistry();
  const firstReg = registry.register(
    'trackingStateChanged',
    () =>
      new Promise<PluginListenerHandle>((resolve) => {
        resolveSlowSubscribe = resolve;
      })
  );
  await registry.removeAll();
  resolveSlowSubscribe({
    remove: async () => {
      removedSlowHandle = true;
    },
  });
  await firstReg;
  assert.equal(removedSlowHandle, true);
  assert.equal(registry.size(), 0);
});

test('TrackingEngine preserves Room samples on IndexedDB failure and completes on retryPersistence without duplication, and fails stop cleanly if final drain fails', async (t) => {
  const fakeNow = 1_800_000_000_000;
  const locks = new TestLockManager();
  const realStorage = new IndexedDbService(nextDbName(), new RecordingOwnership(() => locks));
  const ownership = new RecordingOwnership(() => locks);
  const plugin = new FakeWaylineTrackingPlugin();

  let failOrdinal1Once = true;
  const flakyStorage: typeof realStorage = Object.create(realStorage);
  flakyStorage.appendSampleAndMeta = async (journeyId, ordinal, capturedAt, sample, checkpoint) => {
    if (ordinal === 1 && failOrdinal1Once) {
      failOrdinal1Once = false;
      throw new Error('Disk full in IndexedDB');
    }
    return realStorage.appendSampleAndMeta(journeyId, ordinal, capturedAt, sample, checkpoint);
  };

  const provider = new WaylineNativeGpsProvider({
    plugin,
    isNativePlatform: () => true,
    isAndroidPlatform: () => true,
    initialPositionFetcher: async () => makeSample(0, fakeNow),
    pollIntervalMs: 25,
    now: () => fakeNow + 20_000,
  });

  const engine = new TrackingEngine({
    storage: flakyStorage,
    ownership,
    liveProvider: provider,
    now: () => fakeNow + 20_000,
  });
  t.after(() => {
    engine.cleanup();
    realStorage.close();
  });

  assert.equal(await engine.startTracking({ useTestMode: false }), true);
  const sessionId = engine.getSnapshot().activeJourneyId!;
  plugin.pushSample(sessionId, makePersistedSample(1, sessionId, fakeNow + 5000, 1));
  plugin.pushSample(sessionId, makePersistedSample(2, sessionId, fakeNow + 10_000, 2));

  // Wait for IndexedDB write failure to surface
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for persistenceError')), 1500);
    const unsub = engine.subscribe((snap) => {
      if (snap.persistenceError !== null) {
        clearTimeout(timer);
        unsub();
        resolve();
      }
    });
  });

  // Retry succeeds and saves all 3 samples without losing Room samples
  const saved = await engine.stopTracking();
  assert.ok(saved);
  assert.equal(saved.sampleCount, 3);
  assert.equal((await realStorage.getJourneySnapshot(saved.id))?.records.length, 3);

  // Also test failed final getSamples during stopTracking -> stopTracking rejects and retryPersistence completes
  assert.equal(await engine.startTracking({ useTestMode: false }), true);
  const session2 = engine.getSnapshot().activeJourneyId!;
  plugin.pushSample(session2, makePersistedSample(10, session2, fakeNow + 15_000, 1));

  let failFinalDrainOnce = true;
  const origGetSamples = plugin.getSamples.bind(plugin);
  plugin.onGetSamples = async (opts) => {
    if (plugin.stopCalls > 0 && failFinalDrainOnce) {
      failFinalDrainOnce = false;
      const err = new Error('Room database locked during final drain');
      (err as unknown as { code: string }).code = 'PERSISTENCE_FAILURE';
      throw err;
    }
    plugin.onGetSamples = undefined;
    return origGetSamples(opts);
  };

  await assert.rejects(
    () => engine.stopTracking(),
    (err: unknown) =>
      typeof err === 'object' &&
      err !== null &&
      'message' in err &&
      String((err as { message: unknown }).message).includes('Room database locked during final drain')
  );
  assert.equal(engine.getSnapshot().phase, 'error');
  assert.equal(engine.getSnapshot().error?.nativeCode, 'PERSISTENCE_FAILURE');

  const retried = await engine.retryPersistence();
  assert.ok(retried);
  assert.equal(retried.status, 'completed');
  assert.equal(retried.sampleCount, 2);
});

test('Controlled provider integration selects WaylineNativeGpsProvider on native Android and preserves iOS/Web fallbacks and conflict-free live sharing', () => {
  assert.equal(platformGpsProvider.kind, 'browser-geolocation'); // non-native test env uses browser fallback
  assert.equal(capacitorNativeGpsProvider.kind, 'capacitor-native');
  assert.equal(browserGeolocationProvider.kind, 'browser-geolocation');
  assert.equal(devTestGpsProvider.kind, 'dev-test-route');
  assert.equal(selectPlatformGpsProvider('default'), browserGeolocationProvider);
  assert.equal(selectPlatformGpsProvider('browser'), browserGeolocationProvider);
  assert.equal(selectPlatformGpsProvider('wayline-native'), browserGeolocationProvider);
  assert.equal(selectPlatformGpsProvider('capacitor-legacy'), browserGeolocationProvider);

  const androidEnv = { isNativePlatform: () => true, getPlatform: () => 'android' };
  const iosEnv = { isNativePlatform: () => true, getPlatform: () => 'ios' };
  const webEnv = { isNativePlatform: () => false, getPlatform: () => 'web' };

  const androidDefault = selectPlatformGpsProvider('default', androidEnv);
  assert.equal(androidDefault.kind, 'capacitor-native');
  assert.equal(isManagedGpsProvider(androidDefault), true);

  const androidEngineProvider = createPlatformGpsProvider('default', androidEnv);
  assert.equal(androidEngineProvider, androidDefault);
  assert.equal(isManagedGpsProvider(androidEngineProvider), true);

  const androidSharedProvider = createPlatformSharedLocationProvider('default', androidEnv);
  assert.equal(androidSharedProvider.supportsReliableBackgroundTracking, true);
  assert.equal(isManagedGpsProvider(androidSharedProvider), false);

  assert.equal(selectPlatformGpsProvider('default', iosEnv), capacitorNativeGpsProvider);
  assert.equal(selectPlatformGpsProvider('capacitor-legacy', androidEnv), capacitorNativeGpsProvider);
  assert.equal(selectPlatformGpsProvider('default', webEnv), browserGeolocationProvider);
});

test('WaylineNativeGpsProvider preserves out-of-order samples across page boundaries, late Room insertions, stop-time late samples, duplicate polls, and canonical statistics', async (t) => {
  let fakeNow = 1_800_000_000_000;
  const locks = new TestLockManager();
  const storage = new IndexedDbService(nextDbName(), new RecordingOwnership(() => locks));
  const ownership = new RecordingOwnership(() => locks);
  const plugin = new FakeWaylineTrackingPlugin();

  const initialSample = makeSample(0, fakeNow); // 1_800_000_000_000 (idx 0)
  const provider = new WaylineNativeGpsProvider({
    plugin,
    isNativePlatform: () => true,
    isAndroidPlatform: () => true,
    initialPositionFetcher: async () => initialSample,
    pollIntervalMs: 30,
    pageLimit: 2,
    now: () => fakeNow,
  });

  const engine = new TrackingEngine({
    storage,
    ownership,
    liveProvider: provider,
    now: () => fakeNow,
  });
  t.after(() => {
    engine.cleanup();
    storage.close();
  });

  assert.equal(await engine.startTracking({ useTestMode: false, customName: 'Out-of-order Integrity Run' }), true);
  const sessionId = engine.getSnapshot().activeJourneyId!;

  // Advance clock 40s and push samples across 3 pages where timestamps are out-of-order BOTH within AND across pages
  fakeNow += 40_000;
  const tBase = 1_800_000_000_000;
  // Page 1 (ids 1, 2): t+10s, t+30s
  plugin.pushSample(sessionId, { ...makePersistedSample(1, sessionId, tBase + 10_000, 2), speed: 3.1 });
  plugin.pushSample(sessionId, { ...makePersistedSample(2, sessionId, tBase + 30_000, 5), speed: 6.4 });
  // Page 2 (ids 3, 4): t+20s (earlier than id 2!), t+5s (earlier than id 1!)
  plugin.pushSample(sessionId, { ...makePersistedSample(3, sessionId, tBase + 20_000, 4), speed: 4.5 });
  plugin.pushSample(sessionId, { ...makePersistedSample(4, sessionId, tBase + 5_000, 1), speed: 2.0 });

  plugin.emitState({
    phase: 'recording',
    activeSessionId: sessionId,
    sampleCount: 4,
    lastSampleTimestampMs: tBase + 30_000,
    isLocationAvailable: true,
    lastError: null,
  });

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for cross-page drain')), 1500);
    const unsub = engine.subscribe((snap) => {
      if (snap.rawSamples.length === 5) {
        clearTimeout(timer);
        unsub();
        resolve();
      }
    });
  });

  // Verify duplicate polling produces zero duplicate deliveries and chronological ordering is exact
  const pollsBeforeWait = plugin.getSamplesCalls.length;
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(plugin.getSamplesCalls.length > pollsBeforeWait);
  assert.equal(engine.getSnapshot().rawSamples.length, 5);
  assert.equal(engine.getSnapshot().latestSample?.timestamp, tBase + 30_000);
  assert.equal(engine.getSnapshot().currentSpeedMps, 6.4);

  // NOW simulate a LATER Room insertion (id 5) with an EARLIER timestamp (t+15s) than id 2 (t+30s)!
  const lateSample = { ...makePersistedSample(5, sessionId, tBase + 15_000, 3), speed: 1.2 };
  plugin.pushSample(sessionId, lateSample);
  plugin.emitState({
    phase: 'recording',
    activeSessionId: sessionId,
    sampleCount: 5,
    lastSampleTimestampMs: tBase + 15_000,
    isLocationAvailable: true,
    lastError: null,
  });

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for late Room sample')), 1500);
    const unsub = engine.subscribe((snap) => {
      if (snap.rawSamples.length === 6) {
        clearTimeout(timer);
        unsub();
        resolve();
      }
    });
  });

  // Live latestSample and currentSpeedMps must remain at the chronologically newest point (t+30s, 6.4 m/s)
  assert.equal(engine.getSnapshot().latestSample?.timestamp, tBase + 30_000);
  assert.equal(engine.getSnapshot().currentSpeedMps, 6.4);
  assert.deepEqual(
    engine.getSnapshot().rawSamples.map((s) => s.timestamp),
    [tBase, tBase + 5_000, tBase + 10_000, tBase + 15_000, tBase + 20_000, tBase + 30_000]
  );

  // During stop, native service flushes BOTH a late out-of-order sample (t+25s) AND a final monotonic sample (t+45s)
  fakeNow += 5_000;
  plugin.onStopTracking = async () => {
    plugin.pushSample(sessionId, { ...makePersistedSample(6, sessionId, tBase + 25_000, 5), speed: 5.2 });
    plugin.pushSample(sessionId, { ...makePersistedSample(7, sessionId, tBase + 45_000, 7), speed: 7.0 });
    plugin.emitState({
      phase: 'idle',
      activeSessionId: null,
      sampleCount: 0,
      lastSampleTimestampMs: null,
      isLocationAvailable: true,
      lastError: null,
    });
    return {
      stopped: true,
      outcome: 'dispatched',
      state: { ...plugin.state },
    };
  };

  const saved = await engine.stopTracking();
  assert.ok(saved);
  assert.equal(saved.status, 'completed');
  assert.equal(saved.sampleCount, 8);

  const expectedTimestamps = [
    tBase,
    tBase + 5_000,
    tBase + 10_000,
    tBase + 15_000,
    tBase + 20_000,
    tBase + 25_000,
    tBase + 30_000,
    tBase + 45_000,
  ];
  assert.deepEqual(saved.rawSamples.map((s) => s.timestamp), expectedTimestamps);

  // Verify IndexedDB snapshot matches chronological order and exact canonical statistics
  const storedSnapshot = await storage.getJourneySnapshot(saved.id);
  assert.ok(storedSnapshot);
  assert.equal(storedSnapshot.records.length, 8);
  assert.deepEqual(storedSnapshot.rawSamples.map((s) => s.timestamp), expectedTimestamps);

  const expectedStats = calculateJourneyStatistics(
    saved.rawSamples,
    saved.startedAt,
    saved.endedAt!,
    CURRENT_STATISTICS_VERSION
  );
  assert.equal(saved.distanceMeters, expectedStats.distanceMeters);
  assert.equal(saved.filteredPointCount, expectedStats.filteredPointCount);
  assert.equal(saved.maxSpeedMps, expectedStats.maxSpeedMps);
  assert.deepEqual(saved.startLocation, expectedStats.startLocation);
  assert.deepEqual(saved.endLocation, expectedStats.endLocation);
  assert.deepEqual(saved.previewCoordinates, expectedStats.previewCoordinates);
});

test('WaylineNativeGpsProvider does not advance pagination cursor when multi-page fetch fails mid-drain or is interrupted by stop', async (t) => {
  let fakeNow = 1_800_000_000_000;
  const locks = new TestLockManager();
  const storage = new IndexedDbService(nextDbName(), new RecordingOwnership(() => locks));
  const ownership = new RecordingOwnership(() => locks);
  const plugin = new FakeWaylineTrackingPlugin();

  const provider = new WaylineNativeGpsProvider({
    plugin,
    isNativePlatform: () => true,
    isAndroidPlatform: () => true,
    initialPositionFetcher: async () => makeSample(0, fakeNow),
    pollIntervalMs: 10_000,
    pageLimit: 2,
    now: () => fakeNow + 30_000,
  });

  const engine = new TrackingEngine({
    storage,
    ownership,
    liveProvider: provider,
    now: () => fakeNow + 30_000,
  });
  t.after(() => {
    engine.cleanup();
    storage.close();
  });

  assert.equal(await engine.startTracking({ useTestMode: false }), true);
  const sessionId = engine.getSnapshot().activeJourneyId!;

  fakeNow += 25_000;
  // Page 1: ids 1, 2; Page 2: ids 3, 4 (id 4 has earlier timestamp than id 2)
  plugin.pushSample(sessionId, makePersistedSample(1, sessionId, fakeNow - 20_000, 1));
  plugin.pushSample(sessionId, makePersistedSample(2, sessionId, fakeNow - 10_000, 3));
  plugin.pushSample(sessionId, makePersistedSample(3, sessionId, fakeNow - 5_000, 4));
  plugin.pushSample(sessionId, makePersistedSample(4, sessionId, fakeNow - 15_000, 2));

  // Fail Page 2 (afterSampleId === 2) during first stop attempt -> Page 1 MUST NOT be skipped on retryPersistence!
  let failPage2Once = true;
  plugin.onGetSamples = async (opts) => {
    if ((opts.afterSampleId ?? 0) >= 2 && failPage2Once) {
      failPage2Once = false;
      const err = new Error('Transient Room error on page 2');
      (err as unknown as { code: string }).code = 'PERSISTENCE_FAILURE';
      throw err;
    }
    return plugin.defaultGetSamples(opts);
  };

  await assert.rejects(
    () => engine.stopTracking(),
    (err: unknown) =>
      typeof err === 'object' &&
      err !== null &&
      'message' in err &&
      String((err as { message: unknown }).message).includes('Transient Room error on page 2')
  );

  // Now retryPersistence succeeds and recovers ALL 4 Room samples (including Page 1's ids 1, 2!) + initial = 5
  const saved = await engine.retryPersistence();
  assert.ok(saved);
  assert.equal(saved.status, 'completed');
  assert.equal(saved.sampleCount, 5);
  assert.deepEqual(
    saved.rawSamples.map((s) => s.timestamp),
    [
      1_800_000_000_000,
      fakeNow - 20_000,
      fakeNow - 15_000,
      fakeNow - 10_000,
      fakeNow - 5_000,
    ]
  );

  const snapshot = await storage.getJourneySnapshot(saved.id);
  assert.equal(snapshot?.records.length, 5);
});

test('WaylineNativeGpsProvider preserves Page 1 samples when stopTracking interrupts live multi-page drain before Page 2 completes, and catches up pre-startedAt samples after WebView suspension', async (t) => {
  let fakeNow = 1_800_000_000_000;
  const locks = new TestLockManager();
  const storage = new IndexedDbService(nextDbName(), new RecordingOwnership(() => locks));
  const ownership = new RecordingOwnership(() => locks);
  const plugin = new FakeWaylineTrackingPlugin();
  const resumeHolder: { trigger: (() => void) | null } = { trigger: null };

  let releasePage2!: () => void;
  let page2Gate: Promise<void> | null = null;

  const provider = new WaylineNativeGpsProvider({
    plugin,
    isNativePlatform: () => true,
    isAndroidPlatform: () => true,
    initialPositionFetcher: async () => makeSample(0, fakeNow),
    pollIntervalMs: 10_000,
    pageLimit: 2,
    now: () => fakeNow,
    subscribeVisibility: (onVisible) => {
      resumeHolder.trigger = onVisible;
      return () => {
        resumeHolder.trigger = null;
      };
    },
  });

  const engine = new TrackingEngine({
    storage,
    ownership,
    liveProvider: provider,
    now: () => fakeNow,
  });
  t.after(() => {
    engine.cleanup();
    storage.close();
  });

  assert.equal(await engine.startTracking({ useTestMode: false }), true);
  const sessionId = engine.getSnapshot().activeJourneyId!;

  // Simulate 5 minutes passing while WebView was suspended, with a valid Room sample captured 1s before startedAt
  const tStart = fakeNow;
  fakeNow += 300_000;
  plugin.pushSample(sessionId, makePersistedSample(1, sessionId, tStart - 1_000, 0));
  plugin.pushSample(sessionId, makePersistedSample(2, sessionId, tStart + 10_000, 2));
  plugin.pushSample(sessionId, makePersistedSample(3, sessionId, tStart + 20_000, 3));
  plugin.pushSample(sessionId, makePersistedSample(4, sessionId, tStart + 5_000, 1));

  // Block Page 2 of the resume catch-up poll so we can call stopTracking() while Page 1 was fetched but Page 2 hasn't finished
  let blockedOnce = false;
  let notifyPage2Entered!: () => void;
  const page2Entered = new Promise<void>((resolve) => {
    notifyPage2Entered = resolve;
  });

  plugin.onGetSamples = async (opts) => {
    if ((opts.afterSampleId ?? 0) >= 2 && !blockedOnce) {
      blockedOnce = true;
      page2Gate = new Promise<void>((resolve) => {
        releasePage2 = resolve;
      });
      notifyPage2Entered();
      await page2Gate;
      plugin.onGetSamples = undefined;
    }
    return plugin.defaultGetSamples(opts);
  };

  resumeHolder.trigger?.();
  await page2Entered;

  // Interrupt mid-pagination with stopTracking(), then unblock Page 2
  const stopPromise = engine.stopTracking();
  releasePage2();

  const saved = await stopPromise;
  assert.ok(saved);
  assert.equal(saved.status, 'completed');
  // Initial (tStart) + Page 1 (id 1: tStart-1s, id 2: tStart+10s) + Page 2 (id 3: tStart+20s, id 4: tStart+5s) = 5
  assert.equal(saved.sampleCount, 5);
  assert.deepEqual(
    saved.rawSamples.map((s) => s.timestamp),
    [tStart - 1_000, tStart, tStart + 5_000, tStart + 10_000, tStart + 20_000]
  );
  const stored = await storage.getJourneySnapshot(saved.id);
  assert.equal(stored?.records.length, 5);
});

test('WaylineNativeGpsProvider and TrackingEngine retain distinct native IDs sharing identical timestamps, deduplicate repeated IDs/sampleKeys, survive stop drain, and match canonical statistics', async (t) => {
  let fakeNow = 1_800_000_000_000;
  const locks = new TestLockManager();
  const storage = new IndexedDbService(nextDbName(), new RecordingOwnership(() => locks));
  const ownership = new RecordingOwnership(() => locks);
  const plugin = new FakeWaylineTrackingPlugin();

  const tBase = fakeNow;
  const initialSample = makeSample(0, tBase); // index 0

  const provider = new WaylineNativeGpsProvider({
    plugin,
    isNativePlatform: () => true,
    isAndroidPlatform: () => true,
    initialPositionFetcher: async () => initialSample,
    pollIntervalMs: 30,
    pageLimit: 2,
    now: () => fakeNow,
  });

  const engine = new TrackingEngine({
    storage,
    ownership,
    liveProvider: provider,
    now: () => fakeNow,
  });
  t.after(() => {
    engine.cleanup();
    storage.close();
  });

  assert.equal(await engine.startTracking({ useTestMode: false, customName: 'Same-Timestamp Integrity' }), true);
  const sessionId = engine.getSnapshot().activeJourneyId!;

  // Poll 1:
  // - id 1 (ordinal 2) and id 2 (ordinal 1) share timestamp tBase + 10s (both should be retained, ordered ordinal 1 then ordinal 2)
  // - id 3 (ordinal 3) and id 4 (ordinal 4) both fall inside +10s future tolerance and clamp to same fakeNow (tBase + 30s)
  fakeNow += 30_000;
  const r2: WaylinePersistedSample = { ...makePersistedSample(2, sessionId, tBase + 10_000, 1), speed: 2.2 };
  const r1: WaylinePersistedSample = { ...makePersistedSample(1, sessionId, tBase + 10_000, 2), speed: 3.4 };
  const r3: WaylinePersistedSample = { ...makePersistedSample(3, sessionId, fakeNow + 5_000, 3), speed: 4.1 };
  const r4: WaylinePersistedSample = { ...makePersistedSample(4, sessionId, fakeNow + 8_000, 4), speed: 5.7 };

  plugin.pushSample(sessionId, r1);
  plugin.pushSample(sessionId, r2);
  plugin.pushSample(sessionId, r3);
  plugin.pushSample(sessionId, r4);

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for same-timestamp samples')), 1500);
    const unsub = engine.subscribe((snap) => {
      if (snap.rawSamples.length === 5) {
        clearTimeout(timer);
        unsub();
        resolve();
      }
    });
  });

  // Live snapshot retains ALL 5 (initial + 4 distinct native IDs), sorted deterministically, with latestSample = r4 (ordinal 4, speed 5.7)
  assert.equal(engine.getSnapshot().rawSamples.length, 5);
  assert.equal(engine.getSnapshot().latestSample?.speed, 5.7);
  assert.equal(engine.getSnapshot().currentSpeedMps, 5.7);
  assert.deepEqual(
    engine.getSnapshot().rawSamples.map((s) => s.speed),
    [2.5, 2.2, 3.4, 4.1, 5.7]
  );

  // Repeated polling that re-returns already-seen IDs (id 1, 2) or a duplicate sampleKey under a bogus ID must NOT duplicate
  const origDefault = plugin.defaultGetSamples.bind(plugin);
  plugin.onGetSamples = async (opts) => {
    if ((opts.afterSampleId ?? 0) === 4) {
      return {
        sessionId: opts.sessionId,
        afterSampleId: 4,
        nextAfterSampleId: 4,
        hasMore: false,
        count: 3,
        samples: [
          r1,
          r2,
          { ...r3, id: 999, sampleKey: r3.sampleKey }, // same sampleKey as r3 -> duplicate identity
        ],
      };
    }
    return origDefault(opts);
  };

  await new Promise((r) => setTimeout(r, 90));
  assert.equal(engine.getSnapshot().rawSamples.length, 5);

  // During stop, Room flushes two more distinct same-timestamp records:
  // - id 1005 (ordinal 0, timestamp tBase + 10s, lower ordinal than r2/r1 -> sorts BEFORE r2!)
  // - id 1006 (ordinal 5, timestamp fakeNow = tBase + 30s, matches clamped r3/r4 -> sorts AFTER r4!)
  plugin.onGetSamples = undefined;
  plugin.onStopTracking = async () => {
    plugin.pushSample(sessionId, { ...makePersistedSample(1005, sessionId, tBase + 10_000, 0), speed: 1.9 });
    plugin.pushSample(sessionId, { ...makePersistedSample(1006, sessionId, tBase + 30_000, 5), speed: 8.3 });
    plugin.emitState({
      phase: 'idle',
      activeSessionId: null,
      sampleCount: 0,
      lastSampleTimestampMs: null,
      isLocationAvailable: true,
      lastError: null,
    });
    return {
      stopped: true,
      outcome: 'dispatched',
      state: { ...plugin.state },
    };
  };

  const saved = await engine.stopTracking();
  assert.ok(saved);
  assert.equal(saved.status, 'completed');
  // Initial (1) + 6 distinct native IDs (ids 1..4, 1005, 1006) = 7
  assert.equal(saved.sampleCount, 7);
  assert.deepEqual(
    saved.rawSamples.map((s) => s.timestamp),
    [
      tBase,
      tBase + 10_000,
      tBase + 10_000,
      tBase + 10_000,
      tBase + 30_000,
      tBase + 30_000,
      tBase + 30_000,
    ]
  );
  // Deterministic tie-broken order: initial (2.5) -> ord 0 (1.9) -> ord 1 (2.2) -> ord 2 (3.4) -> ord 3 (4.1) -> ord 4 (5.7) -> ord 5 (8.3)
  assert.deepEqual(
    saved.rawSamples.map((s) => s.speed),
    [2.5, 1.9, 2.2, 3.4, 4.1, 5.7, 8.3]
  );

  // Verify IndexedDB snapshot count and order match identically after save
  const stored = await storage.getJourneySnapshot(saved.id);
  assert.ok(stored);
  assert.equal(stored.records.length, 7);
  assert.deepEqual(stored.rawSamples, saved.rawSamples);

  // Verify canonical statistics consistency
  const canonical = calculateJourneyStatistics(
    saved.rawSamples,
    saved.startedAt,
    saved.endedAt!,
    CURRENT_STATISTICS_VERSION
  );
  assert.equal(saved.sampleCount, canonical.sampleCount);
  assert.equal(saved.filteredPointCount, canonical.filteredPointCount);
  assert.equal(saved.distanceMeters, canonical.distanceMeters);
  assert.equal(saved.maxSpeedMps, 8.3);
  assert.deepEqual(saved.startLocation, canonical.startLocation);
  assert.deepEqual(saved.endLocation, canonical.endLocation);
  assert.deepEqual(saved.previewCoordinates, canonical.previewCoordinates);
});

test('WaylineNativeGpsProvider external notification stop drains remaining Room samples, completes IndexedDB journey, releases ownership, and notifies listeners', async (t) => {
  let fakeNow = 1_800_000_000_000;
  const locks = new TestLockManager();
  const storage = new IndexedDbService(nextDbName(), new RecordingOwnership(() => locks));
  const ownership = new RecordingOwnership(() => locks);
  const plugin = new FakeWaylineTrackingPlugin();

  const tBase = fakeNow;
  const provider = new WaylineNativeGpsProvider({
    plugin,
    isNativePlatform: () => true,
    isAndroidPlatform: () => true,
    initialPositionFetcher: async () => makeSample(0, tBase),
    pollIntervalMs: 25,
    pageLimit: 50,
    now: () => fakeNow,
  });

  const engine = new TrackingEngine({
    storage,
    ownership,
    liveProvider: provider,
    now: () => fakeNow,
  });
  const finalizedEvents: Array<{ id: string; status: string; endedAt: number | null }> = [];
  const unsubFinalized = engine.subscribeJourneyFinalized((journey) => {
    finalizedEvents.push({ id: journey.id, status: journey.status, endedAt: journey.endedAt });
  });
  t.after(() => {
    unsubFinalized();
    engine.cleanup();
    storage.close();
  });

  assert.equal(await engine.startTracking({ useTestMode: false, customName: 'Notif Stop Run' }), true);
  const sessionId = engine.getSnapshot().activeJourneyId!;

  // Deliver live sample 1 and passive live sharing sample verification
  fakeNow += 5_000;
  plugin.pushSample(sessionId, makePersistedSample(1, sessionId, tBase + 5_000, 0));
  const passiveSamples: GpsSample[] = [];
  const unsubPassive = provider.subscribePassiveLocationUpdates({
    onSample: (sample) => passiveSamples.push(sample),
    onError: () => {},
  });
  assert.equal(provider.hasActiveManagedSession(), true);

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for live sample 1')), 1500);
    const unsub = engine.subscribe((snap) => {
      if (snap.rawSamples.length === 2) {
        clearTimeout(timer);
        unsub();
        resolve();
      }
    });
  });
  assert.equal(passiveSamples.length, 1);
  unsubPassive();

  // Simulate Android notification "Stop": Room accepts one final sample, enters stopping -> completed -> idle
  fakeNow += 10_000;
  const authoritativeEndedAt = tBase + 15_000;
  plugin.emitState({
    phase: 'stopping',
    activeSessionId: sessionId,
    sampleCount: 1,
    lastSampleTimestampMs: tBase + 5_000,
    isLocationAvailable: true,
    lastError: null,
  });

  plugin.pushSample(sessionId, makePersistedSample(2, sessionId, authoritativeEndedAt, 1));
  plugin.onGetSessions = async () => ({
    count: 1,
    sessions: [
      {
        sessionId,
        name: 'Notif Stop Run',
        status: 'completed',
        source: 'gps',
        providerKind: 'android-fused-service',
        createdAt: tBase,
        startedAt: tBase,
        endedAt: authoritativeEndedAt,
        durationMs: 15_000,
        checkpointCaptureAt: authoritativeEndedAt,
        updatedAt: authoritativeEndedAt,
        sampleCount: 2,
        sampleRevision: 2,
        isActiveInService: false,
      },
    ],
    state: { ...plugin.state },
  });

  plugin.emitState({
    phase: 'idle',
    activeSessionId: null,
    sampleCount: 0,
    lastSampleTimestampMs: null,
    isLocationAvailable: true,
    lastError: null,
  });

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for external notification stop')), 2000);
    const unsub = engine.subscribe((snap) => {
      if (snap.phase === 'idle' && snap.activeJourneyId === null && finalizedEvents.length === 1) {
        clearTimeout(timer);
        unsub();
        resolve();
      }
    });
  });

  assert.equal(plugin.stopCalls, 0);
  assert.equal(provider.hasActiveManagedSession(), false);
  assert.equal(engine.getSnapshot().phase, 'idle');
  assert.equal(engine.getSnapshot().activeJourneyId, null);
  assert.equal(finalizedEvents.length, 1);
  assert.deepEqual(finalizedEvents[0], {
    id: sessionId,
    status: 'completed',
    endedAt: authoritativeEndedAt,
  });

  const stored = await storage.getJourneySnapshot(sessionId);
  assert.ok(stored);
  assert.equal(stored.metadata.status, 'completed');
  assert.equal(stored.metadata.endedAt, authoritativeEndedAt);
  assert.equal(stored.records.length, 3);
  assert.deepEqual(stored.rawSamples.map((s) => s.timestamp), [
    tBase,
    tBase + 5_000,
    authoritativeEndedAt,
  ]);

  const lease = await ownership.tryAcquire();
  assert.ok(lease);
  await lease.release();
});

test('WaylineNativeGpsProvider forwards location availability changes and finalizes fatal permission revocation as interrupted instead of completed', async (t) => {
  let fakeNow = 1_800_000_000_000;
  const locks = new TestLockManager();
  const storage = new IndexedDbService(nextDbName(), new RecordingOwnership(() => locks));
  const ownership = new RecordingOwnership(() => locks);
  const plugin = new FakeWaylineTrackingPlugin();

  const tBase = fakeNow;
  const provider = new WaylineNativeGpsProvider({
    plugin,
    isNativePlatform: () => true,
    isAndroidPlatform: () => true,
    initialPositionFetcher: async () => makeSample(0, tBase),
    pollIntervalMs: 25,
    pageLimit: 50,
    now: () => fakeNow,
  });

  const engine = new TrackingEngine({
    storage,
    ownership,
    liveProvider: provider,
    now: () => fakeNow,
  });
  const finalizedStatuses: string[] = [];
  const unsubFinalized = engine.subscribeJourneyFinalized((journey) => {
    finalizedStatuses.push(journey.status);
  });
  t.after(() => {
    unsubFinalized();
    engine.cleanup();
    storage.close();
  });

  assert.equal(await engine.startTracking({ useTestMode: false, customName: 'Revoked Permission Run' }), true);
  const sessionId = engine.getSnapshot().activeJourneyId!;

  // Immediate transient availability(false) right after valid initial fix must not falsely flag signal loss
  plugin.emitState({
    phase: 'recording',
    activeSessionId: sessionId,
    sampleCount: 0,
    lastSampleTimestampMs: null,
    isLocationAvailable: false,
    lastError: null,
  });
  assert.equal(engine.getSnapshot().isSignalLost, false);

  // If no valid measurement arrives past the grace window while unavailable, signal loss activates and recovers on availability=true
  fakeNow += 13_000;
  plugin.emitState({
    phase: 'recording',
    activeSessionId: sessionId,
    sampleCount: 0,
    lastSampleTimestampMs: null,
    isLocationAvailable: false,
    lastError: null,
  });
  // Re-emit availability transition once past grace window to verify immediate signal-loss activation
  plugin.emitState({
    phase: 'recording',
    activeSessionId: sessionId,
    sampleCount: 0,
    lastSampleTimestampMs: null,
    isLocationAvailable: true,
    lastError: null,
  });
  plugin.emitState({
    phase: 'recording',
    activeSessionId: sessionId,
    sampleCount: 0,
    lastSampleTimestampMs: null,
    isLocationAvailable: false,
    lastError: null,
  });
  assert.equal(engine.getSnapshot().isSignalLost, true);

  plugin.emitState({
    phase: 'recording',
    activeSessionId: sessionId,
    sampleCount: 0,
    lastSampleTimestampMs: null,
    isLocationAvailable: true,
    lastError: null,
  });
  assert.equal(engine.getSnapshot().isSignalLost, false);

  // One pre-revocation Room sample is pending drain when permission is revoked mid-session
  fakeNow += 8_000;
  const interruptedAt = tBase + 8_000;
  plugin.pushSample(sessionId, makePersistedSample(1, sessionId, interruptedAt, 0));
  plugin.onGetSessions = async () => ({
    count: 1,
    sessions: [
      {
        sessionId,
        name: 'Revoked Permission Run',
        status: 'interrupted',
        source: 'gps',
        providerKind: 'android-fused-service',
        createdAt: tBase,
        startedAt: tBase,
        endedAt: interruptedAt,
        durationMs: 8_000,
        checkpointCaptureAt: interruptedAt,
        updatedAt: interruptedAt,
        sampleCount: 1,
        sampleRevision: 1,
        isActiveInService: false,
      },
    ],
    state: { ...plugin.state },
  });

  plugin.emitError({
    code: 'PERMISSION_MISSING',
    message: 'Location permission was revoked while recording.',
    phase: 'error',
    activeSessionId: sessionId,
  });
  plugin.emitState({
    phase: 'error',
    activeSessionId: sessionId,
    sampleCount: 1,
    lastSampleTimestampMs: interruptedAt,
    isLocationAvailable: false,
    lastError: {
      code: 'PERMISSION_MISSING',
      message: 'Location permission was revoked while recording.',
    },
  });

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for fatal interruption handling')), 2000);
    const unsub = engine.subscribe((snap) => {
      if (snap.phase === 'error' && snap.activeJourneyId === null && finalizedStatuses.length === 1) {
        clearTimeout(timer);
        unsub();
        resolve();
      }
    });
  });

  assert.equal(plugin.stopCalls, 0);
  assert.equal(engine.getSnapshot().phase, 'error');
  assert.equal(engine.getSnapshot().activeJourneyId, null);
  assert.equal(engine.getSnapshot().permissionStatus, 'denied');
  assert.equal(engine.getSnapshot().error?.code, 'PERMISSION_DENIED');
  assert.deepEqual(finalizedStatuses, ['interrupted']);

  const stored = await storage.getJourneySnapshot(sessionId);
  assert.ok(stored);
  assert.equal(stored.metadata.status, 'interrupted');
  assert.equal(stored.metadata.endedAt, interruptedAt);
  assert.equal(stored.records.length, 2);

  const lease = await ownership.tryAcquire();
  assert.ok(lease);
  await lease.release();
});

test('WaylineNativeGpsProvider aborted fatal drain leaving Room recording does not falsely complete or interrupt IndexedDB', async (t) => {
  let fakeNow = 1_800_000_000_000;
  const locks = new TestLockManager();
  const storage = new IndexedDbService(nextDbName(), new RecordingOwnership(() => locks));
  const ownership = new RecordingOwnership(() => locks);
  const plugin = new FakeWaylineTrackingPlugin();

  const tBase = fakeNow;
  const provider = new WaylineNativeGpsProvider({
    plugin,
    isNativePlatform: () => true,
    isAndroidPlatform: () => true,
    initialPositionFetcher: async () => makeSample(0, tBase),
    pollIntervalMs: 25,
    pageLimit: 50,
    now: () => fakeNow,
  });

  const engine = new TrackingEngine({
    storage,
    ownership,
    liveProvider: provider,
    now: () => fakeNow,
  });
  let finalizedCount = 0;
  const unsubFinalized = engine.subscribeJourneyFinalized(() => {
    finalizedCount++;
  });
  t.after(() => {
    unsubFinalized();
    engine.cleanup();
    storage.close();
  });

  assert.equal(await engine.startTracking({ useTestMode: false, customName: 'Aborted Drain Run' }), true);
  const sessionId = engine.getSnapshot().activeJourneyId!;

  fakeNow += 5_000;
  plugin.pushSample(sessionId, makePersistedSample(1, sessionId, tBase + 5_000, 0));
  plugin.onGetSessions = async () => ({
    count: 1,
    sessions: [
      {
        sessionId,
        name: 'Aborted Drain Run',
        status: 'recording',
        source: 'gps',
        providerKind: 'android-fused-service',
        createdAt: tBase,
        startedAt: tBase,
        endedAt: null,
        durationMs: 5_000,
        checkpointCaptureAt: tBase + 5_000,
        updatedAt: tBase + 5_000,
        sampleCount: 1,
        sampleRevision: 1,
        isActiveInService: false,
      },
    ],
    state: { ...plugin.state },
  });

  plugin.emitState({
    phase: 'error',
    activeSessionId: sessionId,
    sampleCount: 1,
    lastSampleTimestampMs: tBase + 5_000,
    isLocationAvailable: false,
    lastError: {
      code: 'PERSISTENCE_FAILURE',
      message: 'Aborted interruption drain for session.',
    },
  });

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for aborted drain surface')), 2000);
    const unsub = engine.subscribe((snap) => {
      if (snap.phase === 'error' && snap.activeJourneyId === null) {
        clearTimeout(timer);
        unsub();
        resolve();
      }
    });
  });

  assert.equal(finalizedCount, 0);
  assert.equal(engine.getSnapshot().error?.nativeCode, 'PERSISTENCE_FAILURE');
  const stored = await storage.getJourneySnapshot(sessionId);
  assert.ok(stored);
  assert.equal(stored.metadata.status, 'recording');
  assert.equal(stored.records.length, 2);

  const lease = await ownership.tryAcquire();
  assert.ok(lease);
  await lease.release();
});

test('AndroidSharedLocationProvider isolates live sharing from journey tracking across interleaved starts and stops', async (t) => {
  let fakeNow = 1_800_000_000_000;
  const locks = new TestLockManager();
  const storage = new IndexedDbService(nextDbName(), new RecordingOwnership(() => locks));
  const ownership = new RecordingOwnership(() => locks);
  const plugin = new FakeWaylineTrackingPlugin();
  const tBase = fakeNow;

  const nativeProvider = new WaylineNativeGpsProvider({
    plugin,
    isNativePlatform: () => true,
    isAndroidPlatform: () => true,
    initialPositionFetcher: async () => makeSample(0, tBase),
    pollIntervalMs: 25,
    pageLimit: 50,
    now: () => fakeNow,
  });

  let foregroundStartCount = 0;
  let foregroundStopCount = 0;
  const foregroundWatcher: { emit: ((sample: GpsSample) => void) | null } = { emit: null };

  const sharedProvider = new SharedGpsProvider(
    new AndroidSharedLocationProvider(nativeProvider, {
      checkPermission: async () => 'granted',
      watchForegroundPosition: async (_options, onSample) => {
        foregroundStartCount += 1;
        foregroundWatcher.emit = onSample;
        return () => {
          foregroundStopCount += 1;
          foregroundWatcher.emit = null;
        };
      },
    })
  );

  const engine = new TrackingEngine({
    storage,
    ownership,
    liveProvider: nativeProvider,
    now: () => fakeNow,
  });
  t.after(() => {
    engine.cleanup();
    storage.close();
  });

  // 1. Starting live sharing while journey is idle uses foreground watch and does NOT start native journey tracking
  const sharedSamples: GpsSample[] = [];
  const sharedErrors: GpsError[] = [];
  const stopSharing1 = sharedProvider.startWatching(
    { targetIntervalMs: 5000, highAccuracy: true, background: false },
    {
      onSample: (sample) => sharedSamples.push(sample),
      onError: (error) => sharedErrors.push(error),
    }
  );
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(foregroundStartCount, 1);
  assert.equal(plugin.startCalls.length, 0);
  assert.equal(engine.getSnapshot().phase, 'idle');

  fakeNow += 5_000;
  assert.ok(foregroundWatcher.emit);
  foregroundWatcher.emit(makeSample(1, fakeNow, 0));
  assert.equal(sharedSamples.length, 1);

  // 2. Starting a journey while live sharing is active pauses duplicate foreground watch and streams passive native updates
  assert.equal(await engine.startTracking({ useTestMode: false, customName: 'Coexisting Journey' }), true);
  assert.equal(foregroundStopCount, 1);
  assert.equal(plugin.startCalls.length, 1);
  const journeyId = engine.getSnapshot().activeJourneyId!;

  fakeNow += 5_000;
  plugin.pushSample(journeyId, makePersistedSample(1, journeyId, fakeNow, 1));
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(sharedSamples.length, 2);
  assert.equal(engine.getSnapshot().rawSamples.length, 2);

  // 3. Stopping live sharing does NOT stop the active journey recording
  stopSharing1();
  assert.equal(plugin.stopCalls, 0);
  assert.equal(engine.getSnapshot().phase, 'recording');
  assert.equal(engine.getSnapshot().activeJourneyId, journeyId);

  // 4. Starting live sharing AGAIN while journey is already recording does NOT start duplicate foreground watch,
  //    receives passive native updates, and stopping the journey seamlessly resumes fallback foreground watch!
  const sharedAfterRestart: GpsSample[] = [];
  const stopSharing2 = sharedProvider.startWatching(
    { targetIntervalMs: 5000, highAccuracy: true, background: false },
    {
      onSample: (sample) => sharedAfterRestart.push(sample),
      onError: (error) => sharedErrors.push(error),
    }
  );
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(foregroundStartCount, 1);

  fakeNow += 5_000;
  plugin.pushSample(journeyId, makePersistedSample(2, journeyId, fakeNow, 2));
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(sharedAfterRestart.length, 1);

  // Stop the journey -> native managed session ends -> live sharing MUST automatically resume fallback watch
  const saved = await engine.stopTracking();
  assert.ok(saved);
  assert.equal(saved.status, 'completed');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(foregroundStartCount, 2);

  fakeNow += 5_000;
  assert.ok(foregroundWatcher.emit);
  foregroundWatcher.emit(makeSample(4, fakeNow, 0));
  assert.equal(sharedAfterRestart.length, 2);

  stopSharing2();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(foregroundStopCount, 2);
  assert.equal(sharedErrors.length, 0);
});

test('platform GPS provider selection uses waylineNativeGpsProvider by default on native Android and keeps web/iOS behavior intact', () => {
  const androidEnv = { isNativePlatform: () => true, getPlatform: () => 'android' };
  const iosEnv = { isNativePlatform: () => true, getPlatform: () => 'ios' };
  const webEnv = { isNativePlatform: () => false, getPlatform: () => 'web' };

  const androidJourneyProvider = createPlatformGpsProvider('default', androidEnv);
  assert.equal(androidJourneyProvider.kind, 'capacitor-native');
  assert.equal(isManagedGpsProvider(androidJourneyProvider), true);

  assert.equal(selectPlatformGpsProvider('default', iosEnv), capacitorNativeGpsProvider);
  assert.equal(selectPlatformGpsProvider('default', webEnv), browserGeolocationProvider);

  const androidShared = createPlatformSharedLocationProvider('default', androidEnv);
  assert.equal(androidShared.kind, 'capacitor-native');
  assert.equal(androidShared.supportsReliableBackgroundTracking, true);
  assert.equal(isManagedGpsProvider(androidShared), false);
});

test('Regression 1: stale idle or error trackingStateChanged before startup finishes never triggers premature triggerExternalStop or Tracking start was cancelled', async (t) => {
  let fakeNow = 1_800_000_000_000;
  const locks = new TestLockManager();
  const ownership = new RecordingOwnership(() => locks);
  const storage = new IndexedDbService(nextDbName(), ownership);
  const plugin = new FakeWaylineTrackingPlugin();

  const sessionSamples = [
    makePersistedSample(1, 'jrn-prestartup-race', fakeNow + 5_000, 1),
    makePersistedSample(2, 'jrn-prestartup-race', fakeNow + 10_000, 2),
  ];

  // Emit a stale idle event while addListener is registering AND skip waitForStartRecording via started=true
  plugin.onStartTracking = async (options) => {
    plugin.samplesBySession.set(options.sessionId, [...sessionSamples]);
    plugin.state = {
      phase: 'recording',
      activeSessionId: options.sessionId,
      sampleCount: 0,
      lastSampleTimestampMs: null,
      isLocationAvailable: true,
      lastError: null,
    };
    return {
      dispatched: true,
      started: true,
      alreadyActive: false,
      outcome: 'dispatched',
      sessionId: options.sessionId,
      sessionName: options.sessionName ?? 'GPS Journey',
      state: { ...plugin.state },
    };
  };

  const origAddListener = plugin.addListener.bind(plugin);
  plugin.addListener = (async (eventName: any, listenerFunc: any) => {
    const handle = await origAddListener(eventName, listenerFunc);
    if (eventName === 'trackingStateChanged') {
      // Stale pre-startup idle snapshot arriving before startupEstablished becomes true
      listenerFunc({
        phase: 'idle',
        activeSessionId: null,
        sampleCount: 0,
        lastSampleTimestampMs: null,
        isLocationAvailable: true,
        lastError: null,
      });
    }
    return handle;
  }) as typeof plugin.addListener;

  const provider = new WaylineNativeGpsProvider({
    plugin,
    isNativePlatform: () => true,
    isAndroidPlatform: () => true,
    initialPositionFetcher: async () => makeSample(0, fakeNow),
    pollIntervalMs: 25,
    now: () => fakeNow + 15_000,
  });
  const engine = new TrackingEngine({
    storage,
    ownership,
    liveProvider: provider,
    now: () => fakeNow + 15_000,
  });
  t.after(() => {
    engine.cleanup();
    storage.close();
  });

  const started = await engine.startTracking({ useTestMode: false, customName: 'Prestartup Race' });
  assert.equal(started, true);
  assert.equal(engine.getSnapshot().phase, 'recording');
  assert.equal(engine.getSnapshot().error, null);
  assert.equal(engine.getSnapshot().persistenceError, null);
  assert.equal(plugin.stopCalls, 0);

  // Sync the simulated Room sample ids for the actual generated session ID
  const activeId = engine.getSnapshot().activeJourneyId!;
  plugin.samplesBySession.set(
    activeId,
    sessionSamples.map((s) => ({ ...s, sessionId: activeId, sampleKey: `native:${activeId}:${s.id}` }))
  );
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for Room catch-up')), 1500);
    let unsub: (() => void) | null = null;
    let resolved = false;
    unsub = engine.subscribe((snap) => {
      if (!resolved && snap.rawSamples.length === 3 && snap.persistedSampleCount === 3) {
        resolved = true;
        clearTimeout(timer);
        unsub?.();
        resolve();
      }
    });
    if (resolved) {
      unsub();
    }
  });

  const saved = await engine.stopTracking();
  assert.ok(saved);
  assert.equal(saved.status, 'completed');
  assert.equal(saved.sampleCount, 3);
});

test('Regression 2: stale pre-dispatch ERROR snapshot from an earlier session does not abort a fresh dispatched startTracking attempt', async (t) => {
  let fakeNow = 1_800_000_000_000;
  const locks = new TestLockManager();
  const ownership = new RecordingOwnership(() => locks);
  const storage = new IndexedDbService(nextDbName(), ownership);
  const plugin = new FakeWaylineTrackingPlugin();

  // Leftover error state from a prior unrelated run before fresh start is dispatched
  plugin.state = {
    phase: 'error',
    activeSessionId: 'jrn-old-failed',
    sampleCount: 0,
    lastSampleTimestampMs: null,
    isLocationAvailable: true,
    lastError: {
      code: 'LOCATION_ENGINE_FAILURE',
      message: 'Previous run failed.',
    },
  };

  plugin.onStartTracking = (options) => {
    plugin.samplesBySession.set(options.sessionId, []);
    // Simulate async ForegroundService startup: returns dispatched while registry still temporarily shows stale ERROR
    setTimeout(() => {
      plugin.emitError({
        code: 'LOCATION_ENGINE_FAILURE',
        message: 'Stale pre-dispatch noise.',
        phase: 'idle',
        activeSessionId: null,
      });
      plugin.emitState({
        phase: 'starting',
        activeSessionId: options.sessionId,
        sampleCount: 0,
        lastSampleTimestampMs: null,
        isLocationAvailable: true,
        lastError: null,
      });
      setTimeout(() => {
        plugin.emitState({
          phase: 'recording',
          activeSessionId: options.sessionId,
          sampleCount: 0,
          lastSampleTimestampMs: null,
          isLocationAvailable: true,
          lastError: null,
        });
      }, 20);
    }, 20);
    return {
      dispatched: true,
      started: false,
      alreadyActive: false,
      outcome: 'dispatched',
      sessionId: options.sessionId,
      sessionName: options.sessionName ?? 'GPS Journey',
      state: { ...plugin.state },
    };
  };

  const provider = new WaylineNativeGpsProvider({
    plugin,
    isNativePlatform: () => true,
    isAndroidPlatform: () => true,
    initialPositionFetcher: async () => makeSample(0, fakeNow),
    startConfirmTimeoutMs: 500,
    pollIntervalMs: 25,
    now: () => fakeNow + 5_000,
  });
  const engine = new TrackingEngine({
    storage,
    ownership,
    liveProvider: provider,
    now: () => fakeNow + 5_000,
  });
  t.after(() => {
    engine.cleanup();
    storage.close();
  });

  const started = await engine.startTracking({ useTestMode: false, customName: 'Fresh After Error' });
  assert.equal(started, true);
  assert.equal(engine.getSnapshot().phase, 'recording');
  assert.equal(engine.getSnapshot().error, null);
  assert.equal(plugin.stopCalls, 0);

  const saved = await engine.stopTracking();
  assert.ok(saved);
  assert.equal(saved.status, 'completed');
});

test('Regression 3: superseded startManagedWatch never issues unscoped stopTracking against the newer active native session', async () => {
  const fakeNow = 1_800_000_000_000;
  const plugin = new FakeWaylineTrackingPlugin();

  plugin.onStartTracking = (options) => {
    plugin.samplesBySession.set(options.sessionId, []);
    if (options.sessionId === 'sess-superseded') {
      // Never transitions sess-superseded to recording synchronously
      plugin.state = {
        phase: 'starting',
        activeSessionId: 'sess-superseded',
        sampleCount: 0,
        lastSampleTimestampMs: null,
        isLocationAvailable: true,
        lastError: null,
      };
      return {
        dispatched: true,
        started: false,
        alreadyActive: false,
        outcome: 'dispatched',
        sessionId: options.sessionId,
        sessionName: 'Old Start',
        state: { ...plugin.state },
      };
    }
    plugin.state = {
      phase: 'recording',
      activeSessionId: options.sessionId,
      sampleCount: 0,
      lastSampleTimestampMs: null,
      isLocationAvailable: true,
      lastError: null,
    };
    return {
      dispatched: true,
      started: true,
      alreadyActive: false,
      outcome: 'dispatched',
      sessionId: options.sessionId,
      sessionName: 'New Active Start',
      state: { ...plugin.state },
    };
  };

  const provider = new WaylineNativeGpsProvider({
    plugin,
    isNativePlatform: () => true,
    isAndroidPlatform: () => true,
    startConfirmTimeoutMs: 120,
    pollIntervalMs: 30,
    now: () => fakeNow,
  });

  const firstStartPromise = provider.startManagedWatch(
    { targetIntervalMs: 5000, highAccuracy: true, sessionId: 'sess-superseded' },
    { onSample: () => {}, onError: () => {} }
  );

  await new Promise((r) => setTimeout(r, 15));

  const secondHandle = await provider.startManagedWatch(
    { targetIntervalMs: 5000, highAccuracy: true, sessionId: 'sess-winner' },
    { onSample: () => {}, onError: () => {} }
  );

  await assert.rejects(
    firstStartPromise,
    (err: unknown) =>
      typeof err === 'object' &&
      err !== null &&
      'message' in err &&
      /superseded/.test(String((err as { message: unknown }).message))
  );
  assert.equal(plugin.stopCalls, 0);
  assert.equal(plugin.state.phase, 'recording');
  assert.equal(plugin.state.activeSessionId, 'sess-winner');

  await secondHandle.stopAndDrain();
  secondHandle.dispose();
  assert.equal(plugin.stopCalls, 1);
});

test('Regression 4: startConfirmTimeout boundary checks live state so an already-recording native session succeeds instead of being stopped, and failure never stops another session', async () => {
  const fakeNow = 1_800_000_000_000;
  const plugin = new FakeWaylineTrackingPlugin();

  plugin.onStartTracking = (options) => {
    plugin.samplesBySession.set(options.sessionId, []);
    plugin.state = {
      phase: 'starting',
      activeSessionId: options.sessionId,
      sampleCount: 0,
      lastSampleTimestampMs: null,
      isLocationAvailable: true,
      lastError: null,
    };
    return {
      dispatched: true,
      started: false,
      alreadyActive: false,
      outcome: 'dispatched',
      sessionId: options.sessionId,
      sessionName: 'Boundary Session',
      state: { ...plugin.state },
    };
  };

  // getTrackingState returns 'starting' for periodic checks, then switches to 'recording' right on final timeout check
  let getStateCount = 0;
  plugin.onGetTrackingState = () => {
    getStateCount += 1;
    if (getStateCount >= 2) {
      plugin.state = {
        ...plugin.state,
        phase: 'recording',
      };
    }
    return { ...plugin.state };
  };

  const provider = new WaylineNativeGpsProvider({
    plugin,
    isNativePlatform: () => true,
    isAndroidPlatform: () => true,
    startConfirmTimeoutMs: 60,
    pollIntervalMs: 30,
    now: () => fakeNow,
  });

  const handle = await provider.startManagedWatch(
    { targetIntervalMs: 5000, highAccuracy: true, sessionId: 'sess-edge-ok' },
    { onSample: () => {}, onError: () => {} }
  );
  assert.equal(plugin.stopCalls, 0);
  assert.equal(plugin.state.phase, 'recording');
  await handle.stopAndDrain();
  handle.dispose();

  // Also verify failed startup does not call stopTracking if another session owns native state
  const pluginOther = new FakeWaylineTrackingPlugin();
  pluginOther.onStartTracking = (options) => {
    pluginOther.state = {
      phase: 'recording',
      activeSessionId: 'sess-external-owner',
      sampleCount: 4,
      lastSampleTimestampMs: fakeNow,
      isLocationAvailable: true,
      lastError: null,
    };
    return {
      dispatched: true,
      started: false,
      alreadyActive: false,
      outcome: 'dispatched',
      sessionId: options.sessionId,
      sessionName: 'Timed Out',
      state: {
        phase: 'starting',
        activeSessionId: options.sessionId,
        sampleCount: 0,
        lastSampleTimestampMs: null,
        isLocationAvailable: true,
        lastError: null,
      },
    };
  };
  const providerOther = new WaylineNativeGpsProvider({
    plugin: pluginOther,
    isNativePlatform: () => true,
    isAndroidPlatform: () => true,
    startConfirmTimeoutMs: 50,
    pollIntervalMs: 30,
    now: () => fakeNow,
  });
  await assert.rejects(
    providerOther.startManagedWatch(
      { targetIntervalMs: 5000, highAccuracy: true, sessionId: 'sess-mine' },
      { onSample: () => {}, onError: () => {} }
    ),
    (err: unknown) =>
      typeof err === 'object' &&
      err !== null &&
      'message' in err &&
      /Timed out/.test(String((err as { message: unknown }).message))
  );
  assert.equal(pluginOther.stopCalls, 0);
});

test('Regression 5: active native session on stop/external check keeps live counts and reattaches instead of reporting Native tracking stopped or Persisted 0 of 0', async (t) => {
  let fakeNow = 1_800_000_000_000;
  const locks = new TestLockManager();
  const ownership = new RecordingOwnership(() => locks);
  const storage = new IndexedDbService(nextDbName(), ownership);
  const plugin = new FakeWaylineTrackingPlugin();

  const provider = new WaylineNativeGpsProvider({
    plugin,
    isNativePlatform: () => true,
    isAndroidPlatform: () => true,
    initialPositionFetcher: async () => makeSample(0, fakeNow),
    pollIntervalMs: 25,
    pageLimit: 50,
    now: () => fakeNow,
  });
  const engine = new TrackingEngine({
    storage,
    ownership,
    liveProvider: provider,
    now: () => fakeNow,
  });
  t.after(() => {
    engine.cleanup();
    storage.close();
  });

  assert.equal(await engine.startTracking({ useTestMode: false, customName: 'Still Active Native' }), true);
  const sessionId = engine.getSnapshot().activeJourneyId!;

  fakeNow += 5_000;
  plugin.pushSample(sessionId, makePersistedSample(1, sessionId, fakeNow, 1));
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for first native sample')), 1500);
    const unsub = engine.subscribe((snap) => {
      if (snap.rawSamples.length === 2 && snap.persistedSampleCount === 2) {
        clearTimeout(timer);
        unsub();
        resolve();
      }
    });
  });

  // Simulate transient stop failure where Room session stays 'recording' AND service is STILL active
  plugin.onStopTracking = async () => ({
    stopped: false,
    outcome: 'service_not_running',
    state: {
      phase: 'recording',
      activeSessionId: sessionId,
      sampleCount: 1,
      lastSampleTimestampMs: fakeNow,
      isLocationAvailable: true,
      lastError: null,
    },
  });
  plugin.onGetSessions = async () => ({
    count: 1,
    sessions: [
      {
        sessionId,
        name: 'Still Active Native',
        status: 'recording',
        source: 'gps',
        providerKind: 'android-fused-service',
        createdAt: fakeNow - 5_000,
        startedAt: fakeNow - 5_000,
        endedAt: null,
        durationMs: 5_000,
        checkpointCaptureAt: fakeNow,
        updatedAt: fakeNow,
        sampleCount: 1,
        sampleRevision: 1,
        isActiveInService: true,
      },
    ],
    state: {
      phase: 'recording',
      activeSessionId: sessionId,
      sampleCount: 1,
      lastSampleTimestampMs: fakeNow,
      isLocationAvailable: true,
      lastError: null,
    },
  });

  const prematureResult = await engine.stopTracking();
  assert.equal(prematureResult, null);

  const afterActiveReattach = engine.getSnapshot();
  assert.equal(afterActiveReattach.phase, 'recording');
  assert.equal(afterActiveReattach.activeJourneyId, sessionId);
  assert.equal(afterActiveReattach.rawSamples.length, 2);
  assert.equal(afterActiveReattach.persistedSampleCount, 2);
  assert.equal(afterActiveReattach.persistenceError, null);
  assert.equal(afterActiveReattach.error, null);

  // Subsequent sample arrives cleanly, and normal stop saves all 3 samples
  fakeNow += 5_000;
  plugin.pushSample(sessionId, makePersistedSample(2, sessionId, fakeNow, 2));
  plugin.onStopTracking = undefined;
  plugin.onGetSessions = undefined;

  const saved = await engine.stopTracking();
  assert.ok(saved);
  assert.equal(saved.status, 'completed');
  assert.equal(saved.sampleCount, 3);
});

test('Regression 6: cancelling start during requesting-permission waits for native cleanup before launching a new start, and LiveTrackingScreen alert never exposes 0-of-0 counts or a dead Retry button when activeJourneyId is null', async (t) => {
  const baseTime = 1_800_000_000_000;
  const locks = new TestLockManager();
  const ownership = new RecordingOwnership(() => locks);
  const storage = new IndexedDbService(nextDbName(), ownership);
  const plugin = new FakeWaylineTrackingPlugin();

  let releaseFirstStart!: () => void;
  const firstStartGate = new Promise<void>((resolve) => {
    releaseFirstStart = resolve;
  });

  let startCallIndex = 0;
  const provider = new WaylineNativeGpsProvider({
    plugin,
    isNativePlatform: () => true,
    isAndroidPlatform: () => true,
    initialPositionFetcher: async () => {
      startCallIndex += 1;
      if (startCallIndex === 1) {
        await firstStartGate;
      }
      return makeSample(0, baseTime);
    },
    pollIntervalMs: 30,
    now: () => baseTime + 5_000,
  });
  const engine = new TrackingEngine({
    storage,
    ownership,
    liveProvider: provider,
    now: () => baseTime + 5_000,
  });
  t.after(() => {
    engine.cleanup();
    storage.close();
  });

  const firstAttempt = engine.startTracking({ useTestMode: false, customName: 'Cancelled First' });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(engine.getSnapshot().phase, 'requesting-permission');

  // Cancel while initial position prompt/fetch is in flight, then immediately start a new recording
  const cancelPromise = engine.stopTracking();
  const secondAttempt = engine.startTracking({ useTestMode: false, customName: 'Second Start' });
  releaseFirstStart();

  const [firstOk, , secondOk] = await Promise.all([firstAttempt, cancelPromise, secondAttempt]);
  assert.equal(firstOk, false);
  assert.equal(secondOk, true);
  assert.equal(engine.getSnapshot().phase, 'recording');
  assert.equal(engine.getSnapshot().activeJourneyName, 'Second Start');
  assert.equal(plugin.stopCalls, 0);

  const saved = await engine.stopTracking();
  assert.ok(saved);
  assert.equal(saved.status, 'completed');

  // Verify shared LiveTrackingScreen alert state contract
  const noJourneyAlert = getPersistenceAlertState({
    activeJourneyId: null,
    persistenceError: 'Native tracking ended before the session could be finalized.',
    rawSamples: [],
    persistedSampleCount: 0,
    finalizationPending: false,
  });
  assert.equal(noJourneyAlert.visible, true);
  assert.equal(noJourneyAlert.showCounts, false);
  assert.equal(noJourneyAlert.showRetryButton, false);

  const activeJourneyAlert = getPersistenceAlertState({
    activeJourneyId: 'jrn-active-retry',
    persistenceError: 'IndexedDB temporarily locked.',
    rawSamples: [makeSample(0, baseTime)],
    persistedSampleCount: 0,
    finalizationPending: false,
  });
  assert.equal(activeJourneyAlert.visible, true);
  assert.equal(activeJourneyAlert.showCounts, true);
  assert.equal(activeJourneyAlert.persistedCount, 0);
  assert.equal(activeJourneyAlert.receivedCount, 1);
  assert.equal(activeJourneyAlert.showRetryButton, true);
});

test('Regression 7: Play Services LocationAvailability(false) at startup and between valid native fixes never flashes false signal loss or duplicates samples', async (t) => {
  let fakeNow = 1_800_000_000_000;
  const locks = new TestLockManager();
  const ownership = new RecordingOwnership(() => locks);
  const storage = new IndexedDbService(nextDbName(), ownership);
  const plugin = new FakeWaylineTrackingPlugin();

  const observedSignalLost: boolean[] = [];
  const provider = new WaylineNativeGpsProvider({
    plugin,
    isNativePlatform: () => true,
    isAndroidPlatform: () => true,
    initialPositionFetcher: async () => makeSample(0, fakeNow),
    pollIntervalMs: 25,
    pageLimit: 50,
    now: () => fakeNow,
  });
  const engine = new TrackingEngine({
    storage,
    ownership,
    liveProvider: provider,
    now: () => fakeNow,
    signalWatchdogIntervalMs: 25,
  });
  const unsub = engine.subscribe((snap) => {
    if (snap.phase === 'recording') {
      observedSignalLost.push(snap.isSignalLost);
    }
  });
  t.after(() => {
    unsub();
    engine.cleanup();
    storage.close();
  });

  // Simulate Play Services immediately emitting onLocationAvailability(false) during startup while OS location stays enabled
  plugin.onStartTracking = (options) => {
    plugin.samplesBySession.set(options.sessionId, []);
    plugin.state = {
      phase: 'recording',
      activeSessionId: options.sessionId,
      sampleCount: 0,
      lastSampleTimestampMs: null,
      isLocationAvailable: false,
      lastError: null,
    };
    plugin.emitState(plugin.state);
    return {
      dispatched: true,
      started: true,
      alreadyActive: false,
      outcome: 'dispatched',
      sessionId: options.sessionId,
      sessionName: options.sessionName ?? 'GPS Journey',
      state: { ...plugin.state },
    };
  };

  assert.equal(await engine.startTracking({ useTestMode: false, customName: 'No False Warning' }), true);
  const sessionId = engine.getSnapshot().activeJourneyId!;
  assert.equal(engine.getSnapshot().isSignalLost, false);

  // Valid measurements continue arriving every 5s even while availability keeps flipping/staying false
  for (let i = 1; i <= 4; i += 1) {
    fakeNow += 5_000;
    plugin.pushSample(sessionId, makePersistedSample(i, sessionId, fakeNow, i));
    plugin.emitState({
      phase: 'recording',
      activeSessionId: sessionId,
      sampleCount: i,
      lastSampleTimestampMs: fakeNow,
      isLocationAvailable: false,
      lastError: null,
    });
    await new Promise((r) => setTimeout(r, 40));
    plugin.emitState({
      phase: 'recording',
      activeSessionId: sessionId,
      sampleCount: i,
      lastSampleTimestampMs: fakeNow,
      isLocationAvailable: true,
      lastError: null,
    });
    plugin.emitState({
      phase: 'recording',
      activeSessionId: sessionId,
      sampleCount: i,
      lastSampleTimestampMs: fakeNow,
      isLocationAvailable: false,
      lastError: null,
    });
    await new Promise((r) => setTimeout(r, 40));
  }

  assert.equal(engine.getSnapshot().rawSamples.length, 5);
  assert.equal(engine.getSnapshot().persistedSampleCount, 5);
  assert.equal(engine.getSnapshot().isSignalLost, false);
  assert.equal(observedSignalLost.every((flag) => flag === false), true);

  const saved = await engine.stopTracking();
  assert.ok(saved);
  assert.equal(saved.status, 'completed');
  assert.equal(saved.sampleCount, 5);
});

test('Regression 8: genuine LocationServicesDisabled at startup surfaces immediately and invalid native samples do not clear unavailable warning until a valid fix arrives', async (t) => {
  let fakeNow = 1_800_000_000_000;
  const locks = new TestLockManager();
  const ownership = new RecordingOwnership(() => locks);
  const storage = new IndexedDbService(nextDbName(), ownership);
  const plugin = new FakeWaylineTrackingPlugin();

  const provider = new WaylineNativeGpsProvider({
    plugin,
    isNativePlatform: () => true,
    isAndroidPlatform: () => true,
    initialPositionFetcher: async () => makeSample(0, fakeNow),
    pollIntervalMs: 25,
    pageLimit: 50,
    now: () => fakeNow,
  });
  const engine = new TrackingEngine({
    storage,
    ownership,
    liveProvider: provider,
    now: () => fakeNow,
    signalWatchdogIntervalMs: 20,
  });
  t.after(() => {
    engine.cleanup();
    storage.close();
  });

  // Native service reports LocationServicesDisabled (LOCATION_ENGINE_FAILURE) right at start
  plugin.onStartTracking = (options) => {
    plugin.samplesBySession.set(options.sessionId, []);
    plugin.state = {
      phase: 'recording',
      activeSessionId: options.sessionId,
      sampleCount: 0,
      lastSampleTimestampMs: null,
      isLocationAvailable: false,
      lastError: {
        code: 'LOCATION_ENGINE_FAILURE',
        message: 'Device location services are currently disabled.',
      },
    };
    return {
      dispatched: true,
      started: true,
      alreadyActive: false,
      outcome: 'dispatched',
      sessionId: options.sessionId,
      sessionName: options.sessionName ?? 'GPS Journey',
      state: { ...plugin.state },
    };
  };

  assert.equal(await engine.startTracking({ useTestMode: false, customName: 'Disabled Location Run' }), true);
  const sessionId = engine.getSnapshot().activeJourneyId!;

  // UI warning + error align immediately with native notification Location services unavailable
  assert.equal(engine.getSnapshot().isSignalLost, true);
  assert.equal(engine.getSnapshot().error?.code, 'POSITION_UNAVAILABLE');
  assert.equal(engine.getSnapshot().error?.nativeCode, 'LOCATION_ENGINE_FAILURE');

  // Poor accuracy (9999m unknown sentinel) and stale sample from Room do NOT clear unavailable state
  fakeNow += 5_000;
  plugin.pushSample(sessionId, {
    ...makePersistedSample(1, sessionId, fakeNow, 0),
    accuracy: 9_999,
  });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(engine.getSnapshot().isSignalLost, true);
  assert.equal(engine.getSnapshot().rawSamples.length, 1);

  plugin.pushSample(sessionId, makePersistedSample(2, sessionId, fakeNow - 200_000, 1));
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(engine.getSnapshot().isSignalLost, true);
  assert.equal(engine.getSnapshot().rawSamples.length, 1);

  // Valid fresh accurate measurement restores availability cleanly
  fakeNow += 5_000;
  plugin.pushSample(sessionId, makePersistedSample(3, sessionId, fakeNow, 2));
  plugin.emitState({
    phase: 'recording',
    activeSessionId: sessionId,
    sampleCount: 3,
    lastSampleTimestampMs: fakeNow,
    isLocationAvailable: true,
    lastError: null,
  });
  await new Promise((r) => setTimeout(r, 60));

  assert.equal(engine.getSnapshot().isSignalLost, false);
  assert.equal(engine.getSnapshot().error, null);
  assert.equal(engine.getSnapshot().rawSamples.length, 2);

  // Subsequent unavailability without new fixes expires grace window automatically via watchdog and stays active
  plugin.emitState({
    phase: 'recording',
    activeSessionId: sessionId,
    sampleCount: 3,
    lastSampleTimestampMs: fakeNow,
    isLocationAvailable: false,
    lastError: null,
  });
  assert.equal(engine.getSnapshot().isSignalLost, false);
  fakeNow += 13_000;
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(engine.getSnapshot().isSignalLost, true);

  const saved = await engine.stopTracking();
  assert.ok(saved);
  assert.equal(saved.status, 'completed');
  assert.equal(saved.sampleCount, 2);
});


