import { Capacitor } from '@capacitor/core';
import { Geolocation } from '@capacitor/geolocation';
import type {
  ExternalNativeStopEvent,
  GpsError,
  GpsPermissionStatus,
  GpsProvider,
  GpsSample,
  GpsWatchCallbacks,
  GpsWatchOptions,
  ManagedGpsProvider,
  ManagedGpsWatchHandle,
} from '../../types/gps';
import {
  clampFutureToleranceSample,
  LIVE_GPS_FUTURE_TOLERANCE_MS,
} from '../../utils/liveGpsValidation';
import {
  normalizeNativeSampleKey,
  toNativeSampleIdentity,
} from '../../utils/sampleOrder';
import { browserGeolocationProvider } from './GpsProvider';
import {
  createWaylineListenerRegistry,
  mapWaylinePermissionStatus,
  mapWaylineSampleToGpsSample,
  normalizeWaylineError,
  WAYLINE_MAX_SAMPLES_PAGE_LIMIT,
  WaylineTracking,
  type WaylineLocationConfig,
  type WaylinePermissionAlias,
  type WaylinePermissionStatus,
  type WaylinePersistedSample,
  type WaylineTrackingErrorEvent,
  type WaylineTrackingPluginInterface,
  type WaylineTrackingStateSnapshot,
} from './WaylineTrackingPlugin';

const DEFAULT_POLL_INTERVAL_MS = 2500;
const DEFAULT_PAGE_LIMIT = 200;
const DEFAULT_START_CONFIRM_TIMEOUT_MS = 10000;
const DEFAULT_STOP_CONFIRM_TIMEOUT_MS = 5000;
const STATE_POLL_STEP_MS = 200;

export interface WaylineNativeGpsProviderOptions {
  plugin?: WaylineTrackingPluginInterface;
  webFallback?: GpsProvider;
  initialPositionFetcher?: () => Promise<GpsSample>;
  isNativePlatform?: () => boolean;
  isAndroidPlatform?: () => boolean;
  pollIntervalMs?: number;
  pageLimit?: number;
  startConfirmTimeoutMs?: number;
  stopConfirmTimeoutMs?: number;
  now?: () => number;
  subscribeVisibility?: (onVisible: () => void) => () => void;
}

export interface WaylineReattachWatchOptions {
  sessionId: string;
  initialAfterSampleId?: number;
  seenNativeSampleIds?: Iterable<number>;
  seenNativeSampleKeys?: Iterable<string>;
  lastObservedSampleCount?: number;
}

interface ActiveSessionContext {
  generation: number;
  sessionId: string;
  stop: () => Promise<ExternalNativeStopEvent>;
  dispose: () => void;
}

interface PassiveLocationObserver {
  onSample: (sample: GpsSample) => void;
  onError: (error: GpsError) => void;
}

function defaultVisibilitySubscriber(onVisible: () => void): () => void {
  if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') {
    return () => {};
  }
  const onVisibilityChange = () => {
    if (document.visibilityState === 'visible') {
      onVisible();
    }
  };
  document.addEventListener('visibilitychange', onVisibilityChange);
  const hasWindow =
    typeof window !== 'undefined' && typeof window.addEventListener === 'function';
  if (hasWindow) {
    window.addEventListener('focus', onVisible);
  }
  return () => {
    document.removeEventListener('visibilitychange', onVisibilityChange);
    if (hasWindow) {
      window.removeEventListener('focus', onVisible);
    }
  };
}

async function defaultInitialPositionFetcher(): Promise<GpsSample> {
  const position = await Geolocation.getCurrentPosition({
    enableHighAccuracy: true,
    timeout: 20000,
    maximumAge: 0,
    enableLocationFallback: true,
  });
  const validTimestamp =
    Number.isFinite(position.timestamp) && position.timestamp > 0 ? position.timestamp : null;
  return {
    latitude: position.coords.latitude,
    longitude: position.coords.longitude,
    timestamp: validTimestamp ?? Date.now(),
    ...(validTimestamp !== null ? { capturedAt: validTimestamp } : {}),
    accuracy:
      Number.isFinite(position.coords.accuracy) && position.coords.accuracy >= 0
        ? position.coords.accuracy
        : -1,
    altitude:
      position.coords.altitude !== null && Number.isFinite(position.coords.altitude)
        ? position.coords.altitude
        : null,
    verticalAccuracy:
      typeof position.coords.altitudeAccuracy === 'number' &&
      Number.isFinite(position.coords.altitudeAccuracy) &&
      position.coords.altitudeAccuracy >= 0
        ? position.coords.altitudeAccuracy
        : null,
    speed:
      position.coords.speed !== null &&
      Number.isFinite(position.coords.speed) &&
      position.coords.speed >= 0
        ? position.coords.speed
        : null,
    heading:
      position.coords.heading !== null &&
      Number.isFinite(position.coords.heading) &&
      position.coords.heading >= 0 &&
      position.coords.heading <= 360
        ? position.coords.heading
        : null,
    provider: 'fused',
    source: 'gps',
  };
}

function generateNativeSessionId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `jrn-${crypto.randomUUID()}`;
  }
  return `jrn-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function isPromptableState(state: WaylinePermissionStatus['fineLocation']): boolean {
  return state === 'prompt' || state === 'prompt-with-rationale';
}

function canPromptLocation(status: WaylinePermissionStatus): boolean {
  return (
    !status.locationGranted &&
    (isPromptableState(status.fineLocation) || isPromptableState(status.coarseLocation))
  );
}

function canPromptNotifications(status: WaylinePermissionStatus): boolean {
  return status.notificationsRequiredByPlatform && isPromptableState(status.notifications);
}

export function sortSamplesChronologically(
  samples: WaylinePersistedSample[]
): WaylinePersistedSample[] {
  return [...samples].sort((a, b) => {
    if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
    const ordA = a.ordinal ?? Number.MAX_SAFE_INTEGER;
    const ordB = b.ordinal ?? Number.MAX_SAFE_INTEGER;
    if (ordA !== ordB) return ordA - ordB;
    return a.id - b.id;
  });
}

function buildLocationConfig(options: GpsWatchOptions): WaylineLocationConfig {
  const intervalMillis = Math.max(1000, Math.round(options.targetIntervalMs || 5000));
  const minUpdateIntervalMillis = Math.max(500, Math.min(2000, intervalMillis));
  const minUpdateDistanceMeters = Math.max(0, options.distanceFilterMeters ?? 0);
  return {
    intervalMillis,
    minUpdateIntervalMillis,
    maxUpdateDelayMillis: 0,
    minUpdateDistanceMeters,
    priority: options.highAccuracy ? 'highAccuracy' : 'balancedPower',
    waitForAccurateLocation: false,
  };
}

function isTerminalStopState(
  snapshot: WaylineTrackingStateSnapshot,
  sessionId: string
): boolean {
  return (
    snapshot.phase === 'idle' ||
    snapshot.phase === 'error' ||
    (snapshot.activeSessionId !== null && snapshot.activeSessionId !== sessionId)
  );
}

/**
 * TypeScript GpsProvider adapter for the native Stage 2.4/2.5 WaylineTracking
 * Android foreground location service and Room sample database.
 */
export class WaylineNativeGpsProvider implements ManagedGpsProvider {
  readonly kind = 'capacitor-native' as const;

  private readonly plugin: WaylineTrackingPluginInterface;
  private readonly webFallback?: GpsProvider;
  private readonly initialPositionFetcher: () => Promise<GpsSample>;
  private readonly isNativePlatform: () => boolean;
  private readonly isAndroidPlatform: () => boolean;
  private readonly pollIntervalMs: number;
  private readonly pageLimit: number;
  private readonly startConfirmTimeoutMs: number;
  private readonly stopConfirmTimeoutMs: number;
  private readonly now: () => number;
  private readonly subscribeVisibility: (onVisible: () => void) => () => void;

  private activeGeneration = 0;
  private activeSession: ActiveSessionContext | null = null;
  private readonly pendingStopPromises = new Set<Promise<void>>();
  private readonly liveObservers = new Set<PassiveLocationObserver>();
  private readonly sessionStateListeners = new Set<(active: boolean) => void>();
  private permissionRequestInFlight: Promise<WaylinePermissionStatus> | null = null;

  constructor(options: WaylineNativeGpsProviderOptions = {}) {
    this.plugin = options.plugin ?? WaylineTracking;
    this.webFallback = options.webFallback;
    this.initialPositionFetcher =
      options.initialPositionFetcher ?? defaultInitialPositionFetcher;
    this.isNativePlatform = options.isNativePlatform ?? (() => Capacitor.isNativePlatform());
    this.isAndroidPlatform =
      options.isAndroidPlatform ?? (() => Capacitor.getPlatform() === 'android');
    this.pollIntervalMs = Math.max(20, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    this.pageLimit = Math.min(
      WAYLINE_MAX_SAMPLES_PAGE_LIMIT,
      Math.max(1, options.pageLimit ?? DEFAULT_PAGE_LIMIT)
    );
    this.startConfirmTimeoutMs = Math.max(
      100,
      options.startConfirmTimeoutMs ?? DEFAULT_START_CONFIRM_TIMEOUT_MS
    );
    this.stopConfirmTimeoutMs = Math.max(
      100,
      options.stopConfirmTimeoutMs ?? DEFAULT_STOP_CONFIRM_TIMEOUT_MS
    );
    this.now = options.now ?? (() => Date.now());
    this.subscribeVisibility =
      options.subscribeVisibility ?? defaultVisibilitySubscriber;
  }

  private getWebFallback(): GpsProvider {
    return this.webFallback ?? browserGeolocationProvider;
  }

  get supportsReliableBackgroundTracking(): boolean {
    return this.isNativePlatform() && this.isAndroidPlatform();
  }

  async checkPermission(): Promise<GpsPermissionStatus> {
    if (!this.isNativePlatform()) {
      return this.getWebFallback().checkPermission();
    }
    try {
      const status = await this.plugin.checkPermissions();
      return mapWaylinePermissionStatus(status);
    } catch {
      return 'unknown';
    }
  }

  async ensureLocationPermissions(includeNotifications = false): Promise<GpsPermissionStatus> {
    if (!this.isNativePlatform()) {
      return this.getWebFallback().checkPermission();
    }
    const status = await this.ensurePermissions(includeNotifications);
    return mapWaylinePermissionStatus(status);
  }

  private async ensurePermissions(includeNotifications: boolean): Promise<WaylinePermissionStatus> {
    if (this.permissionRequestInFlight) {
      return this.permissionRequestInFlight;
    }

    const run = async (): Promise<WaylinePermissionStatus> => {
      let status = await this.plugin.checkPermissions();
      const aliasesToRequest: WaylinePermissionAlias[] = [];
      if (canPromptLocation(status)) {
        aliasesToRequest.push('location');
      }
      if (includeNotifications && canPromptNotifications(status)) {
        aliasesToRequest.push('notifications');
      }

      if (aliasesToRequest.length > 0) {
        status = await this.plugin.requestPermissions({ permissions: aliasesToRequest });
      }

      if (!status.locationGranted) {
        throw {
          code: 'PERMISSION_DENIED',
          message: 'Allow location access to use GPS tracking.',
          timestamp: this.now(),
          nativeCode: 'PERMISSION_MISSING',
        } satisfies GpsError;
      }

      if (!status.locationServicesEnabled) {
        throw {
          code: 'POSITION_UNAVAILABLE',
          message: 'Device location services are turned off. Enable Location in system settings.',
          timestamp: this.now(),
          nativeCode: 'LOCATION_ENGINE_FAILURE',
        } satisfies GpsError;
      }

      return status;
    };

    const promise = run().finally(() => {
      if (this.permissionRequestInFlight === promise) {
        this.permissionRequestInFlight = null;
      }
    });
    this.permissionRequestInFlight = promise;
    return promise;
  }

  async requestInitialPosition(): Promise<GpsSample> {
    if (!this.isNativePlatform()) {
      return this.getWebFallback().requestInitialPosition();
    }

    try {
      await this.ensurePermissions(false);
    } catch (error) {
      throw normalizeWaylineError(error, this.now());
    }

    try {
      const sample = await this.initialPositionFetcher();
      return clampFutureToleranceSample(sample, this.now());
    } catch (error) {
      throw normalizeWaylineError(error, this.now());
    }
  }

  /**
   * Non-managed GpsProvider wrapper. Prefer `startManagedWatch` (used by TrackingEngine)
   * when lifecycle ownership and final Room sample draining are required.
   */
  startWatching(options: GpsWatchOptions, callbacks: GpsWatchCallbacks): () => void {
    if (!this.isNativePlatform()) {
      return this.getWebFallback().startWatching(options, callbacks);
    }

    let cancelled = false;
    let resolvedHandle: ManagedGpsWatchHandle | null = null;

    const startPromise = this.startManagedWatch(options, callbacks)
      .then((handle) => {
        if (cancelled) {
          return this.trackPendingStop(
            handle
              .stopAndDrain()
              .then(
                () => undefined,
                () => undefined
              )
              .finally(() => handle.dispose())
          );
        }
        resolvedHandle = handle;
        return undefined;
      })
      .catch((error) => {
        if (!cancelled) {
          callbacks.onError(normalizeWaylineError(error, this.now()));
        }
      });

    return () => {
      cancelled = true;
      if (resolvedHandle) {
        const handle = resolvedHandle;
        resolvedHandle = null;
        void this.trackPendingStop(
          handle
            .stopAndDrain()
            .then(
              () => undefined,
              () => undefined
            )
            .finally(() => handle.dispose())
        );
      } else {
        void this.trackPendingStop(startPromise.then(() => undefined));
      }
    };
  }

  hasActiveManagedSession(): boolean {
    return this.activeSession !== null;
  }

  subscribeManagedSessionState(listener: (active: boolean) => void): () => void {
    this.sessionStateListeners.add(listener);
    return () => {
      this.sessionStateListeners.delete(listener);
    };
  }

  private setActiveSession(next: ActiveSessionContext | null): void {
    const wasActive = this.activeSession !== null;
    this.activeSession = next;
    const isActive = this.activeSession !== null;
    if (wasActive !== isActive) {
      for (const listener of [...this.sessionStateListeners]) {
        try {
          listener(isActive);
        } catch {
          // Live-sharing observers must never interfere with recording.
        }
      }
    }
  }

  subscribePassiveLocationUpdates(observer: PassiveLocationObserver): () => void {
    this.liveObservers.add(observer);
    return () => {
      this.liveObservers.delete(observer);
    };
  }

  private notifyPassiveSample(sample: GpsSample): void {
    for (const observer of [...this.liveObservers]) {
      try {
        observer.onSample(sample);
      } catch {
        // Passive live-sharing observers must never interfere with recording.
      }
    }
  }

  private notifyPassiveError(error: GpsError): void {
    for (const observer of [...this.liveObservers]) {
      try {
        observer.onError(error);
      } catch {
        // Passive live-sharing observers must never interfere with recording.
      }
    }
  }

  whenPendingStopsSettled(): Promise<void> {
    return Promise.all([...this.pendingStopPromises]).then(() => undefined);
  }

  private trackPendingStop(promise: Promise<void>): Promise<void> {
    this.pendingStopPromises.add(promise);
    return promise.finally(() => {
      this.pendingStopPromises.delete(promise);
    });
  }

  async reattachManagedWatch(
    options: WaylineReattachWatchOptions,
    callbacks: GpsWatchCallbacks
  ): Promise<ManagedGpsWatchHandle> {
    if (!this.isNativePlatform()) {
      throw normalizeWaylineError(
        {
          code: 'UNAVAILABLE',
          message: 'Native tracking reattachment is only supported on native Android.',
        },
        this.now()
      );
    }

    const sessionId = options.sessionId?.trim();
    if (!sessionId) {
      throw normalizeWaylineError(
        {
          code: 'INVALID_START_REQUEST',
          message: 'A non-empty native sessionId is required to reattach.',
        },
        this.now()
      );
    }

    const generation = ++this.activeGeneration;
    if (this.activeSession) {
      this.activeSession.dispose();
      this.setActiveSession(null);
    }

    let status: WaylinePermissionStatus;
    try {
      status = await this.plugin.checkPermissions();
    } catch (error) {
      throw normalizeWaylineError(error, this.now());
    }

    if (generation !== this.activeGeneration) {
      throw normalizeWaylineError(
        {
          code: 'SERVICE_START_FAILED',
          message: 'Tracking reattachment was superseded before connecting.',
        },
        this.now()
      );
    }

    if (!status.locationGranted) {
      throw {
        code: 'PERMISSION_DENIED',
        message: 'Location permission was revoked. Allow location access to resume native tracking.',
        timestamp: this.now(),
        nativeCode: 'PERMISSION_MISSING',
      } satisfies GpsError;
    }

    if (!status.locationServicesEnabled) {
      throw {
        code: 'POSITION_UNAVAILABLE',
        message: 'Device location services are turned off. Enable Location in system settings.',
        timestamp: this.now(),
        nativeCode: 'LOCATION_ENGINE_FAILURE',
      } satisfies GpsError;
    }

    return this.openManagedWatchSession(
      {
        mode: 'reattach',
        generation,
        sessionId,
        initialAfterSampleId: Math.max(0, options.initialAfterSampleId ?? 0),
        seenNativeSampleIds: options.seenNativeSampleIds,
        seenNativeSampleKeys: options.seenNativeSampleKeys,
        lastObservedSampleCount: Math.max(0, options.lastObservedSampleCount ?? 0),
      },
      callbacks
    );
  }

  async startManagedWatch(
    options: GpsWatchOptions,
    callbacks: GpsWatchCallbacks
  ): Promise<ManagedGpsWatchHandle> {
    if (!this.isNativePlatform()) {
      const stopWeb = this.getWebFallback().startWatching(options, callbacks);
      let webDisposed = false;
      return {
        async stopAndDrain(): Promise<void> {
          if (!webDisposed) {
            webDisposed = true;
            stopWeb();
          }
        },
        dispose(): void {
          if (!webDisposed) {
            webDisposed = true;
            stopWeb();
          }
        },
      };
    }

    const generation = ++this.activeGeneration;
    if (this.activeSession) {
      this.activeSession.dispose();
      this.setActiveSession(null);
    }

    try {
      await this.ensurePermissions(true);
    } catch (error) {
      throw normalizeWaylineError(error, this.now());
    }

    if (generation !== this.activeGeneration) {
      throw normalizeWaylineError(
        {
          code: 'SERVICE_START_FAILED',
          message: 'Tracking start was superseded before native service launch.',
        },
        this.now()
      );
    }

    const sessionId = options.sessionId?.trim() || generateNativeSessionId();
    const sessionName = options.sessionName?.trim() || undefined;
    const createdAtMs = options.createdAtMs ?? this.now();

    return this.openManagedWatchSession(
      {
        mode: 'start',
        generation,
        sessionId,
        sessionName,
        createdAtMs,
        watchOptions: options,
      },
      callbacks
    );
  }

  private async openManagedWatchSession(
    setup:
      | {
          mode: 'start';
          generation: number;
          sessionId: string;
          sessionName?: string;
          createdAtMs: number;
          watchOptions: GpsWatchOptions;
        }
      | {
          mode: 'reattach';
          generation: number;
          sessionId: string;
          initialAfterSampleId: number;
          seenNativeSampleIds?: Iterable<number>;
          seenNativeSampleKeys?: Iterable<string>;
          lastObservedSampleCount: number;
        },
    callbacks: GpsWatchCallbacks
  ): Promise<ManagedGpsWatchHandle> {
    const { generation, sessionId } = setup;
    const listenerRegistry = createWaylineListenerRegistry();

    let disposed = false;
    let stopping = false;
    let externalStopping = false;
    let stopCompleted = false;
    let startupEstablished = false;
    let liveDeliveryOpen = true;
    let afterSampleId = setup.mode === 'reattach' ? setup.initialAfterSampleId : 0;
    let lastObservedSampleCount = setup.mode === 'reattach' ? setup.lastObservedSampleCount : 0;
    let sawStartingState = false;
    let stalePreDispatchErrorSignature: string | null = null;
    let lastKnownAvailability: boolean | undefined =
      setup.mode === 'start' ? true : undefined;
    let latestExternalError: GpsError | undefined;
    let pendingStartupRecordingError: GpsError | null = null;
    let lastStopOutcome: ExternalNativeStopEvent | null = null;
    const seenSampleIds = new Set<number>(
      setup.mode === 'reattach' ? setup.seenNativeSampleIds : undefined
    );
    const seenSampleKeys = new Set<string>();
    if (setup.mode === 'reattach' && setup.seenNativeSampleKeys) {
      for (const rawKey of setup.seenNativeSampleKeys) {
        const normalized = normalizeNativeSampleKey(rawKey);
        if (normalized !== null) {
          seenSampleKeys.add(normalized);
        }
      }
    }

    let pollTimerId: ReturnType<typeof setTimeout> | null = null;
    let inFlightPoll: Promise<void> | null = null;
    let repollRequested = false;
    let stopPromise: Promise<ExternalNativeStopEvent> | null = null;
    let unsubscribeVisibility = () => {};

    let resolveStartWait: ((snapshot: WaylineTrackingStateSnapshot) => void) | null = null;
    let rejectStartWait: ((error: GpsError) => void) | null = null;
    let resolveStopWait: (() => void) | null = null;

    const isCurrent = (): boolean => !disposed && generation === this.activeGeneration;
    const isDrainingStop = (): boolean => stopping || externalStopping;

    const clearPollTimer = () => {
      if (pollTimerId !== null) {
        globalThis.clearTimeout(pollTimerId);
        pollTimerId = null;
      }
    };

    const emitAvailabilityIfChanged = (snapshot: WaylineTrackingStateSnapshot) => {
      if (!isCurrent() || isDrainingStop() || !liveDeliveryOpen) {
        return;
      }
      if (
        snapshot.activeSessionId === sessionId &&
        (snapshot.phase === 'starting' || snapshot.phase === 'recording') &&
        lastKnownAvailability !== snapshot.isLocationAvailable
      ) {
        lastKnownAvailability = snapshot.isLocationAvailable;
        callbacks.onAvailabilityChanged?.(snapshot.isLocationAvailable);
      }
    };

    const isExternalTerminationState = (snapshot: WaylineTrackingStateSnapshot): boolean =>
      snapshot.phase === 'idle' ||
      snapshot.phase === 'error' ||
      snapshot.phase === 'stopping' ||
      (snapshot.activeSessionId !== null && snapshot.activeSessionId !== sessionId);

    const resolveStopOutcome = async (
      finalSnapshot: WaylineTrackingStateSnapshot | null,
      explicitStop: boolean
    ): Promise<ExternalNativeStopEvent> => {
      const errorSnapshot =
        latestExternalError ??
        (finalSnapshot?.lastError
          ? normalizeWaylineError(finalSnapshot.lastError, this.now())
          : undefined);

      try {
        const sessionsResult = await this.plugin.getSessions();
        const roomSession = sessionsResult.sessions.find((s) => s.sessionId === sessionId);
        const effectiveSnapshot = sessionsResult.state ?? finalSnapshot;
        const effectiveError =
          latestExternalError ??
          (effectiveSnapshot?.lastError
            ? normalizeWaylineError(effectiveSnapshot.lastError, this.now())
            : errorSnapshot);

        if (roomSession) {
          if (roomSession.status === 'completed') {
            return {
              status: 'completed',
              endedAt: roomSession.endedAt,
            };
          }
          if (roomSession.status === 'interrupted') {
            return {
              status: 'interrupted',
              endedAt: roomSession.endedAt,
              error: effectiveError,
            };
          }
          const serviceStillActive =
            roomSession.isActiveInService ||
            (effectiveSnapshot?.activeSessionId === sessionId &&
              (effectiveSnapshot.phase === 'starting' ||
                effectiveSnapshot.phase === 'recording' ||
                effectiveSnapshot.phase === 'stopping'));
          return {
            status: 'recording',
            endedAt: null,
            isActiveInService: serviceStillActive,
            error: effectiveError,
          };
        }

        if (effectiveSnapshot?.phase === 'error' || effectiveError) {
          return {
            status: 'interrupted',
            endedAt: null,
            error: effectiveError,
          };
        }
        if (explicitStop || effectiveSnapshot?.phase === 'idle') {
          return {
            status: 'completed',
            endedAt: null,
          };
        }
      } catch {
        if (finalSnapshot?.phase === 'error' || errorSnapshot) {
          return {
            status: 'interrupted',
            endedAt: null,
            error: errorSnapshot,
          };
        }
        if (explicitStop) {
          return {
            status: 'completed',
            endedAt: null,
          };
        }
      }

      return {
        status: errorSnapshot ? 'interrupted' : explicitStop ? 'completed' : 'unknown',
        endedAt: null,
        ...(errorSnapshot ? { error: errorSnapshot } : {}),
      };
    };

    const deliverSample = (raw: WaylinePersistedSample) => {
      if (!isCurrent() || (!liveDeliveryOpen && !isDrainingStop())) {
        return;
      }
      const normalizedSampleKey = normalizeNativeSampleKey(raw.sampleKey);
      if (
        seenSampleIds.has(raw.id) ||
        (normalizedSampleKey !== null && seenSampleKeys.has(normalizedSampleKey))
      ) {
        return;
      }

      const mapped = mapWaylineSampleToGpsSample(raw);
      const currentNow = this.now();

      if (
        !Number.isFinite(mapped.latitude) ||
        mapped.latitude < -90 ||
        mapped.latitude > 90 ||
        !Number.isFinite(mapped.longitude) ||
        mapped.longitude < -180 ||
        mapped.longitude > 180 ||
        !Number.isFinite(mapped.accuracy) ||
        mapped.accuracy < 0 ||
        !Number.isSafeInteger(mapped.timestamp) ||
        mapped.timestamp <= 0
      ) {
        seenSampleIds.add(raw.id);
        if (normalizedSampleKey !== null) {
          seenSampleKeys.add(normalizedSampleKey);
        }
        const invalidErr: GpsError = {
          code: 'INVALID_SAMPLE',
          message: 'Native tracking returned an invalid location measurement.',
          timestamp: currentNow,
        };
        callbacks.onError(invalidErr);
        this.notifyPassiveError(invalidErr);
        return;
      }

      const nativeMeta = toNativeSampleIdentity(raw);
      const sampleToDeliver =
        mapped.timestamp > currentNow + LIVE_GPS_FUTURE_TOLERANCE_MS
          ? mapped
          : clampFutureToleranceSample(mapped, currentNow);

      seenSampleIds.add(raw.id);
      if (normalizedSampleKey !== null) {
        seenSampleKeys.add(normalizedSampleKey);
      }
      try {
        callbacks.onSample(sampleToDeliver, nativeMeta);
      } catch (error) {
        seenSampleIds.delete(raw.id);
        if (normalizedSampleKey !== null) {
          seenSampleKeys.delete(normalizedSampleKey);
        }
        throw error;
      }
      this.notifyPassiveSample(sampleToDeliver);
    };

    const drainPages = async (allowDuringStop: boolean): Promise<void> => {
      const canContinue = () =>
        isCurrent() && (allowDuringStop ? !stopCompleted : liveDeliveryOpen && !isDrainingStop());

      let cursor = afterSampleId;
      const collectedSamples: WaylinePersistedSample[] = [];
      let hasMore = true;
      while (hasMore && canContinue()) {
        const page = await this.plugin.getSamples({
          sessionId,
          afterSampleId: cursor,
          limit: this.pageLimit,
        });

        if (!canContinue()) {
          return;
        }
        if (page.sessionId !== sessionId) {
          return;
        }

        let maxSeenId = cursor;
        for (const item of page.samples) {
          if (item.id > maxSeenId) {
            maxSeenId = item.id;
          }
        }
        const nextCursor = Math.max(cursor, page.nextAfterSampleId, maxSeenId);
        collectedSamples.push(...page.samples);
        if (nextCursor <= cursor && page.hasMore) {
          break;
        }
        cursor = nextCursor;

        hasMore = Boolean(page.hasMore);
      }

      if (!canContinue()) {
        return;
      }

      if (collectedSamples.length > 0) {
        const chronological = sortSamplesChronologically(collectedSamples);
        for (const sample of chronological) {
          if (!canContinue()) {
            return;
          }
          deliverSample(sample);
        }
      }

      // Advance the persistent pagination cursor only after all drained pages
      // have been delivered and accepted by the downstream consumer.
      afterSampleId = Math.max(afterSampleId, cursor);
    };

    const runSingleFlightPoll = (allowDuringStop: boolean): Promise<void> => {
      if (inFlightPoll) {
        repollRequested = true;
        return inFlightPoll;
      }

      const task = (async () => {
        do {
          repollRequested = false;
          if (!isCurrent()) return;
          if (!allowDuringStop && (isDrainingStop() || !liveDeliveryOpen)) return;

          try {
            await drainPages(allowDuringStop);
          } catch (error) {
            if (!isCurrent()) return;
            const gpsError = normalizeWaylineError(error, this.now());
            if (allowDuringStop) {
              callbacks.onError(gpsError);
              throw gpsError;
            }
            if (gpsError.nativeCode !== 'SESSION_NOT_FOUND') {
              callbacks.onError(gpsError);
            }
            return;
          }

          if (!allowDuringStop && isCurrent() && !isDrainingStop() && liveDeliveryOpen) {
            const polledState = await this.plugin.getTrackingState().catch(() => null);
            if (polledState && isCurrent() && !isDrainingStop()) {
              emitAvailabilityIfChanged(polledState);
              if (startupEstablished && isExternalTerminationState(polledState)) {
                void triggerExternalStop(polledState);
                return;
              }
            }
          }
        } while (
          repollRequested &&
          isCurrent() &&
          (allowDuringStop ? !stopCompleted : liveDeliveryOpen && !isDrainingStop())
        );
      })();

      inFlightPoll = task;
      void task
        .finally(() => {
          if (inFlightPoll === task) {
            inFlightPoll = null;
          }
        })
        .catch(() => {});

      return inFlightPoll;
    };

    const scheduleNextPoll = (delayMs: number) => {
      clearPollTimer();
      if (!isCurrent() || isDrainingStop() || !liveDeliveryOpen) {
        return;
      }
      pollTimerId = globalThis.setTimeout(() => {
        pollTimerId = null;
        if (!isCurrent() || isDrainingStop() || !liveDeliveryOpen) {
          return;
        }
        void runSingleFlightPoll(false)
          .catch(() => {})
          .finally(() => {
            if (isCurrent() && !isDrainingStop() && liveDeliveryOpen) {
              scheduleNextPoll(this.pollIntervalMs);
            }
          });
      }, delayMs);
    };

    const waitForStopCompletion = async (): Promise<void> => {
      const currentState = await this.plugin.getTrackingState().catch(() => null);
      if (currentState && isTerminalStopState(currentState, sessionId)) {
        return;
      }

      await new Promise<void>((resolve, reject) => {
        let settled = false;
        let timeoutId: ReturnType<typeof setTimeout> | null = null;
        let stateCheckTimerId: ReturnType<typeof setInterval> | null = null;

        const finish = (error?: GpsError) => {
          if (settled) return;
          settled = true;
          resolveStopWait = null;
          if (timeoutId !== null) globalThis.clearTimeout(timeoutId);
          if (stateCheckTimerId !== null) globalThis.clearInterval(stateCheckTimerId);
          if (error) reject(error);
          else resolve();
        };

        resolveStopWait = () => finish();

        timeoutId = globalThis.setTimeout(() => {
          finish(
            normalizeWaylineError(
              {
                code: 'SERVICE_STOP_FAILED',
                message: 'Timed out waiting for native tracking service to stop.',
              },
              this.now()
            )
          );
        }, this.stopConfirmTimeoutMs);

        stateCheckTimerId = globalThis.setInterval(() => {
          if (disposed) {
            finish();
            return;
          }
          void this.plugin
            .getTrackingState()
            .then((snapshot) => {
              if (isTerminalStopState(snapshot, sessionId)) {
                finish();
              }
            })
            .catch(() => {});
        }, Math.min(STATE_POLL_STEP_MS, Math.max(25, Math.floor(this.stopConfirmTimeoutMs / 4))));
      });
    };

    const cleanupResources = async () => {
      clearPollTimer();
      unsubscribeVisibility();
      unsubscribeVisibility = () => {};
      await listenerRegistry.removeAll();
    };

    const triggerExternalStop = (
      triggerSnapshot?: WaylineTrackingStateSnapshot,
      triggerError?: GpsError
    ): Promise<ExternalNativeStopEvent> => {
      if (triggerError) {
        latestExternalError = triggerError;
      } else if (triggerSnapshot?.lastError) {
        latestExternalError = normalizeWaylineError(triggerSnapshot.lastError, this.now());
      }

      if (stopPromise) {
        return stopPromise;
      }
      if (stopCompleted || disposed) {
        return Promise.resolve(lastStopOutcome ?? { status: 'unknown', endedAt: null });
      }

      externalStopping = true;
      liveDeliveryOpen = false;
      clearPollTimer();

      const operation = (async (): Promise<ExternalNativeStopEvent> => {
        if (inFlightPoll) {
          await inFlightPoll.catch(() => {});
        }

        const initialSnapshot =
          triggerSnapshot ?? (await this.plugin.getTrackingState().catch(() => null));
        if (initialSnapshot?.lastError && !latestExternalError) {
          latestExternalError = normalizeWaylineError(initialSnapshot.lastError, this.now());
        }

        if (!initialSnapshot || !isTerminalStopState(initialSnapshot, sessionId)) {
          await waitForStopCompletion().catch((error) => {
            if (!latestExternalError) {
              latestExternalError = normalizeWaylineError(error, this.now());
            }
          });
        }

        const terminalSnapshot = await this.plugin
          .getTrackingState()
          .catch(() => initialSnapshot);
        if (terminalSnapshot?.lastError && !latestExternalError) {
          latestExternalError = normalizeWaylineError(terminalSnapshot.lastError, this.now());
        }

        await runSingleFlightPoll(true).catch((error) => {
          const gpsError = normalizeWaylineError(error, this.now());
          if (!latestExternalError && gpsError.nativeCode !== 'SESSION_NOT_FOUND') {
            latestExternalError = gpsError;
          }
        });

        const outcomeEvent = await resolveStopOutcome(terminalSnapshot, false);
        lastStopOutcome = outcomeEvent;
        stopCompleted = true;
        await cleanupResources();
        disposed = true;
        if (this.activeSession?.generation === generation) {
          this.setActiveSession(null);
        }
        callbacks.onExternalStop?.(outcomeEvent);
        return outcomeEvent;
      })();

      stopPromise = operation;
      void operation
        .finally(() => {
          if (stopPromise === operation) {
            stopPromise = null;
          }
        })
        .catch(() => {});

      return stopPromise;
    };

    const toErrorSignature = (snapshot: WaylineTrackingStateSnapshot): string =>
      `${snapshot.phase}|${snapshot.activeSessionId ?? ''}|${snapshot.lastError?.code ?? ''}|${snapshot.lastError?.message ?? ''}`;

    const handleStateSnapshot = (snapshot: WaylineTrackingStateSnapshot) => {
      if (!isCurrent()) return;

      if (snapshot.activeSessionId === sessionId) {
        if (snapshot.phase === 'starting') {
          sawStartingState = true;
          stalePreDispatchErrorSignature = null;
        }
        if (snapshot.phase === 'recording') {
          stalePreDispatchErrorSignature = null;
          if (!snapshot.lastError) {
            pendingStartupRecordingError = null;
          } else if (!startupEstablished) {
            pendingStartupRecordingError = normalizeWaylineError(
              snapshot.lastError,
              this.now()
            );
          }
          resolveStartWait?.(snapshot);
        }
      }

      if (resolveStartWait && snapshot.phase === 'error') {
        const isStalePreDispatchError =
          setup.mode === 'start' &&
          !sawStartingState &&
          snapshot.activeSessionId !== sessionId &&
          stalePreDispatchErrorSignature !== null &&
          toErrorSignature(snapshot) === stalePreDispatchErrorSignature;
        if (!isStalePreDispatchError) {
          const failure = snapshot.lastError
            ? normalizeWaylineError(snapshot.lastError, this.now())
            : normalizeWaylineError(
                {
                  code: 'SERVICE_START_FAILED',
                  message: 'Native tracking service entered error phase during startup.',
                },
                this.now()
              );
          rejectStartWait?.(failure);
        }
      } else if (
        resolveStartWait &&
        sawStartingState &&
        snapshot.phase === 'idle'
      ) {
        rejectStartWait?.(
          normalizeWaylineError(
            snapshot.lastError ?? {
              code: 'SERVICE_START_FAILED',
              message: 'Native tracking service stopped before recording started.',
            },
            this.now()
          )
        );
      }

      if (isDrainingStop() && isTerminalStopState(snapshot, sessionId)) {
        if (snapshot.lastError && !latestExternalError) {
          latestExternalError = normalizeWaylineError(snapshot.lastError, this.now());
        }
        resolveStopWait?.();
      }

      emitAvailabilityIfChanged(snapshot);

      if (
        startupEstablished &&
        !isDrainingStop() &&
        !stopCompleted &&
        isExternalTerminationState(snapshot)
      ) {
        void triggerExternalStop(snapshot);
        return;
      }

      if (
        liveDeliveryOpen &&
        !isDrainingStop() &&
        snapshot.activeSessionId === sessionId &&
        snapshot.sampleCount > lastObservedSampleCount
      ) {
        lastObservedSampleCount = snapshot.sampleCount;
        void runSingleFlightPoll(false).catch(() => {});
      }
    };

    const handleErrorEvent = (event: WaylineTrackingErrorEvent) => {
      if (!isCurrent()) return;
      if (event.activeSessionId !== null && event.activeSessionId !== sessionId) {
        return;
      }

      const gpsError = normalizeWaylineError(event, this.now());
      if (rejectStartWait) {
        const isFatalCode =
          event.code === 'PERMISSION_MISSING' || event.code === 'FOREGROUND_START_NOT_ALLOWED';
        const isStaleNullSessionError =
          setup.mode === 'start' &&
          !sawStartingState &&
          event.activeSessionId === null &&
          !isFatalCode;
        const isNonFatalRecordingWarning =
          event.phase === 'recording' && !isFatalCode;
        if (isNonFatalRecordingWarning && event.activeSessionId === sessionId) {
          pendingStartupRecordingError = gpsError;
        }
        if (
          !isStaleNullSessionError &&
          !isNonFatalRecordingWarning &&
          event.phase !== 'idle'
        ) {
          rejectStartWait(gpsError);
        }
        return;
      }

      if (
        startupEstablished &&
        (event.phase === 'error' ||
          event.phase === 'stopping' ||
          event.code === 'PERMISSION_MISSING')
      ) {
        void triggerExternalStop(undefined, gpsError);
        this.notifyPassiveError(gpsError);
        return;
      }

      if (isDrainingStop()) {
        if (!latestExternalError) {
          latestExternalError = gpsError;
        }
        return;
      }

      if (liveDeliveryOpen && startupEstablished) {
        callbacks.onError(gpsError);
        this.notifyPassiveError(gpsError);
      }
    };

    const disposeImmediate = () => {
      if (disposed) return;
      disposed = true;
      liveDeliveryOpen = false;
      clearPollTimer();
      unsubscribeVisibility();
      unsubscribeVisibility = () => {};
      resolveStartWait = null;
      rejectStartWait = null;
      resolveStopWait = null;
      void listenerRegistry.removeAll().catch(() => {});
      if (this.activeSession?.generation === generation) {
        this.setActiveSession(null);
      }
    };

    const waitForStartRecording = (
      initialState: WaylineTrackingStateSnapshot
    ): Promise<void> => {
      if (
        initialState.activeSessionId === sessionId &&
        initialState.phase === 'recording'
      ) {
        return Promise.resolve();
      }
      if (
        initialState.phase === 'error' &&
        (setup.mode === 'reattach' || initialState.activeSessionId === sessionId)
      ) {
        return Promise.reject(
          normalizeWaylineError(
            initialState.lastError ?? {
              code: 'SERVICE_START_FAILED',
              message: 'Native tracking service entered error state.',
            },
            this.now()
          )
        );
      }
      if (initialState.phase === 'error') {
        stalePreDispatchErrorSignature = toErrorSignature(initialState);
      }
      if (initialState.activeSessionId === sessionId && initialState.phase === 'starting') {
        sawStartingState = true;
      }

      return new Promise<void>((resolve, reject) => {
        let settled = false;
        let timeoutId: ReturnType<typeof setTimeout> | null = null;
        let stateCheckTimerId: ReturnType<typeof setInterval> | null = null;

        const finish = (error?: GpsError) => {
          if (settled) return;
          settled = true;
          resolveStartWait = null;
          rejectStartWait = null;
          if (timeoutId !== null) globalThis.clearTimeout(timeoutId);
          if (stateCheckTimerId !== null) globalThis.clearInterval(stateCheckTimerId);
          if (error) reject(error);
          else resolve();
        };

        resolveStartWait = () => finish();
        rejectStartWait = (error) => finish(error);

        timeoutId = globalThis.setTimeout(() => {
          void this.plugin
            .getTrackingState()
            .then((latest) => {
              if (settled) return;
              if (
                isCurrent() &&
                latest.activeSessionId === sessionId &&
                latest.phase === 'recording'
              ) {
                finish();
                return;
              }
              if (
                !isCurrent() &&
                generation !== this.activeGeneration
              ) {
                finish(
                  normalizeWaylineError(
                    {
                      code: 'SERVICE_START_FAILED',
                      message:
                        setup.mode === 'reattach'
                          ? 'Tracking reattachment was superseded before confirmation.'
                          : 'Tracking start was superseded before confirmation.',
                    },
                    this.now()
                  )
                );
                return;
              }
              finish(
                normalizeWaylineError(
                  {
                    code: 'SERVICE_START_FAILED',
                    message: 'Timed out waiting for native foreground tracking service to start.',
                  },
                  this.now()
                )
              );
            })
            .catch(() => {
              if (settled) return;
              finish(
                normalizeWaylineError(
                  {
                    code: 'SERVICE_START_FAILED',
                    message: 'Timed out waiting for native foreground tracking service to start.',
                  },
                  this.now()
                )
              );
            });
        }, this.startConfirmTimeoutMs);

        stateCheckTimerId = globalThis.setInterval(() => {
          if (!isCurrent()) {
            finish(
              normalizeWaylineError(
                {
                  code: 'SERVICE_START_FAILED',
                  message:
                    generation !== this.activeGeneration
                      ? setup.mode === 'reattach'
                        ? 'Tracking reattachment was superseded before confirmation.'
                        : 'Tracking start was superseded before confirmation.'
                      : 'Tracking start was cancelled.',
                },
                this.now()
              )
            );
            return;
          }
          void this.plugin
            .getTrackingState()
            .then((snapshot) => {
              handleStateSnapshot(snapshot);
            })
            .catch(() => {});
        }, Math.min(STATE_POLL_STEP_MS, Math.max(25, Math.floor(this.startConfirmTimeoutMs / 4))));
      });
    };

    const performStopAndDrain = (): Promise<ExternalNativeStopEvent> => {
      if (stopPromise) {
        return stopPromise;
      }
      if (stopCompleted || disposed) {
        return Promise.resolve(lastStopOutcome ?? { status: 'unknown', endedAt: null });
      }

      stopping = true;
      liveDeliveryOpen = false;
      clearPollTimer();

      const operation = (async (): Promise<ExternalNativeStopEvent> => {
        // 1. Ensure any active live poll finishes before issuing native stop / final drain.
        if (inFlightPoll) {
          await inFlightPoll.catch(() => {});
        }

        // 2. Request native service stop and wait until Room writes flush and phase becomes terminal.
        let stopOutcome;
        try {
          stopOutcome = await this.plugin.stopTracking();
        } catch (error) {
          const gpsError = normalizeWaylineError(error, this.now());
          callbacks.onError(gpsError);
          throw gpsError;
        }

        if (stopOutcome.state.lastError && !latestExternalError) {
          latestExternalError = normalizeWaylineError(stopOutcome.state.lastError, this.now());
        }

        if (
          stopOutcome.outcome === 'dispatched' &&
          !isTerminalStopState(stopOutcome.state, sessionId)
        ) {
          try {
            await waitForStopCompletion();
          } catch (error) {
            const gpsError = normalizeWaylineError(error, this.now());
            callbacks.onError(gpsError);
            throw gpsError;
          }
        }

        const terminalSnapshot = await this.plugin
          .getTrackingState()
          .catch(() => stopOutcome.state);
        if (terminalSnapshot.lastError && !latestExternalError) {
          latestExternalError = normalizeWaylineError(terminalSnapshot.lastError, this.now());
        }

        // 3. Drain all remaining Room samples in deterministic cursor order before closing callbacks.
        await runSingleFlightPoll(true);

        const resolvedOutcome = await resolveStopOutcome(
          terminalSnapshot,
          stopOutcome.outcome === 'dispatched'
        );
        lastStopOutcome = resolvedOutcome;

        stopCompleted = true;
        await cleanupResources();
        disposed = true;
        if (this.activeSession?.generation === generation) {
          this.setActiveSession(null);
        }
        return resolvedOutcome;
      })();

      stopPromise = operation;
      void operation
        .finally(() => {
          if (stopPromise === operation) {
            stopPromise = null;
          }
        })
        .catch(() => {});

      return stopPromise;
    };

    const stopNativeIfStillOwnedByThisStart = async (): Promise<void> => {
      // Never stop the native service if a newer start/reattach generation superseded us.
      if (generation !== this.activeGeneration) {
        return;
      }
      const latestState = await this.plugin.getTrackingState().catch(() => null);
      if (
        latestState &&
        latestState.activeSessionId !== null &&
        latestState.activeSessionId !== sessionId
      ) {
        return;
      }
      await this.plugin.stopTracking().catch(() => {});
    };

    try {
      await listenerRegistry.register('trackingStateChanged', () =>
        this.plugin.addListener('trackingStateChanged', handleStateSnapshot)
      );
      await listenerRegistry.register('trackingError', () =>
        this.plugin.addListener('trackingError', handleErrorEvent)
      );

      if (!isCurrent()) {
        await cleanupResources();
        throw normalizeWaylineError(
          {
            code: 'SERVICE_START_FAILED',
            message:
              setup.mode === 'reattach'
                ? 'Tracking reattachment was superseded before verifying native state.'
                : 'Tracking start was superseded before native service launch.',
          },
          this.now()
        );
      }

      if (setup.mode === 'reattach') {
        const currentState = await this.plugin.getTrackingState();
        if (!isCurrent()) {
          await cleanupResources();
          throw normalizeWaylineError(
            {
              code: 'SERVICE_START_FAILED',
              message: 'Tracking reattachment was superseded during state verification.',
            },
            this.now()
          );
        }

        if (currentState.phase === 'error') {
          await cleanupResources();
          throw normalizeWaylineError(
            currentState.lastError ?? {
              code: 'SERVICE_START_FAILED',
              message: 'Native tracking service is in an error state.',
            },
            this.now()
          );
        }

        if (
          currentState.activeSessionId !== sessionId ||
          (currentState.phase !== 'recording' && currentState.phase !== 'starting')
        ) {
          await cleanupResources();
          throw normalizeWaylineError(
            {
              code: 'SERVICE_START_FAILED',
              message: `Native tracking session '${sessionId}' is no longer active (phase: ${currentState.phase}).`,
            },
            this.now()
          );
        }

        lastKnownAvailability = currentState.isLocationAvailable;
        lastObservedSampleCount = Math.max(
          lastObservedSampleCount,
          currentState.sampleCount ?? 0
        );

        if (currentState.phase === 'starting') {
          try {
            await waitForStartRecording(currentState);
          } catch (error) {
            await cleanupResources();
            throw error;
          }
        }
      } else {
        const startResult = await this.plugin.startTracking({
          sessionId,
          sessionName: setup.sessionName,
          source: 'gps',
          createdAtMs: setup.createdAtMs,
          locationConfig: buildLocationConfig(setup.watchOptions),
        });

        if (!isCurrent()) {
          await cleanupResources();
          if (
            generation === this.activeGeneration &&
            (startResult.outcome === 'dispatched' ||
              (startResult.outcome === 'already_active' &&
                startResult.activeSessionId === sessionId))
          ) {
            await stopNativeIfStillOwnedByThisStart();
          }
          throw normalizeWaylineError(
            {
              code: 'SERVICE_START_FAILED',
              message: 'Tracking start was superseded during native service startup.',
            },
            this.now()
          );
        }

        if (startResult.outcome === 'already_active') {
          if (startResult.activeSessionId !== sessionId) {
            await cleanupResources();
            throw normalizeWaylineError(
              {
                code: 'SESSION_CONFLICT',
                message: `Tracking session '${startResult.activeSessionId}' is already active.`,
              },
              this.now()
            );
          }
        } else if (startResult.outcome === 'not_active') {
          await cleanupResources();
          throw normalizeWaylineError(
            {
              code: 'SERVICE_START_FAILED',
              message: 'Native tracking service is not active.',
            },
            this.now()
          );
        } else if (startResult.outcome === 'dispatched') {
          if (
            startResult.started &&
            startResult.state.activeSessionId === sessionId &&
            startResult.state.phase === 'recording'
          ) {
            emitAvailabilityIfChanged(startResult.state);
            if (startResult.state.lastError) {
              pendingStartupRecordingError = normalizeWaylineError(
                startResult.state.lastError,
                this.now()
              );
            }
          } else {
            try {
              await waitForStartRecording(startResult.state);
            } catch (error) {
              await cleanupResources();
              await stopNativeIfStillOwnedByThisStart();
              throw error;
            }
          }
        }
      }
    } catch (error) {
      disposeImmediate();
      throw normalizeWaylineError(error, this.now());
    }

    if (!isCurrent()) {
      disposeImmediate();
      if (setup.mode === 'start') {
        await stopNativeIfStillOwnedByThisStart();
      }
      throw normalizeWaylineError(
        {
          code: 'SERVICE_START_FAILED',
          message:
            setup.mode === 'reattach'
              ? 'Tracking reattachment was cancelled before polling started.'
              : 'Tracking start was cancelled before polling started.',
        },
        this.now()
      );
    }

    startupEstablished = true;
    this.setActiveSession({
      generation,
      sessionId,
      stop: performStopAndDrain,
      dispose: disposeImmediate,
    });
    if (pendingStartupRecordingError) {
      const startupWarning = pendingStartupRecordingError;
      pendingStartupRecordingError = null;
      callbacks.onError(startupWarning);
      this.notifyPassiveError(startupWarning);
    }

    unsubscribeVisibility = this.subscribeVisibility(() => {
      if (isCurrent() && !isDrainingStop() && liveDeliveryOpen) {
        void runSingleFlightPoll(false).catch(() => {});
      }
    });

    // Perform an immediate catch-up poll then continue with single-flight scheduled polls.
    void runSingleFlightPoll(false)
      .catch(() => {})
      .finally(() => {
        if (isCurrent() && !isDrainingStop() && liveDeliveryOpen) {
          scheduleNextPoll(this.pollIntervalMs);
        }
      });

    return {
      stopAndDrain: performStopAndDrain,
      dispose: disposeImmediate,
    };
  }
}

export const waylineNativeGpsProvider = new WaylineNativeGpsProvider();
