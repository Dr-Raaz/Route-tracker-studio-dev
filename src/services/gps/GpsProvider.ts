import { Capacitor, registerPlugin } from '@capacitor/core';
import { Geolocation } from '@capacitor/geolocation';
import type { BackgroundGeolocationPlugin } from '@capacitor-community/background-geolocation';
import { LocalNotifications } from '@capacitor/local-notifications';
import type {
  GpsError,
  GpsErrorCode,
  GpsPermissionStatus,
  GpsProvider,
  GpsSample,
  GpsWatchCallbacks,
  GpsWatchOptions,
} from '../../types/gps';
import { clampFutureToleranceSample, LIVE_GPS_FUTURE_TOLERANCE_MS } from '../../utils/liveGpsValidation';
import { waylineNativeGpsProvider, WaylineNativeGpsProvider } from './WaylineNativeGpsProvider';

const BackgroundGeolocation = registerPlugin<BackgroundGeolocationPlugin>('BackgroundGeolocation');

/**
 * Converts Capacitor Android's separate fine/coarse permission states into
 * an explicit app-level precision status. A coarse grant is usable, but it
 * must never be represented as precise access.
 */
export function resolveNativeGpsPermissionStatus(permissions: {
  location?: string;
  coarseLocation?: string;
}): GpsPermissionStatus {
  if (permissions.location === 'granted') return 'granted';
  if (permissions.coarseLocation === 'granted') return 'approximate';
  if (permissions.location === 'denied' && permissions.coarseLocation === 'denied') return 'denied';
  if (permissions.location === 'denied' && !permissions.coarseLocation) return 'denied';
  return 'prompt';
}

export function createNativeSampleDeliverer(
  targetIntervalMs: number,
  callbacks: GpsWatchCallbacks,
  nowProvider: () => number = () => Date.now()
): (sample: GpsSample) => void {
  let lastDeliveredAt = 0;
  const seenAheadTimestamps = new Set<number>();
  return (sample: GpsSample) => {
    const now = nowProvider();
    if (
      !Number.isFinite(sample.latitude) ||
      !Number.isFinite(sample.longitude) ||
      !Number.isFinite(sample.accuracy) ||
      sample.accuracy < 0 ||
      !Number.isFinite(sample.timestamp) ||
      sample.timestamp <= 0
    ) {
      callbacks.onError({
        code: 'INVALID_SAMPLE',
        message: 'Android returned an invalid location measurement.',
        timestamp: now,
      });
      return;
    }
    if (sample.timestamp <= lastDeliveredAt || seenAheadTimestamps.has(sample.timestamp)) return;
    if (sample.timestamp > now + LIVE_GPS_FUTURE_TOLERANCE_MS) {
      // Forward future-dated fixes for downstream validation/signal-loss reporting
      // without latching lastDeliveredAt, so subsequent real-time fixes are not blocked.
      callbacks.onSample(sample);
      return;
    }
    // Clamp samples within the permitted +30s future tolerance down to wall-clock `now`
    // so downstream monotonic checks (TrackingEngine, route filtering) do not drop later real-time fixes.
    const normalizedSample = clampFutureToleranceSample(sample, now);
    if (lastDeliveredAt && normalizedSample.timestamp - lastDeliveredAt < Math.max(1000, targetIntervalMs)) return;
    lastDeliveredAt = normalizedSample.timestamp;
    if (sample.timestamp > now) {
      seenAheadTimestamps.add(sample.timestamp);
    }
    for (const ts of seenAheadTimestamps) {
      if (ts <= lastDeliveredAt) seenAheadTimestamps.delete(ts);
    }
    callbacks.onSample(normalizedSample);
  };
}



function mapGeolocationPosition(pos: GeolocationPosition): GpsSample {
  const validTimestamp =
    Number.isFinite(pos.timestamp) && pos.timestamp > 0 ? pos.timestamp : null;
  return {
    latitude: pos.coords.latitude,
    longitude: pos.coords.longitude,
    timestamp: validTimestamp ?? Date.now(),
    ...(validTimestamp !== null ? { capturedAt: validTimestamp } : {}),
    accuracy:
      Number.isFinite(pos.coords.accuracy) && pos.coords.accuracy >= 0
        ? pos.coords.accuracy
        : -1,
    altitude:
      pos.coords.altitude !== null && Number.isFinite(pos.coords.altitude)
        ? pos.coords.altitude
        : null,
    verticalAccuracy:
      pos.coords.altitudeAccuracy !== null &&
      Number.isFinite(pos.coords.altitudeAccuracy) &&
      pos.coords.altitudeAccuracy >= 0
        ? pos.coords.altitudeAccuracy
        : null,
    speed:
      pos.coords.speed !== null && Number.isFinite(pos.coords.speed) && pos.coords.speed >= 0
        ? pos.coords.speed
        : null,
    heading:
      pos.coords.heading !== null &&
      Number.isFinite(pos.coords.heading) &&
      pos.coords.heading >= 0 &&
      pos.coords.heading <= 360
        ? pos.coords.heading
        : null,
    provider: 'browser-geolocation',
    source: 'gps',
  };
}

function mapGeolocationError(err: GeolocationPositionError): GpsError {
  let code: GpsErrorCode = 'UNKNOWN';
  let message = 'Unable to retrieve GPS position.';

  switch (err.code) {
    case err.PERMISSION_DENIED:
      code = 'PERMISSION_DENIED';
      message =
        'Location permission was denied. Enable location access in your browser settings to record GPS journeys.';
      break;
    case err.POSITION_UNAVAILABLE:
      code = 'POSITION_UNAVAILABLE';
      message =
        'GPS signal is temporarily unavailable. Move outdoors or check device location services.';
      break;
    case err.TIMEOUT:
      code = 'TIMEOUT';
      message = 'GPS signal unavailable. Retrying…';
      break;
  }

  return {
    code,
    message,
    timestamp: Date.now(),
  };
}

/**
 * Standard Web Geolocation API provider.
 * Note: Browser background tracking when screen is locked or tab is suspended
 * is constrained by OS/browser power policies.
 */
export class BrowserGeolocationProvider implements GpsProvider {
  readonly kind = 'browser-geolocation' as const;
  readonly supportsReliableBackgroundTracking = false;

  async checkPermission(): Promise<GpsPermissionStatus> {
    if (typeof navigator === 'undefined' || !('geolocation' in navigator)) {
      return 'unsupported';
    }
    if ('permissions' in navigator && typeof navigator.permissions.query === 'function') {
      try {
        const status = await navigator.permissions.query({ name: 'geolocation' });
        if (status.state === 'granted' || status.state === 'denied' || status.state === 'prompt') {
          return status.state;
        }
      } catch {
        return 'unknown';
      }
    }
    return 'unknown';
  }

  requestInitialPosition(): Promise<GpsSample> {
    return new Promise((resolve, reject) => {
      if (typeof navigator === 'undefined' || !('geolocation' in navigator)) {
        reject({
          code: 'UNSUPPORTED',
          message: 'Geolocation API is not supported by this browser.',
          timestamp: Date.now(),
        } satisfies GpsError);
        return;
      }

      navigator.geolocation.getCurrentPosition(
        (pos) => resolve(mapGeolocationPosition(pos)),
        (err) => reject(mapGeolocationError(err)),
        {
          enableHighAccuracy: true,
          maximumAge: 0,
          timeout: 15000,
        }
      );
    });
  }

  startWatching(options: GpsWatchOptions, callbacks: GpsWatchCallbacks): () => void {
    if (typeof navigator === 'undefined' || !('geolocation' in navigator)) {
      callbacks.onError({
        code: 'UNSUPPORTED',
        message: 'Geolocation API is not supported by this browser.',
        timestamp: Date.now(),
      });
      return () => {};
    }

    const watchId = navigator.geolocation.watchPosition(
      (pos) => callbacks.onSample(mapGeolocationPosition(pos)),
      (err) => callbacks.onError(mapGeolocationError(err)),
      {
        enableHighAccuracy: options.highAccuracy,
        maximumAge: 0,
        timeout: Math.max(12000, options.targetIntervalMs * 2),
      }
    );

    return () => {
      navigator.geolocation.clearWatch(watchId);
    };
  }
}


export const browserGeolocationProvider = new BrowserGeolocationProvider();

function resolveFiniteNonNegative(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function resolveValidHeading(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 360
    ? value
    : null;
}

function mapNativePosition(position: {
  latitude: number;
  longitude: number;
  accuracy: number | null | undefined;
  altitude: number | null;
  altitudeAccuracy?: number | null;
  verticalAccuracy?: number | null;
  speed: number | null;
  speedAccuracy?: number | null;
  bearing?: number | null;
  bearingAccuracy?: number | null;
  heading?: number | null;
  time?: number | null;
  elapsedRealtimeNanos?: number | null;
  provider?: string | null;
  source?: string | null;
  isMock?: boolean | null;
  isFromMockProvider?: boolean | null;
}): GpsSample {
  const validTime =
    typeof position.time === 'number' && Number.isFinite(position.time) && position.time > 0
      ? position.time
      : null;
  const verticalAccuracy =
    resolveFiniteNonNegative(position.verticalAccuracy) ??
    resolveFiniteNonNegative(position.altitudeAccuracy);
  const speedAccuracy = resolveFiniteNonNegative(position.speedAccuracy);
  const bearingAccuracy = resolveFiniteNonNegative(position.bearingAccuracy);
  const elapsedRealtimeNanos = resolveFiniteNonNegative(position.elapsedRealtimeNanos);
  const isMock =
    typeof position.isMock === 'boolean'
      ? position.isMock
      : typeof position.isFromMockProvider === 'boolean'
        ? position.isFromMockProvider
        : undefined;

  return {
    latitude: position.latitude,
    longitude: position.longitude,
    timestamp: validTime ?? Date.now(),
    ...(validTime !== null ? { capturedAt: validTime } : {}),
    accuracy:
      typeof position.accuracy === 'number' && Number.isFinite(position.accuracy) && position.accuracy >= 0
        ? position.accuracy
        : -1,
    altitude:
      typeof position.altitude === 'number' && Number.isFinite(position.altitude)
        ? position.altitude
        : null,
    verticalAccuracy,
    speed: resolveFiniteNonNegative(position.speed),
    ...(speedAccuracy !== null ? { speedAccuracy } : {}),
    heading: resolveValidHeading(position.bearing) ?? resolveValidHeading(position.heading),
    ...(bearingAccuracy !== null ? { bearingAccuracy } : {}),
    ...(elapsedRealtimeNanos !== null ? { elapsedRealtimeNanos } : {}),
    provider:
      typeof position.provider === 'string' && position.provider.trim().length > 0
        ? position.provider.trim()
        : 'capacitor-native',
    source:
      typeof position.source === 'string' && position.source.trim().length > 0
        ? position.source.trim()
        : 'gps',
    ...(isMock !== undefined ? { isMock } : {}),
  };
}

function nativeError(error: unknown): GpsError {
  const record = error && typeof error === 'object' ? error as Record<string, unknown> : {};
  const message = typeof record.message === 'string' ? record.message : 'Native location service is unavailable.';
  const normalized = `${String(record.code ?? '')} ${message}`.toLowerCase();
  const code: GpsErrorCode = /permission|not_authorized|denied/.test(normalized)
    ? 'PERMISSION_DENIED'
    : /timeout/.test(normalized)
      ? 'TIMEOUT'
      : /disabled|unavailable|location services/.test(normalized)
        ? 'POSITION_UNAVAILABLE'
        : 'UNKNOWN';
  return { code, message: code === 'TIMEOUT' ? 'GPS signal unavailable. Retrying…' : message, timestamp: Date.now() };
}

/**
 * Android uses the Capacitor native Geolocation plugin (Google Play services
 * fused location provider) in the foreground and the community fused-location
 * foreground service when background continuity is explicitly requested.
 */
export class CapacitorNativeGpsProvider implements GpsProvider {
  readonly kind = 'capacitor-native' as const;
  readonly supportsReliableBackgroundTracking = Capacitor.getPlatform() === 'android';

  private async readPermission(): Promise<GpsPermissionStatus> {
    const permissions = await Geolocation.checkPermissions();
    return resolveNativeGpsPermissionStatus(permissions);
  }

  private async ensurePermission(): Promise<GpsPermissionStatus> {
    let permission = await this.readPermission();
    if (permission === 'prompt') {
      await Geolocation.requestPermissions({ permissions: ['location'] });
      permission = await this.readPermission();
    }
    return permission;
  }

  private async requestBackgroundNotificationPermission(): Promise<void> {
    try {
      const permission = await LocalNotifications.checkPermissions();
      if (permission.display !== 'granted') await LocalNotifications.requestPermissions();
    } catch {
      // Android can still run a location foreground service when notification
      // drawer permission is denied; the system exposes it in its task manager.
    }
  }

  async checkPermission(): Promise<GpsPermissionStatus> {
    if (!Capacitor.isNativePlatform()) return browserGeolocationProvider.checkPermission();
    try {
      return await this.readPermission();
    } catch {
      return 'unknown';
    }
  }

  async requestInitialPosition(): Promise<GpsSample> {
    if (!Capacitor.isNativePlatform()) return browserGeolocationProvider.requestInitialPosition();
    let permission: GpsPermissionStatus;
    try {
      permission = await this.ensurePermission();
    } catch (error) {
      throw nativeError(error);
    }
    if (permission !== 'granted' && permission !== 'approximate') {
      throw { code: 'PERMISSION_DENIED', message: 'Allow location access to use GPS tracking.', timestamp: Date.now() } satisfies GpsError;
    }
    try {
      const position = await Geolocation.getCurrentPosition({
        enableHighAccuracy: true,
        timeout: 20000,
        maximumAge: 0,
        enableLocationFallback: true,
      });
      const mapped = mapNativePosition({
        latitude: position.coords.latitude,
        longitude: position.coords.longitude,
        accuracy: position.coords.accuracy,
        altitude: position.coords.altitude,
        altitudeAccuracy: position.coords.altitudeAccuracy,
        speed: position.coords.speed,
        heading: position.coords.heading,
        time: position.timestamp,
      });
      return clampFutureToleranceSample(mapped, Date.now());
    } catch (error) {
      throw nativeError(error);
    }
  }

  startWatching(options: GpsWatchOptions, callbacks: GpsWatchCallbacks): () => void {
    if (!Capacitor.isNativePlatform()) {
      return browserGeolocationProvider.startWatching(options, callbacks);
    }

    let active = true;
    let watcherId: string | null = null;
    const rawDeliver = createNativeSampleDeliverer(options.targetIntervalMs, callbacks);
    const deliver = (sample: GpsSample) => {
      if (!active) return;
      rawDeliver(sample);
    };

    void (async () => {
      try {
        const permission = await this.ensurePermission();
        if (permission !== 'granted' && permission !== 'approximate') {
          throw { code: 'PERMISSION_DENIED', message: 'Allow location access to continue GPS tracking.', timestamp: Date.now() };
        }
        if (!active) return;

        if (Capacitor.getPlatform() === 'android' && options.background) {
          await this.requestBackgroundNotificationPermission();
          if (!active) return;
          watcherId = await BackgroundGeolocation.addWatcher({
            requestPermissions: false,
            stale: false,
            distanceFilter: options.distanceFilterMeters ?? 3,
            backgroundTitle: options.backgroundTitle ?? 'Wayline GPS is tracking',
            backgroundMessage: options.backgroundMessage ?? 'Your journey is being recorded. Open Wayline GPS to stop tracking.',
          }, (position, error) => {
            if (!active) return;
            if (error) {
              callbacks.onError(nativeError(error));
              return;
            }
            if (position) deliver(mapNativePosition(position));
          });
          if (!active && watcherId) {
            await BackgroundGeolocation.removeWatcher({ id: watcherId });
            watcherId = null;
          }
          return;
        }

        let nativeWatchId: string | null = null;
        nativeWatchId = await Geolocation.watchPosition({
          enableHighAccuracy: options.highAccuracy,
          timeout: Math.max(15000, options.targetIntervalMs * 3),
          maximumAge: 0,
          interval: Math.max(2000, options.targetIntervalMs),
          minimumUpdateInterval: Math.max(1000, options.targetIntervalMs),
          enableLocationFallback: true,
        }, (position, error) => {
          if (!active) return;
          if (error) {
            callbacks.onError(nativeError(error));
            return;
          }
          if (position) deliver(mapNativePosition({
            latitude: position.coords.latitude,
            longitude: position.coords.longitude,
            accuracy: position.coords.accuracy,
            altitude: position.coords.altitude,
            altitudeAccuracy: position.coords.altitudeAccuracy,
            speed: position.coords.speed,
            heading: position.coords.heading,
            time: position.timestamp,
          }));
        });
        if (!active && nativeWatchId) await Geolocation.clearWatch({ id: nativeWatchId });
        // The generic cleanup below owns both native watcher variants.
        watcherId = nativeWatchId;
      } catch (error) {
        if (active) callbacks.onError(nativeError(error));
      }
    })();

    return () => {
      active = false;
      const id = watcherId;
      watcherId = null;
      if (!id) return;
      if (Capacitor.getPlatform() === 'android' && options.background) {
        void BackgroundGeolocation.removeWatcher({ id }).catch(() => {});
      } else {
        void Geolocation.clearWatch({ id }).catch(() => {});
      }
    };
  }
}

export const capacitorNativeGpsProvider = new CapacitorNativeGpsProvider();

/**
 * Multiplexes route recording and live sharing onto one physical location
 * watcher. This avoids creating duplicate high-accuracy GPS requests when
 * both features are active at the same time.
 */
export class SharedGpsProvider implements GpsProvider {
  readonly kind: GpsProvider['kind'];
  readonly supportsReliableBackgroundTracking: boolean;
  private readonly listeners = new Map<number, { options: GpsWatchOptions; callbacks: GpsWatchCallbacks }>();
  private nextListenerId = 1;
  private stopSource: (() => void) | null = null;
  private activeConfig = '';

  constructor(private readonly source: GpsProvider) {
    this.kind = source.kind;
    this.supportsReliableBackgroundTracking = source.supportsReliableBackgroundTracking;
  }

  checkPermission(): Promise<GpsPermissionStatus> {
    return this.source.checkPermission();
  }

  requestInitialPosition(): Promise<GpsSample> {
    return this.source.requestInitialPosition();
  }

  startWatching(options: GpsWatchOptions, callbacks: GpsWatchCallbacks): () => void {
    const id = this.nextListenerId++;
    this.listeners.set(id, { options, callbacks });
    this.reconcile();

    return () => {
      this.listeners.delete(id);
      this.reconcile();
    };
  }

  private reconcile(): void {
    if (this.listeners.size === 0) {
      this.stopSource?.();
      this.stopSource = null;
      this.activeConfig = '';
      return;
    }

    const entries = [...this.listeners.values()];
    const aggregate: GpsWatchOptions = {
      targetIntervalMs: Math.min(...entries.map((entry) => entry.options.targetIntervalMs)),
      highAccuracy: entries.some((entry) => entry.options.highAccuracy),
      background: entries.some((entry) => entry.options.background),
      backgroundTitle: entries.find((entry) => entry.options.background)?.options.backgroundTitle,
      backgroundMessage: entries.find((entry) => entry.options.background)?.options.backgroundMessage,
      distanceFilterMeters: Math.min(...entries.map((entry) => entry.options.distanceFilterMeters ?? 0)),
    };
    const config = JSON.stringify(aggregate);
    if (config === this.activeConfig) return;

    this.stopSource?.();
    this.stopSource = null;
    this.activeConfig = config;
    this.stopSource = this.source.startWatching(aggregate, {
      onSample: (sample) => {
        for (const listener of [...this.listeners.values()]) listener.callbacks.onSample(sample);
      },
      onError: (error) => {
        for (const listener of [...this.listeners.values()]) listener.callbacks.onError(error);
      },
    });
  }
}

export interface PlatformGpsSelectionEnv {
  isNativePlatform?: () => boolean;
  getPlatform?: () => string;
}

export interface AndroidSharedLocationProviderDeps {
  checkPermission?: () => Promise<GpsPermissionStatus>;
  requestPermission?: (includeNotifications: boolean) => Promise<GpsPermissionStatus>;
  requestInitialPosition?: () => Promise<GpsSample>;
  supportsReliableBackgroundTracking?: boolean;
  watchBackgroundPosition?: (
    options: GpsWatchOptions,
    onSample: (sample: GpsSample) => void,
    onError: (error: GpsError) => void
  ) => Promise<() => Promise<void> | void>;
  watchForegroundPosition?: (
    options: GpsWatchOptions,
    onSample: (sample: GpsSample) => void,
    onError: (error: GpsError) => void
  ) => Promise<() => Promise<void> | void>;
}

async function defaultAndroidBackgroundWatch(
  options: GpsWatchOptions,
  onSample: (sample: GpsSample) => void,
  onError: (error: GpsError) => void
): Promise<() => Promise<void>> {
  const watcherId = await BackgroundGeolocation.addWatcher(
    {
      requestPermissions: false,
      stale: false,
      distanceFilter: options.distanceFilterMeters ?? 0,
      backgroundTitle: options.backgroundTitle ?? 'Wayline GPS is sharing your location',
      backgroundMessage:
        options.backgroundMessage ??
        'Your live location is being shared with your selected friend. Open Wayline GPS to stop sharing.',
    },
    (position, error) => {
      if (error) {
        onError(nativeError(error));
        return;
      }
      if (position) {
        onSample(mapNativePosition(position));
      }
    }
  );
  return async () => {
    if (watcherId) {
      await BackgroundGeolocation.removeWatcher({ id: watcherId }).catch(() => {});
    }
  };
}

async function defaultAndroidForegroundWatch(
  options: GpsWatchOptions,
  onSample: (sample: GpsSample) => void,
  onError: (error: GpsError) => void
): Promise<() => Promise<void>> {
  const nativeWatchId = await Geolocation.watchPosition(
    {
      enableHighAccuracy: options.highAccuracy,
      timeout: Math.max(15000, options.targetIntervalMs * 3),
      maximumAge: 0,
      interval: Math.max(2000, options.targetIntervalMs),
      minimumUpdateInterval: Math.max(1000, options.targetIntervalMs),
      enableLocationFallback: true,
    },
    (position, error) => {
      if (error) {
        onError(nativeError(error));
        return;
      }
      if (position) {
        onSample(
          mapNativePosition({
            latitude: position.coords.latitude,
            longitude: position.coords.longitude,
            accuracy: position.coords.accuracy,
            altitude: position.coords.altitude,
            altitudeAccuracy: position.coords.altitudeAccuracy,
            speed: position.coords.speed,
            heading: position.coords.heading,
            time: position.timestamp,
          })
        );
      }
    }
  );
  return async () => {
    if (nativeWatchId) {
      await Geolocation.clearWatch({ id: nativeWatchId }).catch(() => {});
    }
  };
}

function isBackgroundServiceStartupError(error: GpsError): boolean {
  return (
    error.code === 'PERMISSION_DENIED' ||
    /service not running|not_authorized|not authorized|foreground/i.test(error.message)
  );
}

export class AndroidSharedLocationProvider implements GpsProvider {
  readonly kind = 'capacitor-native' as const;

  constructor(
    private readonly nativeProvider: WaylineNativeGpsProvider = waylineNativeGpsProvider,
    private readonly deps: AndroidSharedLocationProviderDeps = {}
  ) {}

  get supportsReliableBackgroundTracking(): boolean {
    if (this.deps.supportsReliableBackgroundTracking !== undefined) {
      return this.deps.supportsReliableBackgroundTracking;
    }
    return this.nativeProvider.supportsReliableBackgroundTracking;
  }

  checkPermission(): Promise<GpsPermissionStatus> {
    if (this.deps.checkPermission) {
      return this.deps.checkPermission();
    }
    return this.nativeProvider.checkPermission();
  }

  private async ensurePermission(includeNotifications: boolean): Promise<GpsPermissionStatus> {
    if (this.deps.requestPermission) {
      return this.deps.requestPermission(includeNotifications);
    }
    if (this.deps.checkPermission) {
      return this.deps.checkPermission();
    }
    return this.nativeProvider.ensureLocationPermissions(includeNotifications);
  }

  requestInitialPosition(): Promise<GpsSample> {
    if (this.deps.requestInitialPosition) {
      return this.deps.requestInitialPosition();
    }
    return this.nativeProvider.requestInitialPosition();
  }

  startWatching(options: GpsWatchOptions, callbacks: GpsWatchCallbacks): () => void {
    let active = true;
    let watcherGeneration = 0;
    let stopFallbackWatch: (() => Promise<void> | void) | null = null;
    let startingFallback = false;
    const deliver = createNativeSampleDeliverer(Math.min(options.targetIntervalMs, 3500), callbacks);

    const clearFallbackWatcher = () => {
      watcherGeneration += 1;
      startingFallback = false;
      const stopWatch = stopFallbackWatch;
      stopFallbackWatch = null;
      if (stopWatch) {
        void Promise.resolve(stopWatch()).catch(() => {});
      }
    };

    const startForegroundFallback = async (myGeneration: number) => {
      const startForegroundWatch =
        this.deps.watchForegroundPosition ?? defaultAndroidForegroundWatch;
      const stopWatch = await startForegroundWatch(
        options,
        (sample) => {
          if (
            !active ||
            myGeneration !== watcherGeneration ||
            this.nativeProvider.hasActiveManagedSession()
          ) {
            return;
          }
          deliver(sample);
        },
        (error) => {
          if (
            !active ||
            myGeneration !== watcherGeneration ||
            this.nativeProvider.hasActiveManagedSession()
          ) {
            return;
          }
          callbacks.onError(error);
        }
      );

      if (
        !active ||
        myGeneration !== watcherGeneration ||
        this.nativeProvider.hasActiveManagedSession()
      ) {
        await Promise.resolve(stopWatch()).catch(() => {});
        return;
      }
      stopFallbackWatch = stopWatch;
    };

    const syncFallbackWatcher = (managedSessionActive: boolean) => {
      if (!active) return;
      if (managedSessionActive) {
        clearFallbackWatcher();
        return;
      }
      if (stopFallbackWatch || startingFallback) {
        return;
      }

      const myGeneration = ++watcherGeneration;
      startingFallback = true;
      void (async () => {
        try {
          const wantsBackground =
            Boolean(options.background) && this.supportsReliableBackgroundTracking;
          const permission = await this.ensurePermission(wantsBackground);
          if (
            !active ||
            myGeneration !== watcherGeneration ||
            this.nativeProvider.hasActiveManagedSession()
          ) {
            return;
          }
          if (permission !== 'granted' && permission !== 'approximate') {
            callbacks.onError({
              code: 'PERMISSION_DENIED',
              message: 'Allow location access to continue sharing your location.',
              timestamp: Date.now(),
            });
            return;
          }

          if (wantsBackground && permission === 'granted') {
            const startBackgroundWatch =
              this.deps.watchBackgroundPosition ?? defaultAndroidBackgroundWatch;
            let deliveredFromBackground = false;
            let fellBackToForeground = false;

            const triggerForegroundFallback = () => {
              if (
                fellBackToForeground ||
                !active ||
                myGeneration !== watcherGeneration ||
                this.nativeProvider.hasActiveManagedSession()
              ) {
                return;
              }
              fellBackToForeground = true;
              const currentStop = stopFallbackWatch;
              stopFallbackWatch = null;
              if (currentStop) {
                void Promise.resolve(currentStop()).catch(() => {});
              }
              void startForegroundFallback(myGeneration).catch((err) => {
                if (
                  active &&
                  myGeneration === watcherGeneration &&
                  !this.nativeProvider.hasActiveManagedSession()
                ) {
                  callbacks.onError(nativeError(err));
                }
              });
            };

            try {
              const stopBgWatch = await startBackgroundWatch(
                options,
                (sample) => {
                  if (
                    !active ||
                    myGeneration !== watcherGeneration ||
                    this.nativeProvider.hasActiveManagedSession() ||
                    fellBackToForeground
                  ) {
                    return;
                  }
                  deliveredFromBackground = true;
                  deliver(sample);
                },
                (error) => {
                  if (
                    !active ||
                    myGeneration !== watcherGeneration ||
                    this.nativeProvider.hasActiveManagedSession() ||
                    fellBackToForeground
                  ) {
                    return;
                  }
                  if (!deliveredFromBackground && isBackgroundServiceStartupError(error)) {
                    triggerForegroundFallback();
                    return;
                  }
                  callbacks.onError(error);
                }
              );

              if (
                !active ||
                myGeneration !== watcherGeneration ||
                this.nativeProvider.hasActiveManagedSession() ||
                fellBackToForeground
              ) {
                await Promise.resolve(stopBgWatch()).catch(() => {});
                return;
              }
              stopFallbackWatch = stopBgWatch;
              return;
            } catch {
              if (
                !active ||
                myGeneration !== watcherGeneration ||
                this.nativeProvider.hasActiveManagedSession()
              ) {
                return;
              }
              // Fall back cleanly to Capacitor Geolocation foreground watcher if
              // BackgroundGeolocation cannot start (e.g. cold service bind or OS FGS policy).
            }
          }

          await startForegroundFallback(myGeneration);
        } catch (error) {
          if (active && myGeneration === watcherGeneration) {
            callbacks.onError(nativeError(error));
          }
        } finally {
          if (myGeneration === watcherGeneration) {
            startingFallback = false;
          }
        }
      })();
    };

    const unsubscribePassive = this.nativeProvider.subscribePassiveLocationUpdates({
      onSample: (sample) => {
        if (!active) return;
        deliver(sample);
      },
      onError: (error) => {
        if (!active) return;
        callbacks.onError(error);
      },
    });

    const unsubscribeSessionState = this.nativeProvider.subscribeManagedSessionState(
      (managedSessionActive) => {
        syncFallbackWatcher(managedSessionActive);
      }
    );

    syncFallbackWatcher(this.nativeProvider.hasActiveManagedSession());

    return () => {
      active = false;
      unsubscribePassive();
      unsubscribeSessionState();
      clearFallbackWatcher();
    };
  }
}

export type PlatformGpsProviderMode =
  | 'default'
  | 'capacitor-legacy'
  | 'wayline-native'
  | 'browser';

export function selectPlatformGpsProvider(
  mode: PlatformGpsProviderMode = 'default',
  env?: PlatformGpsSelectionEnv
): GpsProvider {
  const isNative = env?.isNativePlatform ? env.isNativePlatform() : Capacitor.isNativePlatform();
  const platform = env?.getPlatform ? env.getPlatform() : Capacitor.getPlatform();
  switch (mode) {
    case 'wayline-native':
      return isNative ? waylineNativeGpsProvider : browserGeolocationProvider;
    case 'capacitor-legacy':
      return isNative ? capacitorNativeGpsProvider : browserGeolocationProvider;
    case 'browser':
      return browserGeolocationProvider;
    case 'default':
    default:
      if (!isNative) {
        return browserGeolocationProvider;
      }
      return platform === 'android' ? waylineNativeGpsProvider : capacitorNativeGpsProvider;
  }
}

export function createPlatformGpsProvider(
  mode: PlatformGpsProviderMode = 'default',
  env?: PlatformGpsSelectionEnv
): GpsProvider {
  const provider = selectPlatformGpsProvider(mode, env);
  return provider === waylineNativeGpsProvider ? provider : new SharedGpsProvider(provider);
}

export function createPlatformSharedLocationProvider(
  mode: PlatformGpsProviderMode = 'default',
  env?: PlatformGpsSelectionEnv
): GpsProvider {
  const provider = selectPlatformGpsProvider(mode, env);
  if (provider === waylineNativeGpsProvider) {
    const isAndroidNative = env
      ? Boolean(env.isNativePlatform?.() && env.getPlatform?.() === 'android')
      : undefined;
    return new SharedGpsProvider(
      new AndroidSharedLocationProvider(waylineNativeGpsProvider, {
        supportsReliableBackgroundTracking: isAndroidNative,
      })
    );
  }
  return new SharedGpsProvider(provider);
}

export { waylineNativeGpsProvider, WaylineNativeGpsProvider };

export const platformGpsProvider: GpsProvider = createPlatformGpsProvider('default');
export const platformSharedLocationProvider: GpsProvider =
  createPlatformSharedLocationProvider('default');

/**
 * Predefined coastal out-and-back / loop path in San Francisco (Crissy Field / Marina Green)
 * used ONLY when the user explicitly enables Development GPS Test Mode.
 * Deliberately revisits the central promenade segment so multi-visit route inspection
 * can also be verified deterministically.
 */
const DEV_TEST_WAYPOINTS: Array<{ lat: number; lng: number; speed: number; acc: number; alt: number }> = [
  { lat: 37.80490, lng: -122.44400, speed: 2.2, acc: 5, alt: 4 },
  { lat: 37.80493, lng: -122.44386, speed: 2.4, acc: 6, alt: 4 },
  { lat: 37.80496, lng: -122.44372, speed: 2.5, acc: 5, alt: 5 },
  { lat: 37.80499, lng: -122.44358, speed: 2.5, acc: 6, alt: 5 },
  { lat: 37.80502, lng: -122.44344, speed: 2.4, acc: 5, alt: 4 },
  { lat: 37.80506, lng: -122.44330, speed: 2.5, acc: 6, alt: 4 },
  { lat: 37.80511, lng: -122.44317, speed: 2.3, acc: 5, alt: 4 },
  { lat: 37.80518, lng: -122.44306, speed: 2.1, acc: 7, alt: 3 },
  { lat: 37.80527, lng: -122.44300, speed: 2.0, acc: 6, alt: 3 },
  { lat: 37.80533, lng: -122.44312, speed: 2.2, acc: 5, alt: 4 },
  { lat: 37.80527, lng: -122.44324, speed: 2.3, acc: 6, alt: 4 },
  { lat: 37.80515, lng: -122.44330, speed: 2.4, acc: 5, alt: 4 },
  // Revisits the Marina Green promenade heading back west
  { lat: 37.80503, lng: -122.44344, speed: 2.4, acc: 6, alt: 4 },
  { lat: 37.80500, lng: -122.44358, speed: 2.5, acc: 5, alt: 5 },
  { lat: 37.80497, lng: -122.44372, speed: 2.4, acc: 6, alt: 5 },
  { lat: 37.80494, lng: -122.44386, speed: 2.3, acc: 5, alt: 4 },
  { lat: 37.80491, lng: -122.44400, speed: 2.1, acc: 6, alt: 4 },
];

/**
 * Development-only GPS Test Provider.
 * Clearly tagged as 'dev-test-route' so simulated runs are never confused with real GPS.
 */
export class DevTestGpsProvider implements GpsProvider {
  readonly kind = 'dev-test-route' as const;
  readonly supportsReliableBackgroundTracking = false;

  private lastEmittedTimestamp = 0;
  private cursor = 0;
  private readonly tickIntervalMs: number;

  constructor(tickIntervalMs = 1200) {
    this.tickIntervalMs = tickIntervalMs;
  }

  async checkPermission(): Promise<GpsPermissionStatus> {
    return 'granted';
  }

  async requestInitialPosition(): Promise<GpsSample> {
    const now = Date.now();
    this.lastEmittedTimestamp = Math.max(now, this.lastEmittedTimestamp + 1);
    this.cursor = 0;
    const wp = DEV_TEST_WAYPOINTS[0];
    return {
      latitude: wp.lat,
      longitude: wp.lng,
      timestamp: this.lastEmittedTimestamp,
      accuracy: wp.acc,
      altitude: wp.alt,
      speed: wp.speed,
      heading: 78,
    };
  }

  startWatching(_options: GpsWatchOptions, callbacks: GpsWatchCallbacks): () => void {
    // Advance every 1.2s in wall-clock time while keeping sample timestamps synchronized
    // with Date.now() so simulated runs never drift into the future and trigger freshness rejections.
    const timer = globalThis.setInterval(() => {
      this.cursor = (this.cursor + 1) % DEV_TEST_WAYPOINTS.length;
      const wp = DEV_TEST_WAYPOINTS[this.cursor];
      const prev =
        DEV_TEST_WAYPOINTS[(this.cursor - 1 + DEV_TEST_WAYPOINTS.length) % DEV_TEST_WAYPOINTS.length];

      const sampleTimestamp = Math.max(Date.now(), this.lastEmittedTimestamp + 1);
      this.lastEmittedTimestamp = sampleTimestamp;

      const dLat = wp.lat - prev.lat;
      const dLng = wp.lng - prev.lng;
      const heading = ((Math.atan2(dLng, dLat) * 180) / Math.PI + 360) % 360;

      callbacks.onSample({
        latitude: wp.lat,
        longitude: wp.lng,
        timestamp: sampleTimestamp,
        accuracy: wp.acc,
        altitude: wp.alt,
        speed: wp.speed,
        heading,
      });
    }, this.tickIntervalMs);

    return () => {
      globalThis.clearInterval(timer);
    };
  }
}

export const devTestGpsProvider = new DevTestGpsProvider();
