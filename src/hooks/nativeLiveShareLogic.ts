import type { AuthChangeEvent, Session } from '@supabase/supabase-js';
import type { GpsPermissionStatus } from '../types/gps';
import {
  mapWaylinePermissionStatus,
  normalizeWaylineError,
  type WaylineLiveShareStatusSnapshot,
  type WaylineTrackingPluginInterface,
} from '../services/gps/WaylineTrackingPlugin';
import type {
  SharedLocationGpsStage,
  SharedLocationPublishStage,
  SharedLocationStageError,
} from './sharedLocationLogic';

export type FamilyPublisherGpsStage =
  | 'idle'
  | 'acquiring'
  | 'active'
  | 'permission_denied'
  | 'location_services_disabled'
  | 'signal_unavailable';

export interface SerializedAsyncQueue {
  enqueue<T>(operation: () => Promise<T>): Promise<T>;
}

/**
 * Serializes async plugin start/stop/auth operations in FIFO order so an older
 * stop/teardown never completes after and overrides a newer start command.
 */
export function createSerializedAsyncQueue(): SerializedAsyncQueue {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    enqueue<T>(operation: () => Promise<T>): Promise<T> {
      const next = tail.then(operation, operation);
      tail = next.then(
        () => undefined,
        () => undefined
      );
      return next;
    },
  };
}

export interface NativeLiveShareAuthBundle {
  supabaseUrl: string;
  publishableKey: string;
  accessToken: string;
  refreshToken: string;
}

export interface NativeShareSupabaseAuthSessionLike {
  access_token: string;
  refresh_token: string;
}

export interface NativeShareSupabaseClientLike {
  auth: {
    getSession(): Promise<{
      data: { session: NativeShareSupabaseAuthSessionLike | null };
    }>;
    setSession(params: { access_token: string; refresh_token: string }): Promise<{
      data: { session: NativeShareSupabaseAuthSessionLike | null };
      error: unknown;
    }>;
  };
}

export interface NativeJwtClaims {
  subject: string | null;
  expiresAtMs: number | null;
  issuedAtMs: number | null;
}

function decodeBase64UrlPayload(segment: string): string | null {
  try {
    const normalized = segment.replace(/-/g, '+').replace(/_/g, '/');
    const padLen = (4 - (normalized.length % 4)) % 4;
    const padded = normalized + '='.repeat(padLen);
    if (typeof atob === 'function') {
      const binary = atob(padded);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
      return new TextDecoder('utf-8').decode(bytes);
    }
    if (typeof Buffer !== 'undefined') {
      return Buffer.from(padded, 'base64').toString('utf8');
    }
    return null;
  } catch {
    return null;
  }
}

export function extractJwtClaims(jwt: string | null | undefined): NativeJwtClaims | null {
  const trimmed = jwt?.trim() ?? '';
  if (!trimmed) return null;
  const parts = trimmed.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  const payloadText = decodeBase64UrlPayload(parts[1]);
  if (!payloadText) return null;
  try {
    const parsed = JSON.parse(payloadText) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const subject =
      typeof parsed.sub === 'string' && parsed.sub.trim().length > 0 ? parsed.sub.trim() : null;
    const expiresAtMs =
      typeof parsed.exp === 'number' && Number.isFinite(parsed.exp) ? parsed.exp * 1000 : null;
    const issuedAtMs =
      typeof parsed.iat === 'number' && Number.isFinite(parsed.iat) ? parsed.iat * 1000 : null;
    return { subject, expiresAtMs, issuedAtMs };
  } catch {
    return null;
  }
}

export function shouldAcceptIncomingJwt(
  currentAccessToken: string | null | undefined,
  incomingAccessToken: string | null | undefined,
  options: { rejectDifferentUser?: boolean } = {}
): boolean {
  const incoming = incomingAccessToken?.trim() ?? '';
  if (!incoming) return false;
  const current = currentAccessToken?.trim() ?? '';
  if (!current) return true;
  if (current === incoming) return false;

  const currentClaims = extractJwtClaims(current);
  const incomingClaims = extractJwtClaims(incoming);
  if (!currentClaims || !incomingClaims) {
    return true;
  }

  if (
    currentClaims.subject &&
    incomingClaims.subject &&
    currentClaims.subject !== incomingClaims.subject
  ) {
    return !options.rejectDifferentUser;
  }

  if (currentClaims.expiresAtMs !== null && incomingClaims.expiresAtMs !== null) {
    if (incomingClaims.expiresAtMs < currentClaims.expiresAtMs) return false;
    if (incomingClaims.expiresAtMs > currentClaims.expiresAtMs) return true;
  }

  if (currentClaims.issuedAtMs !== null && incomingClaims.issuedAtMs !== null) {
    if (incomingClaims.issuedAtMs < currentClaims.issuedAtMs) return false;
    if (incomingClaims.issuedAtMs > currentClaims.issuedAtMs) return true;
  }

  return true;
}

export async function resolveNativeSupabaseCredentials(params: {
  client: NativeShareSupabaseClientLike;
  plugin: Pick<WaylineTrackingPluginInterface, 'getLiveSharingCredentials'> &
    Partial<Pick<WaylineTrackingPluginInterface, 'clearLiveSharingAuth'>>;
  supabaseUrl?: string | null;
  publishableKey?: string | null;
  expectedUserId?: string | null;
}): Promise<NativeLiveShareAuthBundle> {
  const supabaseUrl = params.supabaseUrl?.trim() ?? '';
  const publishableKey = params.publishableKey?.trim() ?? '';
  if (!supabaseUrl || !publishableKey) {
    throw new Error('Supabase configuration is unavailable for background location sharing.');
  }

  const [{ data: initialAuth }, nativeCredentials] = await Promise.all([
    params.client.auth.getSession(),
    params.plugin
      .getLiveSharingCredentials()
      .catch((): { available: boolean; accessToken?: string; refreshToken?: string } => ({
        available: false,
      })),
  ]);

  let session = initialAuth.session;
  const nativeSubject = extractJwtClaims(nativeCredentials.accessToken)?.subject ?? null;
  const expectedSubject =
    params.expectedUserId?.trim() ||
    extractJwtClaims(session?.access_token)?.subject ||
    null;
  const nativeBelongsToDifferentUser =
    Boolean(expectedSubject && nativeSubject && expectedSubject !== nativeSubject);

  if (nativeCredentials.available && nativeBelongsToDifferentUser) {
    await params.plugin.clearLiveSharingAuth?.().catch(() => undefined);
  }

  if (
    !nativeBelongsToDifferentUser &&
    nativeCredentials.available &&
    nativeCredentials.accessToken &&
    nativeCredentials.refreshToken &&
    shouldAcceptIncomingJwt(session?.access_token, nativeCredentials.accessToken, {
      rejectDifferentUser: true,
    })
  ) {
    const restored = await params.client.auth.setSession({
      access_token: nativeCredentials.accessToken,
      refresh_token: nativeCredentials.refreshToken,
    });
    if (restored.error) {
      // Fall back to existing WebView session if native credentials are older/revoked;
      // otherwise surface the auth error cleanly.
      if (!session?.access_token || !session.refresh_token) {
        throw restored.error;
      }
    } else if (restored.data.session) {
      session = restored.data.session;
    }
  }

  if (!session?.access_token || !session.refresh_token) {
    throw new Error('Sign in again to continue background location sharing.');
  }

  return {
    supabaseUrl,
    publishableKey,
    accessToken: session.access_token,
    refreshToken: session.refresh_token,
  };
}

export async function ensureNativeShareLocationPermission(
  plugin: Pick<WaylineTrackingPluginInterface, 'checkPermissions' | 'requestPermissions'>
): Promise<{ granted: boolean; status: GpsPermissionStatus }> {
  const initial = await plugin.checkPermissions();
  const initialMapped = mapWaylinePermissionStatus(initial);
  if (initial.locationGranted) {
    return { granted: true, status: initialMapped };
  }

  if (initial.fineLocation === 'denied' && initial.coarseLocation === 'denied') {
    return { granted: false, status: 'denied' };
  }

  const afterRequest = await plugin.requestPermissions({
    permissions: ['location', 'notifications'],
  });
  const afterMapped = mapWaylinePermissionStatus(afterRequest);
  return {
    granted: afterRequest.locationGranted,
    status: afterMapped,
  };
}

export function mapNativeStatusToChatDiagnostics(params: {
  snapshot: WaylineLiveShareStatusSnapshot;
  hasActiveSessions: boolean;
  hasUnpausedSessions: boolean;
}): {
  gpsStage: SharedLocationGpsStage;
  gpsError: SharedLocationStageError | null;
  publishStage: SharedLocationPublishStage;
  publishError: SharedLocationStageError | null;
  publishRetrying: boolean;
} {
  const { snapshot, hasActiveSessions, hasUnpausedSessions } = params;
  if (!hasUnpausedSessions) {
    return {
      gpsStage: 'idle',
      gpsError: null,
      publishStage: hasActiveSessions ? 'paused' : 'idle',
      publishError: null,
      publishRetrying: false,
    };
  }

  if (snapshot.chatStoppedByUser && snapshot.chatSessionCount === 0) {
    return {
      gpsStage: 'idle',
      gpsError: null,
      publishStage: 'paused',
      publishError: null,
      publishRetrying: false,
    };
  }

  const effectiveGpsErrorText =
    snapshot.gpsStage === 'active'
      ? null
      : snapshot.gpsStage === 'location_services_disabled'
        ? (snapshot.gpsError ?? 'Device location services are turned off. Enable Location in system settings.')
        : snapshot.gpsError;

  const gpsError: SharedLocationStageError | null = effectiveGpsErrorText
    ? {
        message: effectiveGpsErrorText,
        diagnosticTag:
          snapshot.gpsStage === 'permission_denied'
            ? 'gps · PERMISSION_DENIED'
            : snapshot.gpsStage === 'location_services_disabled'
              ? 'gps · LOCATION_SERVICES_DISABLED'
              : 'native · gps',
      }
    : null;

  const hasTerminalChatFailure =
    snapshot.chatSessionCount === 0 &&
    snapshot.chatPublishStage === 'failed' &&
    Boolean(snapshot.chatError);

  const publishStage: SharedLocationPublishStage = hasTerminalChatFailure
    ? 'failed'
    : snapshot.chatSessionCount === 0
      ? snapshot.gpsStage === 'active'
        ? 'publishing'
        : 'waiting_for_gps'
      : snapshot.chatPublishStage;

  const publishError: SharedLocationStageError | null = snapshot.chatError
    ? {
        message: snapshot.chatError,
        diagnosticTag: 'native · publish',
      }
    : null;

  const publishRetrying =
    publishStage === 'failed' && Boolean(snapshot.chatRetrying);

  return {
    gpsStage: snapshot.gpsStage === 'idle' ? 'acquiring' : snapshot.gpsStage,
    gpsError,
    publishStage,
    publishError,
    publishRetrying,
  };
}

export function mapNativeStatusToFamilyState(params: {
  snapshot: WaylineLiveShareStatusSnapshot;
  hasActiveFamilyShare: boolean;
}): {
  publisherGpsStage: FamilyPublisherGpsStage;
  lastPublishedAt: string | null;
  publisherError: string | null;
  publisherRetrying: boolean;
  familyRevokedDetected: boolean;
} {
  const { snapshot, hasActiveFamilyShare } = params;
  if (!hasActiveFamilyShare) {
    return {
      publisherGpsStage: 'idle',
      lastPublishedAt: snapshot.familyLastPublishedAt,
      publisherError: null,
      publisherRetrying: false,
      familyRevokedDetected: false,
    };
  }

  const effectiveGpsError =
    snapshot.gpsStage === 'active'
      ? null
      : snapshot.gpsStage === 'location_services_disabled'
        ? (snapshot.gpsError ?? 'Device location services are turned off. Enable Location in system settings.')
        : snapshot.gpsError;

  const publisherRetrying =
    snapshot.familyPublishStage === 'failed' && Boolean(snapshot.familyRetrying);

  const familyRevokedDetected = Boolean(
    !snapshot.familyEnabled &&
    snapshot.familyPublishStage === 'failed' &&
    snapshot.familyError &&
    /no longer active|removed|authorized/i.test(snapshot.familyError)
  );

  return {
    publisherGpsStage: snapshot.gpsStage === 'idle' ? 'acquiring' : snapshot.gpsStage,
    lastPublishedAt: snapshot.familyLastPublishedAt,
    publisherError: snapshot.familyError ?? effectiveGpsError ?? null,
    publisherRetrying,
    familyRevokedDetected,
  };
}

export type NotificationPauseSyncOutcome =
  | 'synced'
  | 'already_synced'
  | 'in_flight'
  | 'failed'
  | 'stale_user';

export interface NotificationPauseSyncCoordinator {
  syncSessionPause(params: {
    userId: string | null | undefined;
    sessionId: string;
    sync: () => Promise<void>;
  }): Promise<NotificationPauseSyncOutcome>;
  isSynced(userId: string | null | undefined, sessionId: string): boolean;
  isInFlight(userId: string | null | undefined, sessionId: string): boolean;
  clearSession(userId: string | null | undefined, sessionId: string): void;
  pruneToActiveSessions(userId: string | null | undefined, activeSessionIds: readonly string[]): void;
  resetForUser(userId: string | null | undefined): void;
}

/**
 * Coordinates durable DB pause syncing for sessions stopped from the Android notification:
 * marks synced only after the RPC succeeds, deduplicates in-flight RPCs, isolates across
 * account switches, and allows retry on failure.
 */
export function createNotificationPauseSyncCoordinator(
  initialUserId: string | null = null
): NotificationPauseSyncCoordinator {
  let activeUserId: string | null = initialUserId?.trim() || null;
  let userEpoch = 0;
  let nextToken = 0;
  const syncedKeys = new Set<string>();
  const inFlightTokens = new Map<string, number>();
  const keyVersions = new Map<string, number>();

  const normalizeKey = (userId: string | null | undefined, sessionId: string): string | null => {
    const uid = userId?.trim() || '';
    const sid = sessionId.trim();
    if (!uid || !sid) return null;
    return `${uid}\0${sid}`;
  };

  return {
    async syncSessionPause({ userId, sessionId, sync }) {
      const uid = userId?.trim() || null;
      const key = normalizeKey(uid, sessionId);
      if (!uid || !key || uid !== activeUserId) {
        return 'stale_user';
      }
      if (syncedKeys.has(key)) {
        return 'already_synced';
      }
      if (inFlightTokens.has(key)) {
        return 'in_flight';
      }

      const startEpoch = userEpoch;
      const startVersion = keyVersions.get(key) ?? 0;
      const callToken = ++nextToken;
      inFlightTokens.set(key, callToken);
      try {
        await sync();
        if (
          userEpoch !== startEpoch ||
          activeUserId !== uid ||
          (keyVersions.get(key) ?? 0) !== startVersion
        ) {
          return 'stale_user';
        }
        syncedKeys.add(key);
        return 'synced';
      } catch {
        return 'failed';
      } finally {
        if (inFlightTokens.get(key) === callToken) {
          inFlightTokens.delete(key);
        }
      }
    },

    isSynced(userId, sessionId) {
      const uid = userId?.trim() || null;
      if (!uid || uid !== activeUserId) return false;
      const key = normalizeKey(uid, sessionId);
      return key !== null && syncedKeys.has(key);
    },

    isInFlight(userId, sessionId) {
      const uid = userId?.trim() || null;
      if (!uid || uid !== activeUserId) return false;
      const key = normalizeKey(uid, sessionId);
      return key !== null && inFlightTokens.has(key);
    },

    clearSession(userId, sessionId) {
      const key = normalizeKey(userId, sessionId);
      if (!key) return;
      syncedKeys.delete(key);
      inFlightTokens.delete(key);
      keyVersions.set(key, (keyVersions.get(key) ?? 0) + 1);
    },

    pruneToActiveSessions(userId, activeSessionIds) {
      const uid = userId?.trim() || '';
      if (!uid) return;
      const prefix = `${uid}\0`;
      const activeSet = new Set(activeSessionIds.map((id) => id.trim()).filter(Boolean));
      for (const key of [...syncedKeys]) {
        if (key.startsWith(prefix) && !activeSet.has(key.slice(prefix.length))) {
          syncedKeys.delete(key);
          keyVersions.set(key, (keyVersions.get(key) ?? 0) + 1);
        }
      }
      for (const key of [...inFlightTokens.keys()]) {
        if (key.startsWith(prefix) && !activeSet.has(key.slice(prefix.length))) {
          inFlightTokens.delete(key);
          keyVersions.set(key, (keyVersions.get(key) ?? 0) + 1);
        }
      }
    },

    resetForUser(userId) {
      activeUserId = userId?.trim() || null;
      userEpoch += 1;
      syncedKeys.clear();
      inFlightTokens.clear();
      keyVersions.clear();
    },
  };
}

export interface LiveShareStatusDiagnosticsUpdate {
  shouldUpdate: boolean;
  gpsStage: SharedLocationGpsStage;
  gpsError: SharedLocationStageError | null;
  publishStage: SharedLocationPublishStage;
  publishError: SharedLocationStageError | null;
  publishRetrying: boolean;
  isPublishing: boolean;
}

export function evaluateNativeChatStatusEvent(params: {
  snapshot: WaylineLiveShareStatusSnapshot;
  hasActiveSessions: boolean;
  unpausedSessionIds: readonly string[];
  newlyStoppedIds: readonly string[];
}): LiveShareStatusDiagnosticsUpdate {
  const { snapshot, hasActiveSessions, unpausedSessionIds, newlyStoppedIds } = params;
  const stoppedSet = new Set(newlyStoppedIds);
  const remainingUnpausedIds = unpausedSessionIds.filter((id) => !stoppedSet.has(id));
  const hasRemainingUnpaused = remainingUnpausedIds.length > 0;
  const shouldUpdate = unpausedSessionIds.length > 0 || newlyStoppedIds.length > 0;

  const mapped = mapNativeStatusToChatDiagnostics({
    snapshot,
    hasActiveSessions,
    hasUnpausedSessions: hasRemainingUnpaused,
  });

  const terminalServiceStopped =
    snapshot.chatSessionCount === 0 &&
    ((snapshot.chatPublishStage === 'failed' && !mapped.publishRetrying) ||
      snapshot.gpsStage === 'signal_unavailable');

  const isPublishing =
    shouldUpdate &&
    hasRemainingUnpaused &&
    !(snapshot.chatStoppedByUser && snapshot.chatSessionCount === 0) &&
    snapshot.gpsStage !== 'permission_denied' &&
    !terminalServiceStopped;

  return {
    shouldUpdate,
    gpsStage: mapped.gpsStage,
    gpsError: mapped.gpsError,
    publishStage: mapped.publishStage,
    publishError: mapped.publishError,
    publishRetrying: mapped.publishRetrying,
    isPublishing,
  };
}

export function deriveNotificationStoppedChatSessionIds(
  snapshot: Pick<WaylineLiveShareStatusSnapshot, 'chatStoppedByUser' | 'chatStoppedSessionIds'> | null | undefined,
  activeSessionIds?: readonly string[]
): string[] {
  if (!snapshot?.chatStoppedByUser) return [];
  const rawIds = (snapshot.chatStoppedSessionIds ?? [])
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
  if (rawIds.length === 0) return [];
  if (!activeSessionIds) {
    return [...new Set(rawIds)].sort();
  }
  const activeSet = new Set(activeSessionIds);
  return [...new Set(rawIds.filter((id) => activeSet.has(id)))].sort();
}

function normalizeSortedIds(ids: readonly string[]): string[] {
  return [...new Set(ids.map((id) => id.trim()).filter((id) => id.length > 0))].sort();
}

function areIdSetsEqual(a: readonly string[], b: readonly string[]): boolean {
  const normA = normalizeSortedIds(a);
  const normB = normalizeSortedIds(b);
  if (normA.length !== normB.length) return false;
  for (let i = 0; i < normA.length; i += 1) {
    if (normA[i] !== normB[i]) return false;
  }
  return true;
}

export function shouldStartNativeChatLiveShare(params: {
  sessionIds: readonly string[];
  permissionGranted: boolean;
  locationServicesEnabled: boolean;
  snapshot: WaylineLiveShareStatusSnapshot | null;
  previouslyBlocked: boolean;
  syncedSessionIds?: readonly string[] | null;
}): boolean {
  const {
    sessionIds,
    permissionGranted,
    locationServicesEnabled,
    snapshot,
    previouslyBlocked,
    syncedSessionIds,
  } = params;
  if (!permissionGranted || sessionIds.length === 0) {
    return false;
  }
  if (!snapshot) {
    return true;
  }
  if (previouslyBlocked) {
    return true;
  }
  if (snapshot.chatSessionCount !== sessionIds.length) {
    return true;
  }
  if (Array.isArray(snapshot.activeChatSessionIds)) {
    if (!areIdSetsEqual(sessionIds, snapshot.activeChatSessionIds)) {
      return true;
    }
  } else if (syncedSessionIds && syncedSessionIds.length > 0) {
    if (!areIdSetsEqual(sessionIds, syncedSessionIds)) {
      return true;
    }
  }
  if (
    snapshot.gpsStage === 'permission_denied' ||
    snapshot.gpsStage === 'idle' ||
    (snapshot.gpsStage === 'signal_unavailable' && snapshot.chatSessionCount === 0)
  ) {
    return true;
  }
  if (locationServicesEnabled && snapshot.gpsStage === 'location_services_disabled') {
    return true;
  }
  return false;
}

export function shouldStartNativeFamilyLiveShare(params: {
  hasActiveFamilyShare: boolean;
  permissionGranted: boolean;
  locationServicesEnabled: boolean;
  snapshot: WaylineLiveShareStatusSnapshot | null;
  previouslyBlocked: boolean;
}): boolean {
  const {
    hasActiveFamilyShare,
    permissionGranted,
    locationServicesEnabled,
    snapshot,
    previouslyBlocked,
  } = params;
  if (!hasActiveFamilyShare || !permissionGranted) {
    return false;
  }
  if (!snapshot) {
    return true;
  }
  if (previouslyBlocked) {
    return true;
  }
  if (!snapshot.familyEnabled) {
    return true;
  }
  if (snapshot.gpsStage === 'permission_denied' || snapshot.gpsStage === 'idle') {
    return true;
  }
  if (locationServicesEnabled && snapshot.gpsStage === 'location_services_disabled') {
    return true;
  }
  return false;
}

export function mapNativeStartErrorToChatState(error: unknown): {
  isPublishing: false;
  permissionStatusUpdate?: GpsPermissionStatus;
  gpsStage: SharedLocationGpsStage;
  gpsError: SharedLocationStageError | null;
  publishStage: SharedLocationPublishStage;
  publishError: SharedLocationStageError | null;
  publishRetrying: false;
} {
  const gps = normalizeWaylineError(error);
  if (gps.code === 'PERMISSION_DENIED' || gps.nativeCode === 'PERMISSION_MISSING') {
    return {
      isPublishing: false,
      permissionStatusUpdate: 'denied',
      gpsStage: 'permission_denied',
      gpsError: {
        message: 'Location permission is blocked. Allow location access in Android settings to share your position.',
        diagnosticTag: 'gps · PERMISSION_DENIED',
      },
      publishStage: 'failed',
      publishError: null,
      publishRetrying: false,
    };
  }
  if (gps.nativeCode === 'FOREGROUND_START_NOT_ALLOWED') {
    return {
      isPublishing: false,
      gpsStage: 'idle',
      gpsError: null,
      publishStage: 'failed',
      publishError: {
        message: gps.message || 'Open the app in the foreground to start background live location sharing.',
        diagnosticTag: 'native · FOREGROUND_START_NOT_ALLOWED',
      },
      publishRetrying: false,
    };
  }
  return {
    isPublishing: false,
    gpsStage: 'signal_unavailable',
    gpsError: null,
    publishStage: 'failed',
    publishError: {
      message: gps.message || 'Could not start native background location sharing.',
      diagnosticTag: gps.nativeCode ? `native · ${gps.nativeCode}` : 'native · start',
    },
    publishRetrying: false,
  };
}

export function mapNativeStartErrorToFamilyState(
  error: unknown,
  fallbackMessage: string
): {
  isPublishing: false;
  permissionStatusUpdate?: GpsPermissionStatus;
  publisherGpsStage: FamilyPublisherGpsStage;
  publisherError: string;
  publisherRetrying: false;
} {
  const gps = normalizeWaylineError(error);
  if (gps.code === 'PERMISSION_DENIED' || gps.nativeCode === 'PERMISSION_MISSING') {
    return {
      isPublishing: false,
      permissionStatusUpdate: 'denied',
      publisherGpsStage: 'permission_denied',
      publisherError: 'Location permission is needed to update your Family location.',
      publisherRetrying: false,
    };
  }
  if (gps.nativeCode === 'FOREGROUND_START_NOT_ALLOWED') {
    return {
      isPublishing: false,
      publisherGpsStage: 'idle',
      publisherError:
        gps.message || 'Open the app in the foreground to start Family live location updates.',
      publisherRetrying: false,
    };
  }
  return {
    isPublishing: false,
    publisherGpsStage: 'signal_unavailable',
    publisherError: fallbackMessage,
    publisherRetrying: false,
  };
}

export async function applyNativeRotatedCredentialsToSupabase(params: {
  client: NativeShareSupabaseClientLike;
  credentials: { accessToken: string; refreshToken: string };
  requireActiveSession?: boolean;
  expectedUserId?: string | null;
  plugin?: Partial<Pick<WaylineTrackingPluginInterface, 'clearLiveSharingAuth'>>;
}): Promise<boolean> {
  const {
    client,
    credentials,
    requireActiveSession = true,
    expectedUserId,
    plugin,
  } = params;
  if (!credentials.accessToken || !credentials.refreshToken) return false;
  const { data } = await client.auth.getSession();
  if (requireActiveSession && !data.session?.access_token) {
    return false;
  }

  const incomingSub = extractJwtClaims(credentials.accessToken)?.subject ?? null;
  const sessionSub = extractJwtClaims(data.session?.access_token)?.subject ?? null;
  const activeSubject = expectedUserId?.trim() || sessionSub;
  if (activeSubject && incomingSub && activeSubject !== incomingSub) {
    await plugin?.clearLiveSharingAuth?.().catch(() => undefined);
    return false;
  }

  if (
    !shouldAcceptIncomingJwt(data.session?.access_token, credentials.accessToken, {
      rejectDifferentUser: true,
    })
  ) {
    return false;
  }
  const res = await client.auth.setSession({
    access_token: credentials.accessToken,
    refresh_token: credentials.refreshToken,
  });
  return !res.error;
}

export async function syncNativeCredentialsToSupabase(params: {
  client: NativeShareSupabaseClientLike;
  plugin: Pick<WaylineTrackingPluginInterface, 'getLiveSharingCredentials'> &
    Partial<Pick<WaylineTrackingPluginInterface, 'clearLiveSharingAuth'>>;
  requireActiveSession?: boolean;
  expectedUserId?: string | null;
}): Promise<boolean> {
  const nativeCredentials = await params.plugin
    .getLiveSharingCredentials()
    .catch((): { available: boolean; accessToken?: string; refreshToken?: string } => ({
      available: false,
    }));
  if (
    !nativeCredentials.available ||
    !nativeCredentials.accessToken ||
    !nativeCredentials.refreshToken
  ) {
    return false;
  }
  return applyNativeRotatedCredentialsToSupabase({
    client: params.client,
    credentials: {
      accessToken: nativeCredentials.accessToken,
      refreshToken: nativeCredentials.refreshToken,
    },
    requireActiveSession: params.requireActiveSession,
    expectedUserId: params.expectedUserId,
    plugin: params.plugin,
  });
}

export async function syncSupabaseAuthEventToNative(params: {
  event: AuthChangeEvent;
  session: Session | null;
  plugin: Pick<WaylineTrackingPluginInterface, 'updateLiveSharingAuth' | 'clearLiveSharingAuth'>;
  supabaseUrl?: string | null;
  publishableKey?: string | null;
  previousUserId?: string | null;
  expectedUserId?: string | null;
  isSigningOut?: boolean;
}): Promise<void> {
  const {
    event,
    session,
    plugin,
    supabaseUrl,
    publishableKey,
    previousUserId,
    expectedUserId,
    isSigningOut = false,
  } = params;

  if (isSigningOut || event === 'SIGNED_OUT' || !session) {
    await plugin.clearLiveSharingAuth().catch(() => undefined);
    return;
  }

  const sessionUserId =
    session.user?.id?.trim() || extractJwtClaims(session.access_token)?.subject || null;

  // Reject delayed callbacks belonging to an earlier user when another account is active.
  if (expectedUserId && sessionUserId && expectedUserId !== sessionUserId) {
    return;
  }

  // Account switch in-place: immediately purge previous user's Keystore targets and stop service.
  if (previousUserId && sessionUserId && previousUserId !== sessionUserId) {
    await plugin.clearLiveSharingAuth().catch(() => undefined);
    return;
  }

  if (
    (event === 'TOKEN_REFRESHED' || event === 'SIGNED_IN') &&
    session.access_token &&
    session.refresh_token
  ) {
    await plugin
      .updateLiveSharingAuth({
        accessToken: session.access_token,
        refreshToken: session.refresh_token,
        supabaseUrl: supabaseUrl?.trim() || undefined,
        publishableKey: publishableKey?.trim() || undefined,
      })
      .catch(() => undefined);
  }
}
