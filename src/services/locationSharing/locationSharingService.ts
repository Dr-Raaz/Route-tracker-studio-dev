import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../supabase/database.types';
import { requestPushNotification } from '../notifications/pushNotificationService';

export type LocationShareStatus =
  | 'pending'
  | 'active'
  | 'ended'
  | 'expired'
  | 'declined'
  | 'canceled';

export type RequestLocationShareOutcome =
  | 'created'
  | 'already_pending'
  | 'already_active'
  | 'crossed_incoming';

export interface LocationShareSession {
  sessionId: string;
  peerUserId: string;
  peerUsername: string;
  peerDisplayName: string | null;
  isFriend: boolean;
  requesterId: string;
  recipientId: string;
  status: LocationShareStatus;
  requestedAt: string;
  acceptedAt: string | null;
  expiresAt: string;
  endedAt: string | null;
  endedBy: string | null;
  canAccept: boolean;
  canDecline: boolean;
  isActive: boolean;
}

export interface RequestLocationShareResult {
  sessionId: string;
  outcome: RequestLocationShareOutcome;
  status: 'pending' | 'active';
  requesterId: string;
  recipientId: string;
  requestedAt: string;
  acceptedAt: string | null;
  expiresAt: string;
}

export interface AcceptLocationShareResult {
  id: string;
  status: 'active';
  requesterId: string;
  recipientId: string;
  acceptedAt: string;
  expiresAt: string;
}

export interface DeclineLocationShareResult {
  id: string;
  status: 'declined';
  endedAt: string;
  endedBy: string | null;
}

export interface EndLocationShareResult {
  id: string;
  status: 'ended' | 'canceled' | 'declined';
  endedAt: string;
  endedBy: string | null;
}

export type LocationSharingOperation =
  | 'get_location_share_sessions'
  | 'request_location_share'
  | 'accept_location_share'
  | 'decline_location_share'
  | 'end_location_share'
  | 'set_location_share_paused'
  | 'get_location_share_pause_states'
  | 'publish_live_location'
  | 'get_live_locations';

export type LocationSharingErrorCategory =
  | 'network'
  | 'timeout'
  | 'auth'
  | 'permission'
  | 'migration_missing'
  | 'server_sql_bug'
  | 'validation'
  | 'paused'
  | 'session_inactive'
  | 'not_found'
  | 'server_unavailable'
  | 'unknown';

export interface LocationSharingErrorDiagnostics {
  operation?: LocationSharingOperation;
  code?: string;
  status?: number;
  category: LocationSharingErrorCategory;
  userMessage: string;
  diagnosticTag: string | null;
}

export class UserFacingLocationSharingError extends Error {
  readonly operation?: LocationSharingOperation;

  constructor(message: string, operation?: LocationSharingOperation) {
    super(message);
    this.name = 'UserFacingLocationSharingError';
    this.operation = operation;
  }
}

export class LocationSharingRpcError extends Error {
  readonly operation: LocationSharingOperation;
  readonly code?: string;
  readonly status?: number;
  readonly isNetworkError: boolean;
  readonly isTimeout: boolean;

  constructor(
    operation: LocationSharingOperation,
    options: {
      code?: string;
      status?: number;
      isNetworkError?: boolean;
      isTimeout?: boolean;
    } = {}
  ) {
    super(`Location sharing RPC error (${operation})`);
    this.name = 'LocationSharingRpcError';
    this.operation = operation;
    this.code = options.code;
    this.status = options.status;
    this.isNetworkError = Boolean(options.isNetworkError);
    this.isTimeout = Boolean(options.isTimeout);
  }
}

function safeCodeToken(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed === 'unspecified_code' || trimmed === 'unspecified_error') {
    return undefined;
  }
  return /^[a-z0-9_-]{1,64}$/i.test(trimmed) ? trimmed : undefined;
}

function isLikelyNetworkError(error: unknown, status?: number): boolean {
  if (error instanceof LocationSharingRpcError) return error.isNetworkError;
  if (error instanceof TypeError) return true;
  if (status === 0) return true;
  if (!error || typeof error !== 'object') return false;
  const record = error as Record<string, unknown>;
  const name = typeof record.name === 'string' ? record.name : '';
  const message = typeof record.message === 'string' ? record.message : '';
  const details = typeof record.details === 'string' ? record.details : '';
  if (name === 'FetchError') return true;
  return /failed to fetch|fetcherror|load failed|networkerror|network request failed|connection refused|internet disconnected|err_name_not_resolved|econnrefused|enotfound/i.test(
    `${message} ${details}`
  );
}

function isLikelyTimeoutError(error: unknown, status?: number): boolean {
  if (error instanceof LocationSharingRpcError) return error.isTimeout;
  if (status === 408 || status === 504) return true;
  if (!error || typeof error !== 'object') return false;
  const record = error as Record<string, unknown>;
  const name = typeof record.name === 'string' ? record.name : '';
  const message = typeof record.message === 'string' ? record.message : '';
  const details = typeof record.details === 'string' ? record.details : '';
  if (name === 'AbortError' || name === 'TimeoutError') return true;
  return /timed out|timeout|statement timeout/i.test(`${message} ${details}`);
}

function safeErrorMetadata(error: unknown): {
  operation?: LocationSharingOperation;
  code?: string;
  status?: number;
  isNetworkError: boolean;
  isTimeout: boolean;
} {
  if (!error || typeof error !== 'object') {
    return { isNetworkError: false, isTimeout: false };
  }

  const record = error as Record<string, unknown>;
  const operation =
    typeof record.operation === 'string'
      ? (record.operation as LocationSharingOperation)
      : undefined;
  let code = safeCodeToken(record.code);
  if (!code && record.details && typeof record.details === 'object') {
    const details = record.details as Record<string, unknown>;
    code = safeCodeToken(details.code) ?? safeCodeToken(details.error);
  }
  const status = typeof record.status === 'number' ? record.status : undefined;
  const isTimeout = isLikelyTimeoutError(error, status);
  const isNetworkError = !isTimeout && isLikelyNetworkError(error, status);
  return { operation, code, status, isNetworkError, isTimeout };
}

function toRpcError(
  operation: LocationSharingOperation,
  error: unknown,
  status?: number
): LocationSharingRpcError {
  const metadata = safeErrorMetadata(error);
  const resolvedStatus =
    typeof metadata.status === 'number'
      ? metadata.status
      : typeof status === 'number'
        ? status
        : undefined;
  return new LocationSharingRpcError(operation, {
    code: metadata.code,
    status: resolvedStatus,
    isTimeout: metadata.isTimeout || isLikelyTimeoutError(error, resolvedStatus),
    isNetworkError:
      metadata.isNetworkError ||
      (!metadata.isTimeout && isLikelyNetworkError(error, resolvedStatus)),
  });
}

function formatDiagnosticTag(params: {
  operation?: LocationSharingOperation;
  code?: string;
  status?: number;
  category: LocationSharingErrorCategory;
}): string | null {
  const parts: string[] = [];
  if (params.operation) parts.push(params.operation);
  if (params.code) parts.push(params.code.toUpperCase());
  else if (typeof params.status === 'number' && params.status > 0) {
    parts.push(`HTTP ${params.status}`);
  } else if (params.category !== 'unknown') {
    parts.push(params.category);
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

export function getLocationSharingErrorDiagnostics(
  error: unknown,
  fallbackOperation?: LocationSharingOperation
): LocationSharingErrorDiagnostics {
  if (error instanceof UserFacingLocationSharingError) {
    const operation = error.operation ?? fallbackOperation;
    return {
      operation,
      category: 'validation',
      userMessage: error.message,
      diagnosticTag: operation ? `${operation} · client` : null,
    };
  }

  const metadata = safeErrorMetadata(error);
  const operation = metadata.operation ?? fallbackOperation;
  const normalizedCode = metadata.code?.toUpperCase() ?? '';
  const status = metadata.status;

  let category: LocationSharingErrorCategory = 'unknown';
  let userMessage = 'Could not update location sharing right now. Please try again.';

  if (['42702', '42703', '42601', '42804', '22P02', 'PGRST204'].includes(normalizedCode)) {
    category = 'server_sql_bug';
    userMessage =
      'Location sharing hit a server database function error. Apply the latest Supabase migration and try again.';
  } else if (normalizedCode === '55000') {
    category = 'paused';
    userMessage =
      'Location sharing is paused on the server for your account. Tap Continue to resume sharing.';
  } else if (normalizedCode === '23514') {
    category = 'validation';
    userMessage =
      'The location measurement failed server validation. Waiting for a valid GPS fix.';
  } else if (normalizedCode === '22023') {
    category = 'validation';
    userMessage =
      operation === 'publish_live_location'
        ? 'Your device clock appears ahead of server time or sent an invalid timestamp. Check automatic date and time.'
        : 'That location-sharing action could not be completed for the selected friend.';
  } else if (normalizedCode === 'P0002') {
    category = 'not_found';
    userMessage = 'That location-sharing request could not be found.';
  } else if (normalizedCode === 'P0001') {
    category = 'session_inactive';
    userMessage =
      'This location-sharing request is no longer pending or has expired. Refresh and try again.';
  } else if (normalizedCode === '42501' || status === 403) {
    category = 'permission';
    userMessage =
      operation === 'publish_live_location'
        ? 'Location update was rejected for this session. Confirm sharing is active and device time matches server time.'
        : 'Location sharing is only allowed between active friends or Family members with verified accounts.';
  } else if (
    status === 401 ||
    ['SESSION_EXPIRED', 'REFRESH_TOKEN_NOT_FOUND', 'REFRESH_TOKEN_ALREADY_USED', 'BAD_JWT', 'PGRST301'].includes(
      normalizedCode
    )
  ) {
    category = 'auth';
    userMessage = 'Your session has expired. Sign in again to continue.';
  } else if (
    ['PGRST202', 'PGRST205', '42883', '42P01', '3F000'].includes(normalizedCode) ||
    status === 404
  ) {
    category = 'migration_missing';
    userMessage =
      'Location sharing setup is incomplete on the server. Apply the database migration and try again.';
  } else if (metadata.isTimeout || normalizedCode === '57014') {
    category = 'timeout';
    userMessage =
      'Location-sharing request timed out. Check your connection and try again.';
  } else if (metadata.isNetworkError) {
    category = 'network';
    userMessage =
      'Could not reach the location-sharing service. Check your connection and try again.';
  } else if (
    (typeof status === 'number' && status >= 500) ||
    normalizedCode.startsWith('08') ||
    normalizedCode.startsWith('53')
  ) {
    category = 'server_unavailable';
    userMessage =
      'The location-sharing server returned an internal error. Please try again shortly.';
  }

  return {
    operation,
    code: metadata.code,
    status,
    category,
    userMessage,
    diagnosticTag: formatDiagnosticTag({
      operation,
      code: metadata.code,
      status,
      category,
    }),
  };
}

export function toUserFacingLocationSharingError(error: unknown): string {
  return getLocationSharingErrorDiagnostics(error).userMessage;
}

export async function getLocationShareSessions(
  client: SupabaseClient<Database>
): Promise<LocationShareSession[]> {
  const { data, error, status } = await client.rpc('get_location_share_sessions');
  if (error) {
    throw toRpcError('get_location_share_sessions', error, status);
  }

  return (data ?? []).map((row) => ({
    sessionId: row.session_id,
    peerUserId: row.peer_user_id,
    peerUsername: row.peer_username,
    peerDisplayName: row.peer_display_name ?? null,
    isFriend: Boolean(row.is_friend),
    requesterId: row.requester_id,
    recipientId: row.recipient_id,
    status: row.status,
    requestedAt: row.requested_at,
    acceptedAt: row.accepted_at ?? null,
    expiresAt: row.expires_at,
    endedAt: row.ended_at ?? null,
    endedBy: row.ended_by ?? null,
    canAccept: Boolean(row.can_accept),
    canDecline: Boolean(row.can_decline),
    isActive: Boolean(row.is_active),
  }));
}

export async function requestLocationShare(
  client: SupabaseClient<Database>,
  targetUserId: string
): Promise<RequestLocationShareResult> {
  if (!targetUserId.trim()) {
    throw new UserFacingLocationSharingError(
      'Select an active friend before requesting location sharing.',
      'request_location_share'
    );
  }

  const { data, error, status } = await client.rpc('request_location_share', {
    target_user_id: targetUserId,
  });
  if (error) {
    if (safeErrorMetadata(error).code?.toUpperCase() === '42501') {
      throw new UserFacingLocationSharingError(
        'Location sharing can only be requested with active friends.',
        'request_location_share'
      );
    }
    throw toRpcError('request_location_share', error, status);
  }

  const row = Array.isArray(data) ? data[0] : null;
  if (!row) {
    throw new UserFacingLocationSharingError(
      'The location-sharing request confirmation was incomplete. Refresh and try again.',
      'request_location_share'
    );
  }

  if (row.outcome === 'created' && row.status === 'pending') {
    await requestPushNotification(client, { kind: 'location_request', session_id: row.session_id });
  }

  return {
    sessionId: row.session_id,
    outcome: row.outcome,
    status: row.status,
    requesterId: row.requester_id,
    recipientId: row.recipient_id,
    requestedAt: row.requested_at,
    acceptedAt: row.accepted_at ?? null,
    expiresAt: row.expires_at,
  };
}

export async function acceptLocationShare(
  client: SupabaseClient<Database>,
  sessionId: string
): Promise<AcceptLocationShareResult> {
  if (!sessionId.trim()) {
    throw new UserFacingLocationSharingError(
      'Select a valid location-sharing request first.',
      'accept_location_share'
    );
  }

  const { data, error, status } = await client.rpc('accept_location_share', {
    session_id: sessionId,
  });
  if (error) {
    if (safeErrorMetadata(error).code?.toUpperCase() === '42501') {
      throw new UserFacingLocationSharingError(
        'Only the recipient of an active friendship can accept this request.',
        'accept_location_share'
      );
    }
    throw toRpcError('accept_location_share', error, status);
  }

  const row = Array.isArray(data) ? data[0] : null;
  if (!row) {
    throw new UserFacingLocationSharingError(
      'The location-sharing acceptance confirmation was incomplete. Refresh and try again.',
      'accept_location_share'
    );
  }

  return {
    id: row.id,
    status: row.status,
    requesterId: row.requester_id,
    recipientId: row.recipient_id,
    acceptedAt: row.accepted_at,
    expiresAt: row.expires_at,
  };
}

export async function declineLocationShare(
  client: SupabaseClient<Database>,
  sessionId: string
): Promise<DeclineLocationShareResult> {
  if (!sessionId.trim()) {
    throw new UserFacingLocationSharingError(
      'Select a valid location-sharing request first.',
      'decline_location_share'
    );
  }

  const { data, error, status } = await client.rpc('decline_location_share', {
    session_id: sessionId,
  });
  if (error) {
    if (safeErrorMetadata(error).code?.toUpperCase() === '42501') {
      throw new UserFacingLocationSharingError(
        'Only the recipient can decline this location-sharing request.',
        'decline_location_share'
      );
    }
    throw toRpcError('decline_location_share', error, status);
  }

  const row = Array.isArray(data) ? data[0] : null;
  if (!row) {
    throw new UserFacingLocationSharingError(
      'The location-sharing decline confirmation was incomplete. Refresh and try again.',
      'decline_location_share'
    );
  }

  return {
    id: row.id,
    status: row.status,
    endedAt: row.ended_at,
    endedBy: row.ended_by ?? null,
  };
}

export async function endLocationShare(
  client: SupabaseClient<Database>,
  sessionId: string
): Promise<EndLocationShareResult> {
  if (!sessionId.trim()) {
    throw new UserFacingLocationSharingError(
      'Select an active location-sharing session first.',
      'end_location_share'
    );
  }

  const { data, error, status } = await client.rpc('end_location_share', {
    session_id: sessionId,
  });
  if (error) {
    if (safeErrorMetadata(error).code?.toUpperCase() === '42501') {
      throw new UserFacingLocationSharingError(
        'Only a participant in this location-sharing session can end it.',
        'end_location_share'
      );
    }
    throw toRpcError('end_location_share', error, status);
  }

  const row = Array.isArray(data) ? data[0] : null;
  if (!row) {
    throw new UserFacingLocationSharingError(
      'The location-sharing end confirmation was incomplete. Refresh and try again.',
      'end_location_share'
    );
  }

  return {
    id: row.id,
    status: row.status,
    endedAt: row.ended_at,
    endedBy: row.ended_by ?? null,
  };
}

export interface LocationSharePauseState { userId: string; isPaused: boolean; updatedAt: string; }

export async function setLocationSharePaused(client: SupabaseClient<Database>, sessionId: string, paused: boolean): Promise<void> {
  if (!sessionId.trim()) {
    throw new UserFacingLocationSharingError(
      'Select an active location-sharing session first.',
      'set_location_share_paused'
    );
  }
  const { error, status } = await client.rpc('set_location_share_paused', { session_id: sessionId, paused });
  if (error) throw toRpcError('set_location_share_paused', error, status);
}

export async function getLocationSharePauseStates(client: SupabaseClient<Database>, sessionId: string): Promise<LocationSharePauseState[]> {
  if (!sessionId.trim()) {
    throw new UserFacingLocationSharingError(
      'Select an active location-sharing session first.',
      'get_location_share_pause_states'
    );
  }
  const { data, error, status } = await client.rpc('get_location_share_pause_states', { session_id: sessionId });
  if (error) throw toRpcError('get_location_share_pause_states', error, status);
  return (data ?? []).map((row) => ({ userId: row.user_id, isPaused: row.is_paused, updatedAt: row.updated_at }));
}

export interface LiveLocation {
  userId: string;
  latitude: number;
  longitude: number;
  accuracyMeters: number | null;
  heading: number | null;
  speedMetersPerSecond: number | null;
  capturedAt: string;
  updatedAt: string;
}

export async function publishLiveLocation(
  client: SupabaseClient<Database>,
  sessionId: string,
  position: {
    latitude: number;
    longitude: number;
    accuracy?: number | null;
    heading?: number | null;
    speed?: number | null;
    capturedAt: string;
  }
): Promise<void> {
  if (!sessionId.trim()) {
    throw new UserFacingLocationSharingError(
      'Select an active location-sharing session first.',
      'publish_live_location'
    );
  }
  const { error, status } = await client.rpc('publish_live_location', {
    session_id: sessionId,
    latitude: position.latitude,
    longitude: position.longitude,
    accuracy_m: position.accuracy ?? null,
    heading: position.heading ?? null,
    speed: position.speed ?? null,
    captured_at: position.capturedAt,
  });
  if (error) throw toRpcError('publish_live_location', error, status);
}

export async function getLiveLocations(
  client: SupabaseClient<Database>,
  sessionId: string
): Promise<LiveLocation[]> {
  if (!sessionId.trim()) {
    throw new UserFacingLocationSharingError(
      'Select an active location-sharing session first.',
      'get_live_locations'
    );
  }
  const { data, error, status } = await client.rpc('get_live_locations', {
    session_id: sessionId,
  });
  if (error) throw toRpcError('get_live_locations', error, status);
  return (data ?? []).map((row) => ({
    userId: row.user_id,
    latitude: row.latitude,
    longitude: row.longitude,
    accuracyMeters: row.accuracy_m,
    heading: row.heading,
    speedMetersPerSecond: row.speed,
    capturedAt: row.captured_at,
    updatedAt: row.updated_at,
  }));
}
