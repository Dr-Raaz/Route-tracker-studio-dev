import { registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import type { GpsError, GpsErrorCode, GpsPermissionStatus, GpsSample } from '../../types/gps';

export type WaylinePermissionAlias =
  | 'location'
  | 'fineLocation'
  | 'coarseLocation'
  | 'notifications';

export type WaylineRuntimePermissionState =
  | 'granted'
  | 'denied'
  | 'prompt'
  | 'prompt-with-rationale';

export interface WaylinePermissionStatus {
  fineLocation: WaylineRuntimePermissionState;
  coarseLocation: WaylineRuntimePermissionState;
  locationGranted: boolean;
  notifications: WaylineRuntimePermissionState;
  notificationsRequiredByPlatform: boolean;
  locationServicesEnabled: boolean;
}

export type WaylineLocationPriority =
  | 'highAccuracy'
  | 'balancedPower'
  | 'lowPower'
  | 'passive'
  | 100
  | 102
  | 104
  | 105;

export interface WaylineLocationConfig {
  intervalMillis?: number;
  minUpdateIntervalMillis?: number;
  maxUpdateDelayMillis?: number;
  minUpdateDistanceMeters?: number;
  priority?: WaylineLocationPriority;
  waitForAccurateLocation?: boolean;
}

export interface WaylineStartTrackingOptions {
  sessionId: string;
  sessionName?: string;
  source?: 'gps';
  createdAtMs?: number;
  locationConfig?: WaylineLocationConfig;
}

export type WaylineTrackingPhase =
  | 'idle'
  | 'starting'
  | 'recording'
  | 'stopping'
  | 'error';

export type WaylineBridgeErrorCode =
  | 'PERMISSION_MISSING'
  | 'FOREGROUND_START_NOT_ALLOWED'
  | 'INVALID_START_REQUEST'
  | 'SESSION_CONFLICT'
  | 'LOCATION_ENGINE_FAILURE'
  | 'PERSISTENCE_FAILURE'
  | 'SERVICE_START_FAILED'
  | 'SERVICE_STOP_FAILED'
  | 'INVALID_PERMISSION_ALIAS'
  | 'PERMISSION_REQUEST_IN_PROGRESS'
  | 'INVALID_SAMPLES_REQUEST'
  | 'INVALID_SESSIONS_REQUEST'
  | 'SESSION_NOT_FOUND'
  | 'UNAVAILABLE';

export interface WaylineTrackingErrorPayload {
  code: WaylineBridgeErrorCode | string;
  message: string;
}

export interface WaylineTrackingStateSnapshot {
  phase: WaylineTrackingPhase;
  activeSessionId: string | null;
  sampleCount: number;
  lastSampleTimestampMs: number | null;
  isLocationAvailable: boolean;
  lastError: WaylineTrackingErrorPayload | null;
}

export interface WaylineStartDispatchedResult {
  dispatched: true;
  started: boolean;
  alreadyActive: false;
  outcome: 'dispatched';
  sessionId: string;
  sessionName: string;
  state: WaylineTrackingStateSnapshot;
}

export interface WaylineStartAlreadyActiveResult {
  dispatched: false;
  started: true;
  alreadyActive: true;
  outcome: 'already_active';
  sessionId: string;
  activeSessionId: string;
  state: WaylineTrackingStateSnapshot;
}

export interface WaylineStartNotActiveResult {
  dispatched: false;
  started: false;
  alreadyActive: false;
  outcome: 'not_active';
  sessionId: string;
  activeSessionId: string | null;
  state: WaylineTrackingStateSnapshot;
}

export type WaylineStartTrackingResult =
  | WaylineStartDispatchedResult
  | WaylineStartAlreadyActiveResult
  | WaylineStartNotActiveResult;

export interface WaylineStopTrackingResult {
  stopped: boolean;
  outcome: 'dispatched' | 'service_not_running';
  state: WaylineTrackingStateSnapshot;
}

export interface WaylineGetSamplesOptions {
  sessionId: string;
  afterSampleId?: number;
  limit?: number;
}

export interface WaylinePersistedSample {
  id: number;
  sessionId: string;
  ordinal: number | null;
  sampleKey: string;
  latitude: number;
  longitude: number;
  timestamp: number;
  capturedAt: number;
  elapsedRealtimeNanos: number | null;
  accuracy: number;
  altitude: number | null;
  verticalAccuracy: number | null;
  speed: number | null;
  speedAccuracy: number | null;
  bearing: number | null;
  bearingAccuracy: number | null;
  provider: string;
  source: string;
  isMock: boolean;
}

export interface WaylineGetSamplesResult {
  sessionId: string;
  afterSampleId: number;
  nextAfterSampleId: number;
  hasMore: boolean;
  count: number;
  samples: WaylinePersistedSample[];
}

export type WaylineSessionStatus = 'recording' | 'finalizing' | 'completed' | 'interrupted';

export type WaylineSessionSource = 'gps' | 'gpx' | 'dev-test';

export interface WaylinePersistedSession {
  sessionId: string;
  name: string;
  status: WaylineSessionStatus;
  source: WaylineSessionSource | string;
  providerKind: string;
  createdAt: number;
  startedAt: number;
  endedAt: number | null;
  durationMs: number;
  checkpointCaptureAt: number | null;
  updatedAt: number;
  sampleCount: number;
  sampleRevision: number;
  isActiveInService: boolean;
}

export interface WaylineGetSessionsOptions {
  statuses?: WaylineSessionStatus[];
}

export interface WaylineGetSessionsResult {
  count: number;
  sessions: WaylinePersistedSession[];
  state: WaylineTrackingStateSnapshot;
}

export interface WaylineReconcileOrphanedSessionsResult {
  reconciledCount: number;
  reconciledSessionIds: string[];
  reconciledSessions: WaylinePersistedSession[];
  activeSessionId: string | null;
  state: WaylineTrackingStateSnapshot;
}

export interface WaylineTrackingErrorEvent {
  code: WaylineBridgeErrorCode | string;
  message: string;
  phase: WaylineTrackingPhase;
  activeSessionId: string | null;
}

export interface WaylineLiveSharingOptions {
  supabaseUrl: string;
  publishableKey: string;
  accessToken: string;
  refreshToken: string;
  sessionIds: string[];
}

export interface WaylineFamilyLiveSharingOptions {
  supabaseUrl: string;
  publishableKey: string;
  accessToken: string;
  refreshToken: string;
}

export interface WaylineLiveSharingAuthOptions {
  accessToken: string;
  refreshToken: string;
  supabaseUrl?: string;
  publishableKey?: string;
}

export interface WaylineLiveSharingResult {
  started?: boolean;
  stopped?: boolean;
  sessionCount?: number;
}

export type WaylineLiveShareGpsStage =
  | 'idle'
  | 'acquiring'
  | 'active'
  | 'permission_denied'
  | 'location_services_disabled'
  | 'signal_unavailable';

export type WaylineLiveSharePublishStage =
  | 'idle'
  | 'waiting_for_gps'
  | 'publishing'
  | 'succeeded'
  | 'failed';

export interface WaylineLiveShareStatusSnapshot {
  gpsStage: WaylineLiveShareGpsStage;
  gpsError: string | null;
  locationAvailable: boolean;
  locationServicesEnabled?: boolean;
  locationPrecision?: 'fine' | 'coarse' | 'none';
  chatSessionCount: number;
  activeChatSessionIds?: string[];
  chatPublishStage: WaylineLiveSharePublishStage;
  chatLastPublishedAt: string | null;
  chatError: string | null;
  chatRetrying?: boolean;
  chatStoppedByUser?: boolean;
  chatStoppedSessionIds?: string[];
  familyEnabled: boolean;
  familyPublishStage: WaylineLiveSharePublishStage;
  familyLastPublishedAt: string | null;
  familyError: string | null;
  familyRetrying?: boolean;
}

export interface WaylineLiveShareRotatedCredentials {
  accessToken: string;
  refreshToken: string;
}

export interface WaylineStartGroupRideRecordingOptions {
  rideId: string;
  localRecordId?: string;
  participantUserId?: string;
  trackingSessionId?: string;
  name: string;
  groupUsername?: string;
  destination?: string;
  transportCategory?: string;
  role?: string;
  participantCount?: number;
  participantNamesJson?: string;
  createdAtMs?: number;
  supabaseUrl?: string;
  publishableKey?: string;
  accessToken?: string;
  refreshToken?: string;
}

export interface WaylineReconcileGroupRideRecordingOptions {
  participantUserId?: string;
  supabaseUrl?: string;
  publishableKey?: string;
  accessToken?: string;
  refreshToken?: string;
}

export interface WaylineReconcileGroupRideRecordingResult {
  checked: boolean;
  dispatchedToService?: boolean;
  inspectedCount?: number;
  resumedCount?: number;
  finalizedCount?: number;
  pendingRetryCount?: number;
}

export interface WaylineUpdateGroupRideRecordingMetadataOptions {
  rideId: string;
  participantUserId?: string;
  name?: string;
  groupUsername?: string;
  destination?: string;
  transportCategory?: string;
  role?: string;
  participantCount?: number;
  participantNamesJson?: string;
}

export interface WaylinePersistedGroupRideRecord {
  localRecordId: string;
  rideId: string;
  participantUserId: string | null;
  trackingSessionId: string;
  name: string;
  groupUsername: string | null;
  destination: string | null;
  transportCategory: string;
  role: string;
  status: 'recording' | 'completed' | 'interrupted';
  participantCount: number;
  participantNamesJson: string;
  createdAt: number;
  startedAt: number;
  endedAt: number | null;
  updatedAt: number;
  durationMs: number;
  distanceMeters: number;
  averageSpeedMps: number | null;
  maxSpeedMps: number | null;
  sampleCount: number;
  startLocation: { latitude: number; longitude: number } | null;
  endLocation: { latitude: number; longitude: number } | null;
  previewCoordinatesJson: string;
  checkpointCaptureAt: number | null;
}

export interface WaylineGetGroupRideSamplesResult {
  localRecordId: string;
  rideId: string;
  afterSampleId: number;
  nextAfterSampleId: number;
  hasMore: boolean;
  count: number;
  samples: Array<
    Omit<WaylinePersistedSample, 'sessionId'> & {
      localRecordId: string;
      rideId: string;
      trackingSessionId: string;
    }
  >;
}

export type WaylineGroupRideRecordingPhase =
  | 'idle'
  | 'acquiring'
  | 'active'
  | 'signal_unavailable'
  | 'permission_missing'
  | 'location_disabled'
  | 'stopped'
  | 'error';

export interface WaylineGroupRideRecordingStatusSnapshot {
  activeRideId: string | null;
  activeLocalRecordId?: string | null;
  activeParticipantUserId?: string | null;
  activeTrackingSessionId?: string | null;
  phase: WaylineGroupRideRecordingPhase;
  sampleCount: number;
  lastSampleTimestampMs: number | null;
  isLocationAvailable: boolean;
  locationServicesEnabled: boolean;
  lastError: string | null;
}

export interface WaylineTrackingPluginInterface {
  checkPermissions(): Promise<WaylinePermissionStatus>;
  startGroupRideRecording?(
    options: WaylineStartGroupRideRecordingOptions
  ): Promise<{
    started: boolean;
    rideId: string;
    localRecordId?: string;
    trackingSessionId?: string;
    participantUserId?: string;
  }>;
  updateGroupRideRecordingMetadata?(
    options: WaylineUpdateGroupRideRecordingMetadataOptions
  ): Promise<{ updated: boolean }>;
  stopGroupRideRecording?(options?: {
    rideId?: string;
    participantUserId?: string;
    endedAtMs?: number;
  }): Promise<{ stopped: boolean }>;
  getGroupRideRecordingStatus?(options?: {
    participantUserId?: string;
  }): Promise<WaylineGroupRideRecordingStatusSnapshot>;
  reconcileGroupRideRecording?(
    options?: WaylineReconcileGroupRideRecordingOptions
  ): Promise<WaylineReconcileGroupRideRecordingResult>;
  getGroupRideRecords?(options?: {
    participantUserId?: string;
  }): Promise<{ count: number; records: WaylinePersistedGroupRideRecord[] }>;
  getGroupRideSamples?(options: {
    rideId: string;
    localRecordId?: string;
    participantUserId?: string;
    afterSampleId?: number;
    limit?: number;
  }): Promise<WaylineGetGroupRideSamplesResult>;
  deleteGroupRideRecord?(options: {
    rideId: string;
    localRecordId?: string;
    participantUserId?: string;
  }): Promise<{ deleted: boolean }>;
  startLiveSharing(options: WaylineLiveSharingOptions): Promise<WaylineLiveSharingResult>;
  stopLiveSharing(): Promise<WaylineLiveSharingResult>;
  startFamilyLiveSharing(options: WaylineFamilyLiveSharingOptions): Promise<WaylineLiveSharingResult>;
  stopFamilyLiveSharing(): Promise<WaylineLiveSharingResult>;
  updateLiveSharingAuth(options: WaylineLiveSharingAuthOptions): Promise<{ updated: boolean }>;
  clearLiveSharingAuth(): Promise<{ cleared: boolean }>;
  getLiveSharingCredentials(): Promise<{ available: boolean; accessToken?: string; refreshToken?: string }>;
  getLiveSharingStatus(): Promise<WaylineLiveShareStatusSnapshot>;
  requestPermissions(options?: {
    permissions?: WaylinePermissionAlias[];
  }): Promise<WaylinePermissionStatus>;
  startTracking(options: WaylineStartTrackingOptions): Promise<WaylineStartTrackingResult>;
  stopTracking(): Promise<WaylineStopTrackingResult>;
  getTrackingState(): Promise<WaylineTrackingStateSnapshot>;
  getSamples(options: WaylineGetSamplesOptions): Promise<WaylineGetSamplesResult>;
  getSessions(options?: WaylineGetSessionsOptions): Promise<WaylineGetSessionsResult>;
  reconcileOrphanedSessions(): Promise<WaylineReconcileOrphanedSessionsResult>;
  addListener(
    eventName: 'trackingStateChanged',
    listenerFunc: (state: WaylineTrackingStateSnapshot) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'trackingError',
    listenerFunc: (error: WaylineTrackingErrorEvent) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'liveShareStatusChanged',
    listenerFunc: (status: WaylineLiveShareStatusSnapshot) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'liveShareCredentialsRotated',
    listenerFunc: (credentials: WaylineLiveShareRotatedCredentials) => void
  ): Promise<PluginListenerHandle>;
  removeAllListeners?(): Promise<void>;
}

export const WaylineTracking = registerPlugin<WaylineTrackingPluginInterface>('WaylineTracking');

export const WAYLINE_DEFAULT_SAMPLES_PAGE_LIMIT = 100;
export const WAYLINE_MAX_SAMPLES_PAGE_LIMIT = 500;

export function mapWaylinePermissionStatus(status: WaylinePermissionStatus): GpsPermissionStatus {
  if (status.fineLocation === 'granted') {
    return 'granted';
  }
  if (status.coarseLocation === 'granted') {
    return 'approximate';
  }
  if (status.fineLocation === 'denied' && status.coarseLocation === 'denied') {
    return 'denied';
  }
  if (
    status.fineLocation === 'prompt-with-rationale' ||
    status.coarseLocation === 'prompt-with-rationale' ||
    status.fineLocation === 'prompt' ||
    status.coarseLocation === 'prompt'
  ) {
    return 'prompt';
  }
  return 'unknown';
}

interface StructuredPluginError {
  code?: unknown;
  message?: unknown;
  data?: {
    code?: unknown;
    message?: unknown;
    error?: {
      code?: unknown;
      message?: unknown;
    };
  };
}

export function normalizeWaylineError(error: unknown, now = Date.now()): GpsError {
  if (
    error &&
    typeof error === 'object' &&
    'code' in error &&
    'message' in error &&
    'timestamp' in error
  ) {
    const gpsError = error as GpsError;
    if (
      gpsError.code === 'PERMISSION_DENIED' ||
      gpsError.code === 'POSITION_UNAVAILABLE' ||
      gpsError.code === 'TIMEOUT' ||
      gpsError.code === 'UNSUPPORTED' ||
      gpsError.code === 'INVALID_SAMPLE' ||
      gpsError.code === 'UNKNOWN'
    ) {
      return gpsError;
    }
  }

  const structured: StructuredPluginError =
    error && typeof error === 'object' ? (error as StructuredPluginError) : {};

  const nestedCode =
    typeof structured.data?.error?.code === 'string'
      ? structured.data.error.code
      : typeof structured.data?.code === 'string'
        ? structured.data.code
        : undefined;
  const nativeCode =
    typeof structured.code === 'string' && structured.code.trim().length > 0
      ? structured.code.trim()
      : nestedCode?.trim();

  const message =
    typeof structured.data?.error?.message === 'string' &&
    structured.data.error.message.trim().length > 0
      ? structured.data.error.message.trim()
      : typeof structured.message === 'string' && structured.message.trim().length > 0
        ? structured.message.trim()
        : error instanceof Error && error.message.trim().length > 0
          ? error.message.trim()
          : 'Native tracking service error.';

  let code: GpsErrorCode = 'UNKNOWN';
  switch (nativeCode) {
    case 'PERMISSION_MISSING':
      code = 'PERMISSION_DENIED';
      break;
    case 'LOCATION_ENGINE_FAILURE':
    case 'FOREGROUND_START_NOT_ALLOWED':
    case 'SERVICE_START_FAILED':
    case 'UNAVAILABLE':
      code = 'POSITION_UNAVAILABLE';
      break;
    case 'UNIMPLEMENTED':
      code = 'UNSUPPORTED';
      break;
    default: {
      const normalized = `${nativeCode ?? ''} ${message}`.toLowerCase();
      if (/unimplemented|not implemented|unsupported/.test(normalized)) {
        code = 'UNSUPPORTED';
      } else if (/permission_missing|permission denied|not_authorized/.test(normalized)) {
        code = 'PERMISSION_DENIED';
      } else if (/timeout/.test(normalized)) {
        code = 'TIMEOUT';
      } else if (/location.*disabled|location services|unavailable/.test(normalized)) {
        code = 'POSITION_UNAVAILABLE';
      }
      break;
    }
  }

  return nativeCode
    ? { code, message, timestamp: now, nativeCode }
    : { code, message, timestamp: now };
}

function finiteNonNegativeOrNull(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

export function mapWaylineSampleToGpsSample(sample: WaylinePersistedSample): GpsSample {
  return {
    latitude: sample.latitude,
    longitude: sample.longitude,
    timestamp: sample.timestamp,
    accuracy:
      Number.isFinite(sample.accuracy) && sample.accuracy >= 0 ? sample.accuracy : -1,
    altitude:
      sample.altitude !== null && Number.isFinite(sample.altitude) ? sample.altitude : null,
    speed:
      sample.speed !== null && Number.isFinite(sample.speed) && sample.speed >= 0
        ? sample.speed
        : null,
    heading:
      sample.bearing !== null &&
      Number.isFinite(sample.bearing) &&
      sample.bearing >= 0 &&
      sample.bearing <= 360
        ? sample.bearing
        : null,
    ...(typeof sample.capturedAt === 'number' &&
    Number.isFinite(sample.capturedAt) &&
    sample.capturedAt > 0
      ? { capturedAt: sample.capturedAt }
      : {}),
    ...(sample.elapsedRealtimeNanos !== undefined
      ? { elapsedRealtimeNanos: finiteNonNegativeOrNull(sample.elapsedRealtimeNanos) }
      : {}),
    ...(sample.verticalAccuracy !== undefined
      ? { verticalAccuracy: finiteNonNegativeOrNull(sample.verticalAccuracy) }
      : {}),
    ...(sample.speedAccuracy !== undefined
      ? { speedAccuracy: finiteNonNegativeOrNull(sample.speedAccuracy) }
      : {}),
    ...(sample.bearingAccuracy !== undefined
      ? { bearingAccuracy: finiteNonNegativeOrNull(sample.bearingAccuracy) }
      : {}),
    ...(typeof sample.provider === 'string' && sample.provider.trim().length > 0
      ? { provider: sample.provider.trim() }
      : {}),
    ...(typeof sample.source === 'string' && sample.source.trim().length > 0
      ? { source: sample.source.trim() }
      : {}),
    ...(typeof sample.isMock === 'boolean' ? { isMock: sample.isMock } : {}),
  };
}

export interface WaylineListenerRegistry {
  register(key: string, subscribe: () => Promise<PluginListenerHandle>): Promise<void>;
  removeAll(): Promise<void>;
  size(): number;
}

/**
 * Tracks Capacitor event listener handles by logical key, prevents duplicate active
 * subscriptions on re-registration or WebView reload, and cleans up handles resolved
 * asynchronously after disposal.
 */
export function createWaylineListenerRegistry(): WaylineListenerRegistry {
  const handles = new Map<string, PluginListenerHandle>();
  const epochs = new Map<string, number>();
  let globalEpoch = 0;

  return {
    async register(key: string, subscribe: () => Promise<PluginListenerHandle>): Promise<void> {
      const nextEpoch = (epochs.get(key) ?? 0) + 1;
      epochs.set(key, nextEpoch);
      const capturedGlobalEpoch = globalEpoch;

      const previous = handles.get(key);
      if (previous) {
        handles.delete(key);
        await previous.remove().catch(() => {});
      }

      const handle = await subscribe();
      if (epochs.get(key) !== nextEpoch || globalEpoch !== capturedGlobalEpoch) {
        await handle.remove().catch(() => {});
        return;
      }

      handles.set(key, handle);
    },

    async removeAll(): Promise<void> {
      globalEpoch++;
      const activeHandles = [...handles.values()];
      handles.clear();
      epochs.clear();
      await Promise.all(activeHandles.map((handle) => handle.remove().catch(() => {})));
    },

    size(): number {
      return handles.size;
    },
  };
}
