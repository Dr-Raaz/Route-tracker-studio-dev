import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import type { PluginListenerHandle } from '@capacitor/core';
import type { GpsSample } from '../../types/gps';
import type { JourneyMetadata } from '../../types/journey';
import { calculateJourneyStatistics, CURRENT_STATISTICS_VERSION } from '../../utils/journeyStats';
import { IndexedDbService } from '../storage/IndexedDbService';
import {
  classifyDiscoveredNativeSessions,
  NATIVE_ANDROID_PROVIDER_KIND,
  NativeTrackingRecoveryCoordinator,
} from './NativeTrackingRecoveryCoordinator';
import { RecordingOwnership, type WebLockManagerLike } from './RecordingOwnership';
import { TrackingEngine } from './TrackingEngine';
import { WaylineNativeGpsProvider } from './WaylineNativeGpsProvider';
import type {
  WaylineGetSamplesOptions,
  WaylineGetSamplesResult,
  WaylineGetSessionsOptions,
  WaylineGetSessionsResult,
  WaylineLiveShareRotatedCredentials,
  WaylineLiveShareStatusSnapshot,
  WaylinePermissionAlias,
  WaylinePermissionStatus,
  WaylinePersistedSample,
  WaylinePersistedSession,
  WaylineReconcileOrphanedSessionsResult,
  WaylineStartTrackingOptions,
  WaylineStartTrackingResult,
  WaylineStopTrackingResult,
  WaylineTrackingErrorEvent,
  WaylineTrackingPluginInterface,
  WaylineTrackingStateSnapshot,
} from './WaylineTrackingPlugin';

let dbCounter = 0;
const nextDbName = () => `native-recovery-test-${Date.now()}-${++dbCounter}`;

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
  index: number,
  overrides: Partial<WaylinePersistedSample> = {}
): WaylinePersistedSample {
  return {
    id,
    sessionId,
    ordinal: index,
    sampleKey: `native:${sessionId}:${id}`,
    latitude: 37.8 + index * 0.0001,
    longitude: -122.45 + index * 0.0001,
    timestamp,
    capturedAt: timestamp + 20,
    elapsedRealtimeNanos: id * 1_000_000_000,
    accuracy: 5,
    altitude: 14,
    verticalAccuracy: 3,
    speed: 2.5 + index * 0.1,
    speedAccuracy: 0.3,
    bearing: 85,
    bearingAccuracy: 4,
    provider: 'fused',
    source: 'gps',
    isMock: false,
    ...overrides,
  };
}

function makePersistedSession(
  sessionId: string,
  overrides: Partial<WaylinePersistedSession> = {}
): WaylinePersistedSession {
  const base = 1_800_000_000_000;
  return {
    sessionId,
    name: `Native Run ${sessionId}`,
    status: 'recording',
    source: 'gps',
    providerKind: NATIVE_ANDROID_PROVIDER_KIND,
    createdAt: base,
    startedAt: base,
    endedAt: null,
    durationMs: 0,
    checkpointCaptureAt: base,
    updatedAt: base,
    sampleCount: 0,
    sampleRevision: 0,
    isActiveInService: false,
    ...overrides,
  };
}

function makeBrowserMetadata(
  id: string,
  startedAt: number,
  status: JourneyMetadata['status'] = 'recording'
): JourneyMetadata {
  return {
    id,
    name: `Browser ${id}`,
    createdAt: startedAt,
    startedAt,
    endedAt: null,
    durationMs: 0,
    distanceMeters: 0,
    averageSpeedMps: null,
    maxSpeedMps: null,
    sampleCount: 0,
    filteredPointCount: 0,
    startLocation: null,
    endLocation: null,
    status,
    source: 'gps',
    providerKind: 'browser-geolocation',
    previewCoordinates: [],
    sampleRevision: 0,
    statisticsVersion: CURRENT_STATISTICS_VERSION,
    finalizationToken: null,
  };
}

class FakeRecoveryPlugin implements WaylineTrackingPluginInterface {
  permissionStatus: WaylinePermissionStatus = {
    fineLocation: 'granted',
    coarseLocation: 'granted',
    locationGranted: true,
    notifications: 'granted',
    notificationsRequiredByPlatform: true,
    locationServicesEnabled: true,
  };

  state: WaylineTrackingStateSnapshot = {
    phase: 'idle',
    activeSessionId: null,
    sampleCount: 0,
    lastSampleTimestampMs: null,
    isLocationAvailable: true,
    lastError: null,
  };

  sessions: WaylinePersistedSession[] = [];
  readonly samplesBySession = new Map<string, WaylinePersistedSample[]>();

  startTrackingCalls: WaylineStartTrackingOptions[] = [];
  stopTrackingCalls = 0;
  getSessionsCalls = 0;
  reconcileCalls = 0;
  getSamplesCalls: WaylineGetSamplesOptions[] = [];

  private stateListeners = new Set<(state: WaylineTrackingStateSnapshot) => void>();
  private errorListeners = new Set<(error: WaylineTrackingErrorEvent) => void>();

  onReconcile?: () => Promise<WaylineReconcileOrphanedSessionsResult> | WaylineReconcileOrphanedSessionsResult;
  onGetSessions?: (options?: WaylineGetSessionsOptions) => Promise<WaylineGetSessionsResult> | WaylineGetSessionsResult;
  onGetTrackingState?: () => Promise<WaylineTrackingStateSnapshot> | WaylineTrackingStateSnapshot;
  onGetSamples?: (options: WaylineGetSamplesOptions) => Promise<WaylineGetSamplesResult> | WaylineGetSamplesResult;
  onStopTracking?: () => Promise<WaylineStopTrackingResult> | WaylineStopTrackingResult;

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

  async requestPermissions(_options?: {
    permissions?: WaylinePermissionAlias[];
  }): Promise<WaylinePermissionStatus> {
    return { ...this.permissionStatus };
  }

  async startTracking(options: WaylineStartTrackingOptions): Promise<WaylineStartTrackingResult> {
    this.startTrackingCalls.push(options);
    if (!this.samplesBySession.has(options.sessionId)) {
      this.samplesBySession.set(options.sessionId, []);
    }
    if (this.sessions.every((s) => s.sessionId !== options.sessionId)) {
      this.sessions.push(
        makePersistedSession(options.sessionId, {
          name: options.sessionName ?? 'GPS Journey',
          status: 'recording',
          createdAt: options.createdAtMs ?? Date.now(),
          startedAt: options.createdAtMs ?? Date.now(),
          sampleCount: this.samplesBySession.get(options.sessionId)?.length ?? 0,
          isActiveInService: true,
        })
      );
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
    this.stopTrackingCalls++;
    if (this.onStopTracking) {
      return this.onStopTracking();
    }
    const stoppedId = this.state.activeSessionId;
    if (stoppedId) {
      this.sessions = this.sessions.map((s) =>
        s.sessionId === stoppedId
          ? { ...s, status: 'completed', isActiveInService: false }
          : s
      );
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
    if (this.onGetSamples) {
      return this.onGetSamples(options);
    }
    return this.defaultGetSamples(options);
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

  async getSessions(options?: WaylineGetSessionsOptions): Promise<WaylineGetSessionsResult> {
    this.getSessionsCalls++;
    if (this.onGetSessions) {
      return this.onGetSessions(options);
    }
    const filtered = options?.statuses
      ? this.sessions.filter((s) => options.statuses!.includes(s.status))
      : this.sessions;
    return {
      count: filtered.length,
      sessions: filtered.map((s) => ({
        ...s,
        isActiveInService:
          (this.state.phase === 'starting' || this.state.phase === 'recording') &&
          this.state.activeSessionId === s.sessionId,
      })),
      state: { ...this.state },
    };
  }

  async reconcileOrphanedSessions(): Promise<WaylineReconcileOrphanedSessionsResult> {
    this.reconcileCalls++;
    if (this.onReconcile) {
      return this.onReconcile();
    }
    const activeId =
      this.state.phase === 'starting' ||
      this.state.phase === 'recording' ||
      this.state.phase === 'stopping'
        ? this.state.activeSessionId
        : null;
    const reconciled: WaylinePersistedSession[] = [];
    this.sessions = this.sessions.map((s) => {
      if (
        s.status === 'recording' &&
        s.source === 'gps' &&
        s.providerKind === NATIVE_ANDROID_PROVIDER_KIND &&
        s.sessionId !== activeId
      ) {
        const updated: WaylinePersistedSession = {
          ...s,
          status: 'interrupted',
          endedAt: Math.max(s.startedAt, s.checkpointCaptureAt ?? s.startedAt),
          isActiveInService: false,
        };
        reconciled.push(updated);
        return updated;
      }
      return { ...s, isActiveInService: s.sessionId === activeId };
    });
    return {
      reconciledCount: reconciled.length,
      reconciledSessionIds: reconciled.map((s) => s.sessionId),
      reconciledSessions: reconciled,
      activeSessionId: activeId,
      state: { ...this.state },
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
          this.stateListeners.delete(fn);
        },
      };
    }
    if (eventName === 'trackingError') {
      const fn = listenerFunc as (error: WaylineTrackingErrorEvent) => void;
      this.errorListeners.add(fn);
      return {
        remove: async () => {
          this.errorListeners.delete(fn);
        },
      };
    }
    return { remove: async () => undefined };
  }
}

test('classifyDiscoveredNativeSessions selects only verified active service session and treats stale recording rows as orphaned', () => {
  const sActive = makePersistedSession('s-active', { status: 'recording', isActiveInService: true, startedAt: 1000 });
  const sStaleRecording = makePersistedSession('s-stale', { status: 'recording', isActiveInService: false, startedAt: 500 });
  const sInterrupted = makePersistedSession('s-int', { status: 'interrupted', isActiveInService: false, startedAt: 200 });
  const sCompleted = makePersistedSession('s-done', { status: 'completed', isActiveInService: false, startedAt: 100 });
  const sBrowser = makePersistedSession('s-web', {
    status: 'recording',
    providerKind: 'browser-geolocation',
    isActiveInService: true,
    startedAt: 900,
  });

  // 1. Healthy active session matches state
  const classifiedActive = classifyDiscoveredNativeSessions(
    [sActive, sStaleRecording, sInterrupted, sCompleted, sBrowser],
    {
      phase: 'recording',
      activeSessionId: 's-active',
      sampleCount: 3,
      lastSampleTimestampMs: 2000,
      isLocationAvailable: true,
      lastError: null,
    }
  );
  assert.equal(classifiedActive.activeSession?.sessionId, 's-active');
  assert.equal(classifiedActive.stoppingSession, null);
  assert.deepEqual(
    classifiedActive.orphanedSessions.map((s) => s.sessionId),
    ['s-stale', 's-int']
  );

  // 2. Room recording row with idle service state is NEVER treated as active
  const classifiedIdle = classifyDiscoveredNativeSessions(
    [makePersistedSession('s-ghost', { status: 'recording', isActiveInService: true })],
    {
      phase: 'idle',
      activeSessionId: null,
      sampleCount: 0,
      lastSampleTimestampMs: null,
      isLocationAvailable: true,
      lastError: null,
    }
  );
  assert.equal(classifiedIdle.activeSession, null);
  assert.deepEqual(
    classifiedIdle.orphanedSessions.map((s) => s.sessionId),
    ['s-ghost']
  );

  // 3. Stopping session is isolated as stoppingSession (neither active attach nor premature orphan)
  const classifiedStopping = classifyDiscoveredNativeSessions(
    [makePersistedSession('s-stopping', { status: 'recording', isActiveInService: true })],
    {
      phase: 'stopping',
      activeSessionId: 's-stopping',
      sampleCount: 4,
      lastSampleTimestampMs: 3000,
      isLocationAvailable: true,
      lastError: null,
    }
  );
  assert.equal(classifiedStopping.activeSession, null);
  assert.equal(classifiedStopping.stoppingSession?.sessionId, 's-stopping');
  assert.deepEqual(classifiedStopping.orphanedSessions, []);
});

test('Startup recovery reattaches to active native service without duplicate startTracking, restores full route & continues recording through stop', async (t) => {
  let fakeNow = 1_800_000_000_000;
  const sessionStart = fakeNow;
  const locks = new TestLockManager();
  const ownership = new RecordingOwnership(() => locks);
  const storage = new IndexedDbService(nextDbName(), ownership);
  const plugin = new FakeRecoveryPlugin();

  const sessionId = 'jrn-native-active-1';
  plugin.sessions = [
    makePersistedSession(sessionId, {
      name: 'Morning Commute',
      status: 'recording',
      createdAt: sessionStart,
      startedAt: sessionStart,
      checkpointCaptureAt: sessionStart + 15_000,
      sampleCount: 3,
      sampleRevision: 3,
      isActiveInService: true,
    }),
  ];
  plugin.state = {
    phase: 'recording',
    activeSessionId: sessionId,
    sampleCount: 3,
    lastSampleTimestampMs: sessionStart + 15_000,
    isLocationAvailable: true,
    lastError: null,
  };

  // Seed partial IndexedDB state: foreground ordinal 0 initial sample + native id 1 already saved, while ids 2 & 3 only exist in Room!
  const initialSample = makeSample(0, sessionStart);
  const s1 = makePersistedSample(1, sessionId, sessionStart + 5_000, 1);
  const s2 = makePersistedSample(2, sessionId, sessionStart + 10_000, 2);
  const s3 = makePersistedSample(3, sessionId, sessionStart + 15_000, 3);
  plugin.pushSample(sessionId, s1);
  plugin.pushSample(sessionId, s2);
  plugin.pushSample(sessionId, s3);

  const initialMeta: JourneyMetadata = {
    id: sessionId,
    name: 'Morning Commute',
    createdAt: sessionStart,
    startedAt: sessionStart,
    endedAt: null,
    durationMs: 5_000,
    distanceMeters: 0,
    averageSpeedMps: null,
    maxSpeedMps: null,
    sampleCount: 0,
    filteredPointCount: 0,
    startLocation: null,
    endLocation: null,
    status: 'recording',
    source: 'gps',
    providerKind: 'capacitor-native',
    previewCoordinates: [],
    sampleRevision: 0,
    statisticsVersion: CURRENT_STATISTICS_VERSION,
    finalizationToken: null,
  };
  await storage.createRecording(initialMeta);
  const stats0 = calculateJourneyStatistics([initialSample], sessionStart, sessionStart);
  await storage.appendSampleAndMeta(sessionId, 0, sessionStart, initialSample, {
    ...initialMeta,
    ...stats0,
    sampleCount: 1,
    sampleRevision: 1,
  });
  const stats1 = calculateJourneyStatistics([initialSample, makeSample(1, sessionStart)], sessionStart, sessionStart + 5_000);
  await storage.appendSampleAndMeta(
    sessionId,
    1,
    sessionStart + 5_000,
    makeSample(1, sessionStart),
    {
      ...initialMeta,
      ...stats1,
      sampleCount: 2,
      sampleRevision: 2,
    },
    { nativeSampleId: 1, nativeOrdinal: 1, nativeSampleKey: s1.sampleKey }
  );

  fakeNow += 20_000;
  const nativeProvider = new WaylineNativeGpsProvider({
    plugin,
    isNativePlatform: () => true,
    isAndroidPlatform: () => true,
    pollIntervalMs: 30,
    pageLimit: 2,
    now: () => fakeNow,
  });
  const engine = new TrackingEngine({
    storage,
    ownership,
    liveProvider: nativeProvider,
    now: () => fakeNow,
  });
  const coordinator = new NativeTrackingRecoveryCoordinator({
    plugin,
    storage,
    ownership,
    engine,
    nativeProvider,
    isNativeAndroid: () => true,
    pageLimit: 2,
  });

  t.after(() => {
    engine.cleanup();
    storage.close();
  });

  const outcome = await coordinator.recoverAtStartup();
  assert.equal(outcome.isNativeRecoveryAttempted, true);
  assert.equal(outcome.reattachedSessionId, sessionId);
  assert.equal(outcome.anotherContextOwnsRecording, false);
  assert.deepEqual(outcome.recoveredJourneys, []); // Active session MUST NOT be marked interrupted!
  assert.deepEqual(outcome.failedRecoveries, []);
  assert.deepEqual(outcome.errors, []);
  assert.equal(plugin.startTrackingCalls.length, 0); // NEVER launched duplicate service!
  assert.equal(plugin.activeStateListenerCount, 1);
  assert.equal(plugin.activeErrorListenerCount, 1);

  // Verify Engine snapshot was restored with all 4 samples (initial + ids 1..3)
  const snap = engine.getSnapshot();
  assert.equal(snap.phase, 'recording');
  assert.equal(snap.activeJourneyId, sessionId);
  assert.equal(snap.activeJourneyName, 'Morning Commute');
  assert.equal(snap.startedAt, sessionStart);
  assert.equal(snap.rawSamples.length, 4);
  assert.equal(snap.persistedSampleCount, 4);
  assert.equal(snap.isTestMode, false);

  // Verify IndexedDB stayed 'recording' and preserved ordinal 0 initial sample without overwriting
  const midStored = await storage.getJourneySnapshot(sessionId);
  assert.equal(midStored?.metadata.status, 'recording');
  assert.equal(midStored?.records.length, 4);
  assert.equal(midStored?.records[0]?.nativeSampleId, undefined);
  assert.deepEqual(midStored?.records.map((r) => r.ordinal), [0, 1, 2, 3]);

  // Verify refreshPermission(true) does NOT clobber isTestMode of an active GPS session
  await engine.refreshPermission(true);
  assert.equal(engine.getSnapshot().isTestMode, false);

  // Repeated recovery run while active is idempotent & does not duplicate listeners/polls
  const secondOutcome = await coordinator.recoverAtStartup();
  assert.equal(secondOutcome.reattachedSessionId, sessionId);
  assert.equal(secondOutcome.anotherContextOwnsRecording, false);
  assert.equal(plugin.activeStateListenerCount, 1);
  assert.equal(plugin.startTrackingCalls.length, 0);

  // Emit a live sample (id 4) while reattached
  fakeNow += 5_000;
  plugin.pushSample(sessionId, makePersistedSample(4, sessionId, sessionStart + 25_000, 4));
  plugin.emitState({
    phase: 'recording',
    activeSessionId: sessionId,
    sampleCount: 4,
    lastSampleTimestampMs: sessionStart + 25_000,
    isLocationAvailable: true,
    lastError: null,
  });

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for live reattached sample')), 1500);
    const unsub = engine.subscribe((s) => {
      if (s.rawSamples.length >= 5) {
        clearTimeout(timer);
        unsub();
        resolve();
      }
    });
  });

  // Stop tracking drains final sample (id 5) and completes cleanly
  fakeNow += 5_000;
  plugin.onStopTracking = async () => {
    plugin.pushSample(sessionId, makePersistedSample(5, sessionId, sessionStart + 30_000, 5));
    plugin.sessions = plugin.sessions.map((s) =>
      s.sessionId === sessionId
        ? { ...s, status: 'completed', endedAt: sessionStart + 30_000, isActiveInService: false }
        : s
    );
    plugin.emitState({
      phase: 'idle',
      activeSessionId: null,
      sampleCount: 0,
      lastSampleTimestampMs: null,
      isLocationAvailable: true,
      lastError: null,
    });
    return { stopped: true, outcome: 'dispatched', state: { ...plugin.state } };
  };

  const saved = await engine.stopTracking();
  assert.ok(saved);
  assert.equal(saved.id, sessionId);
  assert.equal(saved.status, 'completed');
  assert.equal(saved.sampleCount, 6);
  assert.equal(plugin.stopTrackingCalls, 1);
  assert.equal(plugin.activeStateListenerCount, 0);
  assert.equal(plugin.activeErrorListenerCount, 0);
});

test('Startup recovery creates missing IndexedDB record with exact native ID, backfills multi-page out-of-order & same-timestamp samples, and preserves browser recovery idempotently', async (t) => {
  let fakeNow = 1_800_000_000_000;
  const locks = new TestLockManager();
  const ownership = new RecordingOwnership(() => locks);
  const storage = new IndexedDbService(nextDbName(), ownership);
  const plugin = new FakeRecoveryPlugin();

  const orphanId = 'jrn-native-orphan-1';
  const orphanStart = fakeNow - 120_000;
  plugin.sessions = [
    // Simulated stale 'recording' row in Room when service is idle
    makePersistedSession(orphanId, {
      name: 'Crashed Trail Hike',
      status: 'recording',
      createdAt: orphanStart,
      startedAt: orphanStart,
      checkpointCaptureAt: orphanStart + 40_000,
      sampleCount: 5,
      sampleRevision: 5,
      isActiveInService: false,
    }),
  ];

  // Multi-page Room samples with out-of-order timestamps AND distinct same-timestamp records
  const p1 = { ...makePersistedSample(1, orphanId, orphanStart + 20_000, 2), speed: 3.1 };
  const p2 = { ...makePersistedSample(2, orphanId, orphanStart + 10_000, 1), speed: 2.0 };
  const p3 = { ...makePersistedSample(3, orphanId, orphanStart + 30_000, 3), speed: 4.2 };
  const p4 = { ...makePersistedSample(4, orphanId, orphanStart + 30_000, 4), speed: 5.8 }; // same timestamp as p3!
  const p5 = { ...makePersistedSample(5, orphanId, orphanStart + 40_000, 5), speed: 6.1 };
  plugin.samplesBySession.set(orphanId, [p1, p2, p3, p4, p5]);

  // Also seed a browser-only recording in IndexedDB to confirm normal non-native recovery still works
  const browserId = 'jrn-browser-1';
  const browserStart = fakeNow - 60_000;
  const browserMeta = makeBrowserMetadata(browserId, browserStart, 'recording');
  const browserSample = makeSample(0, browserStart);
  await storage.createRecording(browserMeta);
  await storage.appendSampleAndMeta(
    browserId,
    0,
    browserStart,
    browserSample,
    {
      ...browserMeta,
      ...calculateJourneyStatistics([browserSample], browserStart, browserStart),
      sampleCount: 1,
      sampleRevision: 1,
    }
  );

  // Also seed a completed IndexedDB journey colliding with an old native session ID -> MUST NEVER be overwritten
  const completedId = 'jrn-already-completed';
  const completedMeta: JourneyMetadata = {
    ...makeBrowserMetadata(completedId, orphanStart - 50_000, 'completed'),
    name: 'User Completed Hike',
    providerKind: 'capacitor-native',
    endedAt: orphanStart - 40_000,
    sampleCount: 1,
    sampleRevision: 1,
  };
  await storage.saveCompleteJourney({
    ...completedMeta,
    rawSamples: [makeSample(0, orphanStart - 50_000)],
  });
  plugin.sessions.push(
    makePersistedSession(completedId, {
      name: 'Old Room Copy',
      status: 'interrupted',
      createdAt: orphanStart - 50_000,
      startedAt: orphanStart - 50_000,
      endedAt: orphanStart - 45_000,
      sampleCount: 2,
      sampleRevision: 2,
    })
  );
  plugin.samplesBySession.set(completedId, [
    makePersistedSample(10, completedId, orphanStart - 50_000, 0),
    makePersistedSample(11, completedId, orphanStart - 45_000, 1),
  ]);

  const nativeProvider = new WaylineNativeGpsProvider({
    plugin,
    isNativePlatform: () => true,
    isAndroidPlatform: () => true,
    pollIntervalMs: 30,
    pageLimit: 2,
    now: () => fakeNow,
  });
  const engine = new TrackingEngine({
    storage,
    ownership,
    liveProvider: nativeProvider,
    now: () => fakeNow,
  });
  const coordinator = new NativeTrackingRecoveryCoordinator({
    plugin,
    storage,
    ownership,
    engine,
    nativeProvider,
    isNativeAndroid: () => true,
    pageLimit: 2,
  });

  t.after(() => {
    engine.cleanup();
    storage.close();
  });

  // Coalesce concurrent StrictMode-style calls
  const [first, concurrent] = await Promise.all([
    coordinator.recoverAtStartup(),
    coordinator.recoverAtStartup(),
  ]);
  assert.equal(first, concurrent);
  assert.equal(first.reattachedSessionId, null);
  assert.equal(first.anotherContextOwnsRecording, false);
  assert.deepEqual(first.failedRecoveries, []);
  assert.deepEqual(first.errors, []);

  // Both orphaned native session and browser session recovered cleanly
  assert.deepEqual(
    first.recoveredJourneys.map((j) => j.id).sort(),
    [browserId, orphanId].sort()
  );

  // Verify exact native session ID, metadata, chronological order, identical timestamps, and canonical stats
  const storedOrphan = await storage.getJourneySnapshot(orphanId);
  assert.ok(storedOrphan);
  assert.equal(storedOrphan.metadata.id, orphanId);
  assert.equal(storedOrphan.metadata.name, 'Crashed Trail Hike');
  assert.equal(storedOrphan.metadata.status, 'interrupted');
  assert.equal(storedOrphan.metadata.source, 'gps');
  assert.equal(storedOrphan.metadata.providerKind, NATIVE_ANDROID_PROVIDER_KIND);
  assert.equal(storedOrphan.metadata.sampleCount, 5);
  assert.equal(storedOrphan.metadata.sampleRevision, 5);
  assert.equal(storedOrphan.records.length, 5);
  assert.deepEqual(storedOrphan.records.map((r) => r.ordinal), [0, 1, 2, 3, 4]);
  assert.deepEqual(
    storedOrphan.rawSamples.map((s) => s.speed),
    [2.6, 2.7, 2.8, 2.9, 3.0].map((_, idx) => [2.0, 3.1, 4.2, 5.8, 6.1][idx])
  );
  const expectedStats = calculateJourneyStatistics(
    storedOrphan.rawSamples,
    orphanStart,
    storedOrphan.metadata.endedAt!,
    CURRENT_STATISTICS_VERSION
  );
  assert.equal(storedOrphan.metadata.distanceMeters, expectedStats.distanceMeters);
  assert.equal(storedOrphan.metadata.maxSpeedMps, 6.1);

  // Terminal 'completed' journey remained completely untouched!
  const storedCompleted = await storage.getJourneySnapshot(completedId);
  assert.equal(storedCompleted?.metadata.status, 'completed');
  assert.equal(storedCompleted?.metadata.name, 'User Completed Hike');
  assert.equal(storedCompleted?.records.length, 1);

  // Native Room samples were never deleted
  assert.equal(plugin.samplesBySession.get(orphanId)?.length, 5);

  // Repeated run is strictly idempotent: zero re-notifications and zero duplicate records
  const repeat = await coordinator.recoverAtStartup();
  assert.deepEqual(repeat.recoveredJourneys, []);
  assert.deepEqual(repeat.failedRecoveries, []);
  assert.equal((await storage.getJourneySnapshot(orphanId))?.records.length, 5);
});

test('Mid-backfill getSamples and IndexedDB write failures retain Room & prior pages and resume cleanly on retry without duplicates or ordinal gaps', async (t) => {
  const baseTime = 1_800_000_000_000;
  const locks = new TestLockManager();
  const ownership = new RecordingOwnership(() => locks);
  const realStorage = new IndexedDbService(nextDbName(), ownership);
  const plugin = new FakeRecoveryPlugin();

  const sessionId = 'jrn-partial-backfill';
  plugin.sessions = [
    makePersistedSession(sessionId, {
      name: 'Resumable Hike',
      status: 'interrupted',
      createdAt: baseTime,
      startedAt: baseTime,
      endedAt: baseTime + 25_000,
      checkpointCaptureAt: baseTime + 25_000,
      sampleCount: 4,
      sampleRevision: 4,
    }),
  ];
  plugin.samplesBySession.set(sessionId, [
    makePersistedSample(1, sessionId, baseTime + 5_000, 0),
    makePersistedSample(2, sessionId, baseTime + 10_000, 1),
    makePersistedSample(3, sessionId, baseTime + 15_000, 2),
    makePersistedSample(4, sessionId, baseTime + 20_000, 3),
  ]);

  // Fail Page 2 in getSamples once, then fail Page 2 IndexedDB write once!
  let failGetSamplesPage2Once = true;
  const origGetSamples = plugin.defaultGetSamples.bind(plugin);
  plugin.onGetSamples = (opts) => {
    if ((opts.afterSampleId ?? 0) >= 2 && failGetSamplesPage2Once) {
      failGetSamplesPage2Once = false;
      const err = new Error('Room cursor read interrupted on page 2');
      (err as unknown as { code: string }).code = 'PERSISTENCE_FAILURE';
      throw err;
    }
    return origGetSamples(opts);
  };

  let failIdbPage2Once = true;
  const flakyStorage: typeof realStorage = Object.create(realStorage);
  flakyStorage.syncNativeSessionBatch = async (params) => {
    if (params.samples.some((s) => s.id === 3) && failIdbPage2Once) {
      failIdbPage2Once = false;
      throw new Error('Simulated IndexedDB write abort on page 2');
    }
    return realStorage.syncNativeSessionBatch(params);
  };

  const nativeProvider = new WaylineNativeGpsProvider({
    plugin,
    isNativePlatform: () => true,
    isAndroidPlatform: () => true,
    pageLimit: 2,
    now: () => baseTime + 30_000,
  });
  const engine = new TrackingEngine({
    storage: flakyStorage,
    ownership,
    liveProvider: nativeProvider,
  });
  const coordinator = new NativeTrackingRecoveryCoordinator({
    plugin,
    storage: flakyStorage,
    ownership,
    engine,
    nativeProvider,
    isNativeAndroid: () => true,
    pageLimit: 2,
  });

  t.after(() => {
    engine.cleanup();
    realStorage.close();
  });

  // Attempt 1: Page 1 commits atomically (ids 1, 2), Page 2 fails in getSamples
  const attempt1 = await coordinator.recoverAtStartup();
  assert.equal(attempt1.recoveredJourneys.length, 0);
  assert.equal(attempt1.failedRecoveries.length, 1);
  assert.match(attempt1.errors[0] ?? '', /Room cursor read interrupted/);
  const afterAttempt1 = await realStorage.getJourneySnapshot(sessionId);
  assert.equal(afterAttempt1?.records.length, 2);
  assert.equal(afterAttempt1?.metadata.sampleRevision, 2);
  assert.equal(afterAttempt1?.metadata.status, 'recording'); // Not prematurely marked recovered!

  // Attempt 2: Resumes from afterSampleId=2, fails IndexedDB write on Page 2
  const attempt2 = await coordinator.recoverAtStartup();
  assert.equal(attempt2.recoveredJourneys.length, 0);
  assert.equal(attempt2.failedRecoveries.length, 1);
  assert.match(attempt2.errors[0] ?? '', /Simulated IndexedDB write abort/);
  assert.equal((await realStorage.getJourneySnapshot(sessionId))?.records.length, 2);

  // Attempt 3: Succeeds cleanly from afterSampleId=2 with zero duplicates or ordinal gaps!
  const attempt3 = await coordinator.recoverAtStartup();
  assert.equal(attempt3.failedRecoveries.length, 0);
  assert.equal(attempt3.errors.length, 0);
  assert.equal(attempt3.recoveredJourneys.length, 1);
  assert.equal(attempt3.recoveredJourneys[0].id, sessionId);
  assert.equal(attempt3.recoveredJourneys[0].status, 'interrupted');

  const finalSnapshot = await realStorage.getJourneySnapshot(sessionId);
  assert.equal(finalSnapshot?.records.length, 4);
  assert.equal(finalSnapshot?.metadata.sampleRevision, 4);
  assert.deepEqual(finalSnapshot?.records.map((r) => r.ordinal), [0, 1, 2, 3]);
  assert.deepEqual(finalSnapshot?.records.map((r) => r.nativeSampleId), [1, 2, 3, 4]);
});

test('Handles active session disappearing mid-recovery, multiple recording rows, permission revocation, metadata conflict, discovery error, and unavailable plugin', async (t) => {
  const baseTime = 1_800_000_000_000;
  const locks = new TestLockManager();
  const ownership = new RecordingOwnership(() => locks);
  const storage = new IndexedDbService(nextDbName(), ownership);
  const plugin = new FakeRecoveryPlugin();

  const nativeProvider = new WaylineNativeGpsProvider({
    plugin,
    isNativePlatform: () => true,
    isAndroidPlatform: () => true,
    pollIntervalMs: 30,
    pageLimit: 2,
    now: () => baseTime + 30_000,
  });
  const engine = new TrackingEngine({
    storage,
    ownership,
    liveProvider: nativeProvider,
  });
  const coordinator = new NativeTrackingRecoveryCoordinator({
    plugin,
    storage,
    ownership,
    engine,
    nativeProvider,
    isNativeAndroid: () => true,
    pageLimit: 2,
  });

  t.after(() => {
    engine.cleanup();
    storage.close();
  });

  // Case 1: Active session disappears between discovery and reattach -> reconciles & backfills without calling startTracking
  const disappearedId = 'jrn-disappeared-mid-recovery';
  plugin.sessions = [
    makePersistedSession(disappearedId, {
      status: 'recording',
      createdAt: baseTime,
      startedAt: baseTime,
      isActiveInService: true,
    }),
    // Stale second 'recording' row must be treated as orphaned!
    makePersistedSession('jrn-stale-second-row', {
      status: 'recording',
      createdAt: baseTime - 50_000,
      startedAt: baseTime - 50_000,
      isActiveInService: false,
    }),
  ];
  plugin.samplesBySession.set(disappearedId, [
    makePersistedSample(1, disappearedId, baseTime + 5_000, 0),
  ]);
  plugin.samplesBySession.set('jrn-stale-second-row', [
    makePersistedSample(2, 'jrn-stale-second-row', baseTime - 45_000, 0),
  ]);
  plugin.state = {
    phase: 'recording',
    activeSessionId: disappearedId,
    sampleCount: 1,
    lastSampleTimestampMs: baseTime + 5_000,
    isLocationAvailable: true,
    lastError: null,
  };

  let stateReads = 0;
  plugin.onGetTrackingState = () => {
    stateReads++;
    if (stateReads >= 2) {
      // Simulate user stopping from notification / service killed right after backfill!
      plugin.state = {
        phase: 'idle',
        activeSessionId: null,
        sampleCount: 0,
        lastSampleTimestampMs: null,
        isLocationAvailable: true,
        lastError: null,
      };
    }
    return { ...plugin.state };
  };

  const disappearedOutcome = await coordinator.recoverAtStartup();
  assert.equal(disappearedOutcome.reattachedSessionId, null);
  assert.equal(plugin.startTrackingCalls.length, 0);
  assert.deepEqual(
    disappearedOutcome.recoveredJourneys.map((j) => j.id).sort(),
    [disappearedId, 'jrn-stale-second-row'].sort()
  );
  assert.equal((await storage.getJourney(disappearedId))?.status, 'interrupted');

  // Case 2: Permission revoked while an active session exists -> preserves backfilled Room samples & surfaces explicit PERMISSION_DENIED
  plugin.onGetTrackingState = undefined;
  stateReads = 0;
  const revokedId = 'jrn-perm-revoked';
  plugin.sessions = [
    makePersistedSession(revokedId, {
      status: 'recording',
      createdAt: baseTime,
      startedAt: baseTime,
      isActiveInService: true,
    }),
  ];
  plugin.samplesBySession.set(revokedId, [
    makePersistedSample(10, revokedId, baseTime + 2_000, 0),
  ]);
  plugin.state = {
    phase: 'recording',
    activeSessionId: revokedId,
    sampleCount: 1,
    lastSampleTimestampMs: baseTime + 2_000,
    isLocationAvailable: true,
    lastError: null,
  };
  plugin.permissionStatus = {
    fineLocation: 'denied',
    coarseLocation: 'denied',
    locationGranted: false,
    notifications: 'granted',
    notificationsRequiredByPlatform: true,
    locationServicesEnabled: true,
  };

  const revokedOutcome = await coordinator.recoverAtStartup();
  assert.equal(revokedOutcome.reattachedSessionId, null);
  assert.equal(revokedOutcome.failedRecoveries.length, 1);
  assert.match(revokedOutcome.errors[0] ?? '', /permission/i);
  assert.equal((await storage.getJourneySnapshot(revokedId))?.records.length, 1);

  // Case 3: Metadata conflict with existing IndexedDB record refuses overwrite
  plugin.permissionStatus.fineLocation = 'granted';
  plugin.permissionStatus.locationGranted = true;
  const conflictId = 'jrn-gpx-conflict';
  await storage.saveCompleteJourney({
    ...makeBrowserMetadata(conflictId, baseTime, 'completed'),
    status: 'interrupted',
    source: 'gpx',
    rawSamples: [makeSample(0, baseTime)],
  });
  plugin.sessions = [
    makePersistedSession(conflictId, {
      status: 'interrupted',
      createdAt: baseTime,
      startedAt: baseTime,
    }),
  ];
  plugin.samplesBySession.set(conflictId, [
    makePersistedSample(20, conflictId, baseTime + 3_000, 0),
  ]);
  plugin.state = {
    phase: 'idle',
    activeSessionId: null,
    sampleCount: 0,
    lastSampleTimestampMs: null,
    isLocationAvailable: true,
    lastError: null,
  };

  const conflictOutcome = await coordinator.recoverAtStartup();
  assert.equal(conflictOutcome.failedRecoveries.length, 1);
  assert.match(conflictOutcome.errors[0] ?? '', /conflicts with native Room session/i);
  assert.equal((await storage.getJourney(conflictId))?.source, 'gpx');

  // Case 4: Session discovery failure protects native local 'recording' rows and surfaces discovery error
  const protectedLocalId = 'jrn-protected-during-discovery-error';
  await storage.createRecording({
    ...makeBrowserMetadata(protectedLocalId, baseTime, 'recording'),
    providerKind: 'capacitor-native',
  });
  plugin.onReconcile = () => {
    const err = new Error('Room database failed to open');
    (err as unknown as { code: string }).code = 'PERSISTENCE_FAILURE';
    throw err;
  };
  const discoveryFailOutcome = await coordinator.recoverAtStartup();
  assert.equal(discoveryFailOutcome.errors.length, 1);
  assert.match(discoveryFailOutcome.errors[0] ?? '', /Native session discovery failed/);
  assert.equal((await storage.getJourney(protectedLocalId))?.status, 'recording');

  // Case 5: Plugin UNIMPLEMENTED falls back gracefully
  plugin.onReconcile = () => {
    const err = new Error('Not implemented on this platform');
    (err as unknown as { code: string }).code = 'UNIMPLEMENTED';
    throw err;
  };
  const unsupportedOutcome = await coordinator.recoverAtStartup();
  assert.equal(unsupportedOutcome.isNativeRecoveryAttempted, false);
  assert.deepEqual(unsupportedOutcome.errors, []);
});

test('Startup recovery handles concurrent native sample arrivals during multi-page backfill without losing samples', async (t) => {
  let fakeNow = 1_800_000_000_000;
  const locks = new TestLockManager();
  const ownership = new RecordingOwnership(() => locks);
  const storage = new IndexedDbService(nextDbName(), ownership);
  const plugin = new FakeRecoveryPlugin();

  const sessionId = 'jrn-concurrent-arrival';
  plugin.sessions = [
    makePersistedSession(sessionId, {
      status: 'recording',
      createdAt: fakeNow,
      startedAt: fakeNow,
      sampleCount: 2,
      sampleRevision: 2,
      isActiveInService: true,
    }),
  ];
  plugin.state = {
    phase: 'recording',
    activeSessionId: sessionId,
    sampleCount: 2,
    lastSampleTimestampMs: fakeNow + 10_000,
    isLocationAvailable: true,
    lastError: null,
  };
  plugin.pushSample(sessionId, makePersistedSample(1, sessionId, fakeNow + 5_000, 0));
  plugin.pushSample(sessionId, makePersistedSample(2, sessionId, fakeNow + 10_000, 1));

  // Inject sample id 3 in Room while Page 1 of backfill is being read!
  let injectedDuringBackfill = false;
  const origGetSamples = plugin.defaultGetSamples.bind(plugin);
  plugin.onGetSamples = (opts) => {
    const res = origGetSamples(opts);
    if (!injectedDuringBackfill && (opts.afterSampleId ?? 0) === 0) {
      injectedDuringBackfill = true;
      plugin.pushSample(sessionId, makePersistedSample(3, sessionId, fakeNow + 15_000, 2));
      plugin.state = {
        ...plugin.state,
        sampleCount: 3,
        lastSampleTimestampMs: fakeNow + 15_000,
      };
    }
    return res;
  };

  fakeNow += 20_000;
  const nativeProvider = new WaylineNativeGpsProvider({
    plugin,
    isNativePlatform: () => true,
    isAndroidPlatform: () => true,
    pollIntervalMs: 25,
    pageLimit: 2,
    now: () => fakeNow,
  });
  const engine = new TrackingEngine({
    storage,
    ownership,
    liveProvider: nativeProvider,
    now: () => fakeNow,
  });
  const coordinator = new NativeTrackingRecoveryCoordinator({
    plugin,
    storage,
    ownership,
    engine,
    nativeProvider,
    isNativeAndroid: () => true,
    pageLimit: 2,
  });

  t.after(() => {
    engine.cleanup();
    storage.close();
  });

  const outcome = await coordinator.recoverAtStartup();
  assert.equal(outcome.reattachedSessionId, sessionId);

  // Wait for immediate reattached catch-up poll to pick up id 3 (which arrived during backfill)
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for concurrent arrival sample')), 1500);
    let settled = false;
    let unsub: (() => void) | null = null;
    unsub = engine.subscribe((snap) => {
      if (!settled && snap.rawSamples.length === 3 && snap.persistedSampleCount === 3) {
        settled = true;
        clearTimeout(timer);
        if (unsub) {
          unsub();
        } else {
          queueMicrotask(() => unsub?.());
        }
        resolve();
      }
    });
  });

  const stored = await storage.getJourneySnapshot(sessionId);
  assert.equal(stored?.records.length, 3);
  assert.deepEqual(stored?.records.map((r) => r.nativeSampleId), [1, 2, 3]);
});

test('Startup recovery handles ownership held by another context without touching recordings', async (t) => {
  const baseTime = 1_800_000_000_000;
  const locks = new TestLockManager();
  const ownership = new RecordingOwnership(() => locks);
  const storage = new IndexedDbService(nextDbName(), ownership);
  const plugin = new FakeRecoveryPlugin();

  const existingLease = await ownership.tryAcquire();
  assert.ok(existingLease);
  t.after(async () => {
    await existingLease.release();
    storage.close();
  });

  const coordinator = new NativeTrackingRecoveryCoordinator({
    plugin,
    storage,
    ownership,
    isNativeAndroid: () => true,
  });

  const outcome = await coordinator.recoverAtStartup();
  assert.equal(outcome.anotherContextOwnsRecording, true);
  assert.equal(outcome.reattachedSessionId, null);
  assert.equal(plugin.reconcileCalls, 0);
  assert.equal(plugin.getSessionsCalls, 0);
  assert.equal(await storage.getJourney('anything'), null);
  void baseTime;
});

test('Startup recovery handles reattachNativeRecording returning false without interrupting active session, restarting service, or leaking ownership', async (t) => {
  const baseTime = 1_800_000_000_000;
  const locks = new TestLockManager();
  const ownership = new RecordingOwnership(() => locks);
  const storage = new IndexedDbService(nextDbName(), ownership);
  const plugin = new FakeRecoveryPlugin();

  const sessionId = 'jrn-reattach-declined';
  plugin.sessions = [
    makePersistedSession(sessionId, {
      name: 'Active Morning Ride',
      status: 'recording',
      createdAt: baseTime,
      startedAt: baseTime,
      sampleCount: 2,
      sampleRevision: 2,
      isActiveInService: true,
    }),
  ];
  plugin.samplesBySession.set(sessionId, [
    makePersistedSample(1, sessionId, baseTime + 5_000, 0),
    makePersistedSample(2, sessionId, baseTime + 10_000, 1),
  ]);
  plugin.state = {
    phase: 'recording',
    activeSessionId: sessionId,
    sampleCount: 2,
    lastSampleTimestampMs: baseTime + 10_000,
    isLocationAvailable: true,
    lastError: null,
  };

  // Pre-seed existing partial IndexedDB recording so we verify existing + backfilled data preservation
  const seedSample = makeSample(0, baseTime + 5_000);
  const seedBaseMeta = {
    id: sessionId,
    name: 'Active Morning Ride',
    createdAt: baseTime,
    startedAt: baseTime,
    endedAt: null,
    durationMs: 0,
    distanceMeters: 0,
    averageSpeedMps: null,
    maxSpeedMps: null,
    sampleCount: 0,
    filteredPointCount: 0,
    startLocation: null,
    endLocation: null,
    status: 'recording' as const,
    source: 'gps' as const,
    providerKind: 'android-fused-service' as const,
    previewCoordinates: [] as Array<[number, number]>,
    sampleRevision: 0,
    statisticsVersion: 1,
    finalizationToken: null,
  };
  await storage.createRecording(seedBaseMeta);
  await storage.appendSampleAndMeta(
    sessionId,
    0,
    baseTime + 5_000,
    seedSample,
    {
      ...seedBaseMeta,
      durationMs: 5_000,
      averageSpeedMps: seedSample.speed,
      maxSpeedMps: seedSample.speed,
      sampleCount: 1,
      filteredPointCount: 1,
      startLocation: { latitude: seedSample.latitude, longitude: seedSample.longitude },
      endLocation: { latitude: seedSample.latitude, longitude: seedSample.longitude },
      previewCoordinates: [[seedSample.longitude, seedSample.latitude]],
      sampleRevision: 1,
    },
    {
      nativeSampleId: 1,
      nativeOrdinal: 0,
      nativeSampleKey: `${sessionId}:0`,
    }
  );

  let leaseAcquireCount = 0;
  let leaseReleaseCount = 0;
  const wrappedOwnership: Pick<RecordingOwnership, 'tryAcquire'> = {
    async tryAcquire() {
      const realLease = await ownership.tryAcquire();
      if (!realLease) return null;
      leaseAcquireCount++;
      return {
        release: async () => {
          leaseReleaseCount++;
          await realLease.release();
        },
      };
    },
  };

  let reattachCalledWithId: string | null = null;
  const stubEngine = {
    getSnapshot: () => ({
      phase: 'idle' as const,
      permissionStatus: 'granted' as const,
      activeJourneyId: null,
      activeJourneyName: null,
      source: 'gps' as const,
      startedAt: null,
      elapsedMs: 0,
      distanceMeters: 0,
      currentSpeedMps: null,
      averageSpeedMps: null,
      latestSample: null,
      rawSamples: [],
      filteredPoints: [],
      persistedSampleCount: 0,
      persistenceError: null,
      finalizationPending: false,
      error: null,
      isSignalLost: false,
      isTestMode: false,
    }),
    reattachNativeRecording: async (opts: { snapshot: { metadata: { id: string } } }) => {
      reattachCalledWithId = opts.snapshot.metadata.id;
      return false;
    },
  };

  const nativeProvider = new WaylineNativeGpsProvider({
    plugin,
    isNativePlatform: () => true,
    isAndroidPlatform: () => true,
    now: () => baseTime + 15_000,
  });

  const coordinator = new NativeTrackingRecoveryCoordinator({
    plugin,
    storage,
    ownership: wrappedOwnership,
    engine: stubEngine,
    nativeProvider,
    isNativeAndroid: () => true,
  });

  t.after(() => {
    storage.close();
  });

  const outcome = await coordinator.recoverAtStartup();

  assert.equal(reattachCalledWithId, sessionId);
  assert.equal(outcome.isNativeRecoveryAttempted, true);
  assert.equal(outcome.reattachedSessionId, null);
  assert.equal(outcome.recoveredJourneys.length, 0);
  assert.equal(outcome.errors.length, 1);
  assert.match(outcome.errors[0] ?? '', new RegExp(sessionId));
  assert.equal(outcome.failedRecoveries.length, 1);
  assert.deepEqual(outcome.failedRecoveries[0], {
    journeyId: sessionId,
    journeyName: 'Active Morning Ride',
    status: 'recording',
    error: outcome.errors[0],
  });

  // Preserve IndexedDB samples & metadata and keep status as 'recording' (never 'interrupted')
  const stored = await storage.getJourneySnapshot(sessionId);
  assert.ok(stored);
  assert.equal(stored.metadata.status, 'recording');
  assert.equal(stored.metadata.name, 'Active Morning Ride');
  assert.equal(stored.metadata.startedAt, baseTime);
  assert.equal(stored.metadata.sampleRevision, 2);
  assert.deepEqual(stored.records.map((r) => r.nativeSampleId), [1, 2]);

  // Never stop or restart native service
  assert.equal(plugin.startTrackingCalls.length, 0);
  assert.equal(plugin.stopTrackingCalls, 0);
  assert.equal(plugin.state.phase, 'recording');
  assert.equal(plugin.state.activeSessionId, sessionId);

  // Ownership lease acquired and properly released because it was not transferred to engine
  assert.equal(leaseAcquireCount, 1);
  assert.equal(leaseReleaseCount, 1);
  const reacquiredLease = await ownership.tryAcquire();
  assert.ok(reacquiredLease);
  await reacquiredLease.release();
});

test('Startup recovery backfills and completes an unfinished IndexedDB journey when Room finished as completed after background Notification Stop', async (t) => {
  const baseTime = 1_800_000_000_000;
  const locks = new TestLockManager();
  const storage = new IndexedDbService(nextDbName(), new RecordingOwnership(() => locks));
  const ownership = new RecordingOwnership(() => locks);
  const sessionId = 'jrn-notif-stopped-while-dead';

  const seedMeta: JourneyMetadata = {
    id: sessionId,
    name: 'Morning Run',
    createdAt: baseTime,
    startedAt: baseTime,
    endedAt: null,
    durationMs: 0,
    distanceMeters: 0,
    averageSpeedMps: null,
    maxSpeedMps: null,
    sampleCount: 0,
    filteredPointCount: 0,
    startLocation: null,
    endLocation: null,
    status: 'recording',
    source: 'gps',
    providerKind: NATIVE_ANDROID_PROVIDER_KIND,
    previewCoordinates: [],
    sampleRevision: 0,
    statisticsVersion: CURRENT_STATISTICS_VERSION,
    finalizationToken: null,
  };
  await storage.createRecording(seedMeta);
  const sample0 = makeSample(0, baseTime);
  await storage.appendSampleAndMeta(
    sessionId,
    0,
    baseTime,
    sample0,
    {
      ...seedMeta,
      sampleCount: 1,
      filteredPointCount: 1,
      sampleRevision: 1,
      startLocation: { latitude: sample0.latitude, longitude: sample0.longitude },
      endLocation: { latitude: sample0.latitude, longitude: sample0.longitude },
      previewCoordinates: [[sample0.longitude, sample0.latitude]],
    },
    { nativeSampleId: 1, nativeOrdinal: 0, nativeSampleKey: `native:${sessionId}:1` }
  );

  const endedAt = baseTime + 20_000;
  const completedSession = makePersistedSession(sessionId, {
    name: 'Morning Run',
    status: 'completed',
    createdAt: baseTime,
    startedAt: baseTime,
    endedAt,
    durationMs: 20_000,
    sampleCount: 3,
    sampleRevision: 3,
    isActiveInService: false,
  });

  const plugin = new FakeRecoveryPlugin();
  plugin.state = {
    phase: 'idle',
    activeSessionId: null,
    sampleCount: 0,
    lastSampleTimestampMs: null,
    isLocationAvailable: true,
    lastError: null,
  };
  plugin.sessions = [completedSession];
  plugin.samplesBySession.set(sessionId, [
    makePersistedSample(1, sessionId, baseTime, 0),
    makePersistedSample(2, sessionId, baseTime + 10_000, 1),
    makePersistedSample(3, sessionId, endedAt, 2),
  ]);

  const nativeProvider = new WaylineNativeGpsProvider({
    plugin,
    isNativePlatform: () => true,
    isAndroidPlatform: () => true,
    now: () => endedAt + 5_000,
  });
  const engine = new TrackingEngine({
    storage,
    ownership,
    liveProvider: nativeProvider,
    now: () => endedAt + 5_000,
  });
  const coordinator = new NativeTrackingRecoveryCoordinator({
    plugin,
    storage,
    ownership,
    engine,
    nativeProvider,
    isNativeAndroid: () => true,
  });

  t.after(() => {
    engine.cleanup();
    storage.close();
  });

  const outcome = await coordinator.recoverAtStartup();

  assert.equal(outcome.isNativeRecoveryAttempted, true);
  assert.equal(outcome.reattachedSessionId, null);
  assert.equal(outcome.recoveredJourneys.length, 0);
  assert.equal(outcome.failedRecoveries.length, 0);
  assert.equal(outcome.errors.length, 0);

  const snapshot = await storage.getJourneySnapshot(sessionId);
  assert.ok(snapshot);
  assert.equal(snapshot.metadata.status, 'completed');
  assert.equal(snapshot.metadata.endedAt, endedAt);
  assert.equal(snapshot.records.length, 3);
  assert.deepEqual(snapshot.records.map((r) => r.nativeSampleId), [1, 2, 3]);
});

test('Startup recovery reconciles mid-reattach Notification Stop as completed instead of interrupted', async (t) => {
  const baseTime = 1_800_000_000_000;
  const locks = new TestLockManager();
  const storage = new IndexedDbService(nextDbName(), new RecordingOwnership(() => locks));
  const ownership = new RecordingOwnership(() => locks);
  const sessionId = 'jrn-mid-reattach-notif-stop';
  const endedAt = baseTime + 15_000;

  const plugin = new FakeRecoveryPlugin();
  plugin.state = {
    phase: 'recording',
    activeSessionId: sessionId,
    sampleCount: 1,
    lastSampleTimestampMs: baseTime,
    isLocationAvailable: true,
    lastError: null,
  };
  plugin.sessions = [
    makePersistedSession(sessionId, {
      name: 'Mid Attach Stop',
      status: 'recording',
      createdAt: baseTime,
      startedAt: baseTime,
      sampleCount: 1,
      sampleRevision: 1,
      isActiveInService: true,
    }),
  ];
  plugin.samplesBySession.set(sessionId, [makePersistedSample(1, sessionId, baseTime, 0)]);

  let stateCalls = 0;
  plugin.onGetTrackingState = async () => {
    stateCalls++;
    if (stateCalls >= 2) {
      plugin.pushSample(sessionId, makePersistedSample(2, sessionId, endedAt, 1));
      plugin.sessions = [
        makePersistedSession(sessionId, {
          name: 'Mid Attach Stop',
          status: 'completed',
          createdAt: baseTime,
          startedAt: baseTime,
          endedAt,
          durationMs: 15_000,
          sampleCount: 2,
          sampleRevision: 2,
          isActiveInService: false,
        }),
      ];
      plugin.state = {
        phase: 'idle',
        activeSessionId: null,
        sampleCount: 0,
        lastSampleTimestampMs: null,
        isLocationAvailable: true,
        lastError: null,
      };
    }
    return { ...plugin.state };
  };

  const nativeProvider = new WaylineNativeGpsProvider({
    plugin,
    isNativePlatform: () => true,
    isAndroidPlatform: () => true,
    now: () => endedAt + 1_000,
  });
  const engine = new TrackingEngine({
    storage,
    ownership,
    liveProvider: nativeProvider,
    now: () => endedAt + 1_000,
  });
  const coordinator = new NativeTrackingRecoveryCoordinator({
    plugin,
    storage,
    ownership,
    engine,
    nativeProvider,
    isNativeAndroid: () => true,
  });

  t.after(() => {
    engine.cleanup();
    storage.close();
  });

  const outcome = await coordinator.recoverAtStartup();

  assert.equal(outcome.reattachedSessionId, null);
  assert.equal(outcome.recoveredJourneys.length, 0);
  assert.equal(outcome.failedRecoveries.length, 0);
  assert.equal(outcome.errors.length, 0);

  const stored = await storage.getJourneySnapshot(sessionId);
  assert.ok(stored);
  assert.equal(stored.metadata.status, 'completed');
  assert.equal(stored.metadata.endedAt, endedAt);
  assert.equal(stored.records.length, 2);
});

test('Regression 7: StrictMode double recoverAtStartup overlapping startTracking coordinates cleanly without false Another Route Tracker tab or cancellation errors', async (t) => {
  let fakeNow = 1_800_000_000_000;
  const locks = new TestLockManager();
  const ownership = new RecordingOwnership(() => locks);
  const storage = new IndexedDbService(nextDbName(), ownership);
  const plugin = new FakeRecoveryPlugin();

  let releaseGetSessions!: () => void;
  const getSessionsGate = new Promise<void>((resolve) => {
    releaseGetSessions = resolve;
  });
  plugin.onGetSessions = async () => {
    await getSessionsGate;
    return {
      count: plugin.sessions.length,
      sessions: plugin.sessions,
      state: { ...plugin.state },
    };
  };

  const nativeProvider = new WaylineNativeGpsProvider({
    plugin,
    isNativePlatform: () => true,
    isAndroidPlatform: () => true,
    initialPositionFetcher: async () => makeSample(0, fakeNow),
    pollIntervalMs: 30,
    now: () => fakeNow + 5_000,
  });
  const engine = new TrackingEngine({
    storage,
    ownership,
    liveProvider: nativeProvider,
    now: () => fakeNow + 5_000,
  });
  const coordinator = new NativeTrackingRecoveryCoordinator({
    plugin,
    storage,
    ownership,
    engine,
    nativeProvider,
    isNativeAndroid: () => true,
  });
  t.after(() => {
    engine.cleanup();
    storage.close();
  });

  // StrictMode mounts trigger two back-to-back recoverAtStartup calls while user taps Start Tracking mid-recovery
  const recoveryA = coordinator.recoverAtStartup();
  const recoveryB = coordinator.recoverAtStartup();
  await new Promise((r) => setTimeout(r, 10));

  const startPromise = engine.startTracking({ useTestMode: false, customName: 'User Start During Recovery' });
  releaseGetSessions();

  const [outA, outB, started] = await Promise.all([recoveryA, recoveryB, startPromise]);
  assert.equal(outA, outB);
  assert.equal(outA.anotherContextOwnsRecording, false);
  assert.equal(outA.errors.length, 0);
  assert.equal(started, true);

  const snap = engine.getSnapshot();
  assert.equal(snap.phase, 'recording');
  assert.equal(snap.error, null);
  assert.equal(snap.persistenceError, null);
  assert.equal(plugin.startTrackingCalls.length, 1);

  const saved = await engine.stopTracking();
  assert.ok(saved);
  assert.equal(saved.status, 'completed');
});

test('Regression 8: recoverAtStartup called while startTracking is in requesting-permission waits instead of reporting anotherContextOwnsRecording or superseding start', async (t) => {
  let fakeNow = 1_800_000_000_000;
  const locks = new TestLockManager();
  const ownership = new RecordingOwnership(() => locks);
  const storage = new IndexedDbService(nextDbName(), ownership);
  const plugin = new FakeRecoveryPlugin();

  const orphanId = 'jrn-old-orphan';
  plugin.sessions = [
    makePersistedSession(orphanId, {
      status: 'recording',
      createdAt: fakeNow - 60_000,
      startedAt: fakeNow - 60_000,
      checkpointCaptureAt: fakeNow - 30_000,
      sampleCount: 1,
      sampleRevision: 1,
      isActiveInService: false,
    }),
  ];
  plugin.pushSample(orphanId, makePersistedSample(1, orphanId, fakeNow - 30_000, 0));

  let releaseInitialFix!: () => void;
  const initialFixGate = new Promise<void>((resolve) => {
    releaseInitialFix = resolve;
  });

  const nativeProvider = new WaylineNativeGpsProvider({
    plugin,
    isNativePlatform: () => true,
    isAndroidPlatform: () => true,
    initialPositionFetcher: async () => {
      await initialFixGate;
      return makeSample(0, fakeNow);
    },
    pollIntervalMs: 30,
    now: () => fakeNow + 5_000,
  });
  const engine = new TrackingEngine({
    storage,
    ownership,
    liveProvider: nativeProvider,
    now: () => fakeNow + 5_000,
  });
  const coordinator = new NativeTrackingRecoveryCoordinator({
    plugin,
    storage,
    ownership,
    engine,
    nativeProvider,
    isNativeAndroid: () => true,
  });
  t.after(() => {
    engine.cleanup();
    storage.close();
  });

  const startPromise = engine.startTracking({ useTestMode: false, customName: 'Start First' });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(engine.getSnapshot().phase, 'requesting-permission');

  const recoveryPromise = coordinator.recoverAtStartup();
  releaseInitialFix();

  const [started, recoveryOutcome] = await Promise.all([startPromise, recoveryPromise]);
  assert.equal(started, true);
  assert.equal(recoveryOutcome.anotherContextOwnsRecording, false);
  assert.equal(recoveryOutcome.reattachedSessionId, engine.getSnapshot().activeJourneyId);
  assert.equal(recoveryOutcome.recoveredJourneys.some((j) => j.id === orphanId), true);
  assert.equal(engine.getSnapshot().phase, 'recording');
  assert.equal(engine.getSnapshot().error, null);
  assert.equal(engine.getSnapshot().persistenceError, null);

  const saved = await engine.stopTracking();
  assert.ok(saved);
  assert.equal(saved.status, 'completed');
});

test('Regression 9: aborted fatal stop leaving Room recording and failed reattach never retain stale persistenceError or Persisted 0 of 0 state', async (t) => {
  const baseTime = 1_800_000_000_000;
  const locks = new TestLockManager();
  const ownership = new RecordingOwnership(() => locks);
  const storage = new IndexedDbService(nextDbName(), ownership);
  const plugin = new FakeRecoveryPlugin();

  const nativeProvider = new WaylineNativeGpsProvider({
    plugin,
    isNativePlatform: () => true,
    isAndroidPlatform: () => true,
    initialPositionFetcher: async () => makeSample(0, baseTime),
    pollIntervalMs: 25,
    now: () => baseTime + 5_000,
  });
  const engine = new TrackingEngine({
    storage,
    ownership,
    liveProvider: nativeProvider,
    now: () => baseTime + 5_000,
  });
  t.after(() => {
    engine.cleanup();
    storage.close();
  });

  assert.equal(await engine.startTracking({ useTestMode: false, customName: 'Fatal Aborted Drain' }), true);
  const sessionId = engine.getSnapshot().activeJourneyId!;

  plugin.onGetSessions = async () => ({
    count: 1,
    sessions: [
      makePersistedSession(sessionId, {
        status: 'recording',
        isActiveInService: false,
      }),
    ],
    state: { ...plugin.state },
  });
  plugin.emitState({
    phase: 'error',
    activeSessionId: sessionId,
    sampleCount: 0,
    lastSampleTimestampMs: null,
    isLocationAvailable: false,
    lastError: {
      code: 'PERSISTENCE_FAILURE',
      message: 'Aborted interruption drain for session.',
    },
  });

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for aborted fatal state')), 1500);
    const unsub = engine.subscribe((snap) => {
      if (snap.phase === 'error' && snap.activeJourneyId === null) {
        clearTimeout(timer);
        unsub();
        resolve();
      }
    });
  });

  // No stale persistenceError alongside error when activeJourneyId is null
  assert.equal(engine.getSnapshot().persistenceError, null);
  assert.equal(engine.getSnapshot().error?.nativeCode, 'PERSISTENCE_FAILURE');

  // Failed reattach also leaves persistenceError null rather than mixing errors
  const storedSnapshot = await storage.getJourneySnapshot(sessionId);
  assert.ok(storedSnapshot);
  plugin.state = {
    phase: 'idle',
    activeSessionId: null,
    sampleCount: 0,
    lastSampleTimestampMs: null,
    isLocationAvailable: true,
    lastError: null,
  };
  await assert.rejects(
    engine.reattachNativeRecording({
      snapshot: storedSnapshot,
      nativeProvider,
    })
  );
  assert.equal(engine.getSnapshot().persistenceError, null);
  assert.ok(engine.getSnapshot().error);
});

test('Regression 10: recovery + live native tracking matches exact Room samples in IndexedDB without dev-test leakage and uses native Android defaults', async (t) => {
  let fakeNow = 1_800_000_000_000;
  const locks = new TestLockManager();
  const ownership = new RecordingOwnership(() => locks);
  const storage = new IndexedDbService(nextDbName(), ownership);
  const plugin = new FakeRecoveryPlugin();

  const nativeProvider = new WaylineNativeGpsProvider({
    plugin,
    isNativePlatform: () => true,
    isAndroidPlatform: () => true,
    initialPositionFetcher: async () => makeSample(0, fakeNow),
    pollIntervalMs: 25,
    pageLimit: 50,
    now: () => fakeNow,
  });
  assert.equal(nativeProvider.kind, 'capacitor-native');
  assert.equal(nativeProvider.supportsReliableBackgroundTracking, true);

  const engine = new TrackingEngine({
    storage,
    ownership,
    liveProvider: nativeProvider,
    now: () => fakeNow,
  });
  const coordinator = new NativeTrackingRecoveryCoordinator({
    plugin,
    storage,
    ownership,
    engine,
    nativeProvider,
    isNativeAndroid: () => true,
  });
  t.after(() => {
    engine.cleanup();
    storage.close();
  });

  assert.equal(await engine.startTracking({ useTestMode: false, customName: 'Fidelity Route' }), true);
  const sessionId = engine.getSnapshot().activeJourneyId!;
  assert.equal(engine.getSnapshot().source, 'gps');
  assert.equal(engine.getSnapshot().isTestMode, false);

  for (let i = 1; i <= 16; i += 1) {
    fakeNow += 2_000;
    plugin.pushSample(sessionId, makePersistedSample(i, sessionId, fakeNow, i));
  }

  // Simulate transient availability dip followed by sample restoration
  plugin.emitState({
    phase: 'recording',
    activeSessionId: sessionId,
    sampleCount: 16,
    lastSampleTimestampMs: fakeNow,
    isLocationAvailable: false,
    lastError: null,
  });
  await new Promise((r) => setTimeout(r, 60));

  fakeNow += 2_000;
  plugin.pushSample(sessionId, makePersistedSample(17, sessionId, fakeNow, 17));
  plugin.emitState({
    phase: 'recording',
    activeSessionId: sessionId,
    sampleCount: 17,
    lastSampleTimestampMs: fakeNow,
    isLocationAvailable: true,
    lastError: null,
  });

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for all 18 samples')), 2000);
    const unsub = engine.subscribe((snap) => {
      if (snap.rawSamples.length === 18 && snap.persistedSampleCount === 18 && !snap.isSignalLost) {
        clearTimeout(timer);
        unsub();
        resolve();
      }
    });
  });

  // Calling recoverAtStartup mid-flight protects the active session and does not double-start
  const midRecovery = await coordinator.recoverAtStartup();
  assert.equal(midRecovery.reattachedSessionId, sessionId);
  assert.equal(plugin.startTrackingCalls.length, 1);

  const saved = await engine.stopTracking();
  assert.ok(saved);
  assert.equal(saved.status, 'completed');
  assert.equal(saved.providerKind, 'capacitor-native');
  assert.equal(saved.source, 'gps');
  assert.equal(saved.sampleCount, 18);

  const stored = await storage.getJourneySnapshot(sessionId);
  assert.ok(stored);
  assert.equal(stored.records.length, 18);
  assert.deepEqual(
    stored.records.filter((r) => r.nativeSampleId !== undefined).map((r) => r.nativeSampleId),
    Array.from({ length: 17 }, (_, idx) => idx + 1)
  );
});

test('Regression 11: deleting a recovered native session prevents orphan resurrection on subsequent recovery while active sessions still reattach', async (t) => {
  let fakeNow = 1_800_000_000_000;
  const locks = new TestLockManager();
  const ownership = new RecordingOwnership(() => locks);
  const storage = new IndexedDbService(nextDbName(), ownership);
  const plugin = new FakeRecoveryPlugin();

  const nativeProvider = new WaylineNativeGpsProvider({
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
    liveProvider: nativeProvider,
    now: () => fakeNow,
  });
  const coordinator = new NativeTrackingRecoveryCoordinator({
    plugin,
    storage,
    ownership,
    engine,
    nativeProvider,
    isNativeAndroid: () => true,
  });
  t.after(() => {
    engine.cleanup();
    storage.close();
  });

  const orphanSessionId = 'jrn-deleted-orphan';
  plugin.sessions.push(
    makePersistedSession(orphanSessionId, {
      name: 'Deleted Crash Run',
      status: 'interrupted',
      createdAt: fakeNow,
      startedAt: fakeNow,
      endedAt: fakeNow + 5_000,
      sampleCount: 1,
      sampleRevision: 1,
      isActiveInService: false,
    })
  );
  plugin.pushSample(orphanSessionId, makePersistedSample(1, orphanSessionId, fakeNow, 0));

  const firstRecovery = await coordinator.recoverAtStartup();
  assert.equal(firstRecovery.recoveredJourneys.length, 1);
  assert.equal(firstRecovery.recoveredJourneys[0].id, orphanSessionId);
  assert.equal((await storage.listJourneys()).length, 1);

  // User deletes the recovered journey from IndexedDB History
  await storage.deleteJourney(orphanSessionId);
  assert.equal((await storage.listJourneys()).length, 0);

  // Subsequent recovery (even while Room still retains the interrupted row) does NOT resurrect it
  const secondRecovery = await coordinator.recoverAtStartup();
  assert.equal(secondRecovery.recoveredJourneys.length, 0);
  assert.equal((await storage.listJourneys()).length, 0);

  // Meanwhile, a live active session in the service still reattaches cleanly
  const activeSessionId = 'jrn-live-active';
  plugin.sessions.push(
    makePersistedSession(activeSessionId, {
      name: 'Active Reattach',
      status: 'recording',
      createdAt: fakeNow + 10_000,
      startedAt: fakeNow + 10_000,
      sampleCount: 1,
      sampleRevision: 1,
      isActiveInService: true,
    })
  );
  plugin.pushSample(activeSessionId, makePersistedSample(2, activeSessionId, fakeNow + 10_000, 0));
  plugin.state = {
    phase: 'recording',
    activeSessionId,
    sampleCount: 1,
    lastSampleTimestampMs: fakeNow + 10_000,
    isLocationAvailable: true,
    lastError: null,
  };

  const thirdRecovery = await coordinator.recoverAtStartup();
  assert.equal(thirdRecovery.reattachedSessionId, activeSessionId);
  assert.equal(engine.getSnapshot().activeJourneyId, activeSessionId);
});



