export interface GpsSample {
  latitude: number;
  longitude: number;
  timestamp: number; // Unix epoch ms
  accuracy: number; // meters (-1 when unavailable)
  altitude: number | null;
  speed: number | null; // m/s
  heading: number | null; // degrees 0..360
  capturedAt?: number; // Original capture epoch ms when reported separately
  elapsedRealtimeNanos?: number | null;
  verticalAccuracy?: number | null; // meters
  speedAccuracy?: number | null; // m/s
  bearingAccuracy?: number | null; // degrees
  provider?: string;
  source?: string;
  isMock?: boolean;
}

export type GpsPermissionStatus =
  | 'prompt'
  | 'approximate'
  | 'granted'
  | 'denied'
  | 'unsupported'
  | 'unknown';

export type GpsErrorCode =
  | 'PERMISSION_DENIED'
  | 'POSITION_UNAVAILABLE'
  | 'TIMEOUT'
  | 'UNSUPPORTED'
  | 'INVALID_SAMPLE'
  | 'UNKNOWN';

export interface GpsError {
  code: GpsErrorCode;
  message: string;
  timestamp: number;
  nativeCode?: string;
}

export type GpsProviderKind =
  | 'browser-geolocation'
  | 'dev-test-route'
  | 'capacitor-native'
  | 'android-fused-service';

export interface GpsWatchOptions {
  targetIntervalMs: number;
  highAccuracy: boolean;
  /** Keep Android location updates running through a native foreground service. */
  background?: boolean;
  backgroundTitle?: string;
  backgroundMessage?: string;
  distanceFilterMeters?: number;
  sessionId?: string;
  sessionName?: string;
  createdAtMs?: number;
}

export interface NativeSampleIdentity {
  nativeSampleId: number;
  nativeOrdinal: number | null;
  nativeSampleKey: string;
}

export type ExternalStopOutcomeStatus = 'completed' | 'interrupted' | 'recording' | 'unknown';

export interface ExternalNativeStopEvent {
  status: ExternalStopOutcomeStatus;
  endedAt: number | null;
  isActiveInService?: boolean;
  error?: GpsError;
}

export interface GpsWatchCallbacks {
  onSample: (sample: GpsSample, meta?: NativeSampleIdentity) => void;
  onError: (error: GpsError) => void;
  onAvailabilityChanged?: (available: boolean) => void;
  onExternalStop?: (event: ExternalNativeStopEvent) => void;
}

export interface ManagedGpsWatchHandle {
  stopAndDrain(): Promise<ExternalNativeStopEvent | void>;
  dispose(): void;
}

/**
 * Platform-agnostic GPS provider contract.
 * Designed so BrowserGeolocationProvider can be swapped for a Capacitor
 * Background Geolocation plugin on Android without altering TrackingEngine or UI.
 */
export interface GpsProvider {
  readonly kind: GpsProviderKind;
  readonly supportsReliableBackgroundTracking: boolean;
  checkPermission(): Promise<GpsPermissionStatus>;
  requestInitialPosition(): Promise<GpsSample>;
  startWatching(options: GpsWatchOptions, callbacks: GpsWatchCallbacks): () => void;
}

export interface ManagedGpsProvider extends GpsProvider {
  startManagedWatch(
    options: GpsWatchOptions,
    callbacks: GpsWatchCallbacks
  ): Promise<ManagedGpsWatchHandle>;
}

export function isManagedGpsProvider(provider: GpsProvider): provider is ManagedGpsProvider {
  return (
    typeof provider === 'object' &&
    provider !== null &&
    'startManagedWatch' in provider &&
    typeof (provider as Partial<ManagedGpsProvider>).startManagedWatch === 'function'
  );
}

