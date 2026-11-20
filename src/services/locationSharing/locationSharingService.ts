import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../supabase/database.types';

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

export class UserFacingLocationSharingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserFacingLocationSharingError';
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

function safeErrorMetadata(error: unknown): { code?: string; status?: number } {
  if (!error || typeof error !== 'object') return {};

  const record = error as Record<string, unknown>;
  let code = safeCodeToken(record.code);
  if (!code && record.details && typeof record.details === 'object') {
    const details = record.details as Record<string, unknown>;
    code = safeCodeToken(details.code) ?? safeCodeToken(details.error);
  }
  const status = typeof record.status === 'number' ? record.status : undefined;
  return { code, status };
}

function withStatus(error: unknown, status?: number): unknown {
  if (!error || typeof error !== 'object') return new Error('Location sharing RPC error');
  const record = error as Record<string, unknown>;
  return Object.assign(new Error('Location sharing RPC error'), {
    code: record.code,
    details: record.details,
    status: typeof record.status === 'number' ? record.status : status,
  });
}

export function toUserFacingLocationSharingError(error: unknown): string {
  if (error instanceof UserFacingLocationSharingError) {
    return error.message;
  }

  const { code, status } = safeErrorMetadata(error);
  const normalizedCode = code?.toUpperCase() ?? '';

  if (normalizedCode === '22023') {
    return 'That location-sharing action could not be completed for the selected friend.';
  }
  if (normalizedCode === 'P0002') {
    return 'That location-sharing request could not be found.';
  }
  if (normalizedCode === 'P0001') {
    return 'This location-sharing request is no longer pending or has expired. Refresh and try again.';
  }
  if (normalizedCode === '42501' || status === 403) {
    return 'Location sharing is only allowed between active friends with verified accounts.';
  }
  if (
    status === 401 ||
    ['SESSION_EXPIRED', 'REFRESH_TOKEN_NOT_FOUND', 'REFRESH_TOKEN_ALREADY_USED', 'BAD_JWT', 'PGRST301'].includes(
      normalizedCode
    )
  ) {
    return 'Your session has expired. Sign in again to continue.';
  }
  if (['PGRST202', 'PGRST205', '42883', '42P01', '3F000'].includes(normalizedCode) || status === 404) {
    return 'Location sharing setup is incomplete on the server. Apply the database migration and try again.';
  }

  const message = error instanceof Error ? error.message : '';
  if (error instanceof TypeError || /fetch|load failed|network|connection/i.test(message)) {
    return 'Could not reach the location-sharing service. Check your connection and try again.';
  }

  return 'Could not update location sharing right now. Please try again.';
}

export async function getLocationShareSessions(
  client: SupabaseClient<Database>
): Promise<LocationShareSession[]> {
  const { data, error, status } = await client.rpc('get_location_share_sessions');
  if (error) {
    throw withStatus(error, status);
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
    throw new UserFacingLocationSharingError('Select an active friend before requesting location sharing.');
  }

  const { data, error, status } = await client.rpc('request_location_share', {
    target_user_id: targetUserId,
  });
  if (error) {
    if (safeErrorMetadata(error).code?.toUpperCase() === '42501') {
      throw new UserFacingLocationSharingError(
        'Location sharing can only be requested with active friends.'
      );
    }
    throw withStatus(error, status);
  }

  const row = Array.isArray(data) ? data[0] : null;
  if (!row) {
    throw new UserFacingLocationSharingError(
      'The location-sharing request confirmation was incomplete. Refresh and try again.'
    );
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
    throw new UserFacingLocationSharingError('Select a valid location-sharing request first.');
  }

  const { data, error, status } = await client.rpc('accept_location_share', {
    session_id: sessionId,
  });
  if (error) {
    if (safeErrorMetadata(error).code?.toUpperCase() === '42501') {
      throw new UserFacingLocationSharingError(
        'Only the recipient of an active friendship can accept this request.'
      );
    }
    throw withStatus(error, status);
  }

  const row = Array.isArray(data) ? data[0] : null;
  if (!row) {
    throw new UserFacingLocationSharingError(
      'The location-sharing acceptance confirmation was incomplete. Refresh and try again.'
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
    throw new UserFacingLocationSharingError('Select a valid location-sharing request first.');
  }

  const { data, error, status } = await client.rpc('decline_location_share', {
    session_id: sessionId,
  });
  if (error) {
    if (safeErrorMetadata(error).code?.toUpperCase() === '42501') {
      throw new UserFacingLocationSharingError(
        'Only the recipient can decline this location-sharing request.'
      );
    }
    throw withStatus(error, status);
  }

  const row = Array.isArray(data) ? data[0] : null;
  if (!row) {
    throw new UserFacingLocationSharingError(
      'The location-sharing decline confirmation was incomplete. Refresh and try again.'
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
    throw new UserFacingLocationSharingError('Select an active location-sharing session first.');
  }

  const { data, error, status } = await client.rpc('end_location_share', {
    session_id: sessionId,
  });
  if (error) {
    if (safeErrorMetadata(error).code?.toUpperCase() === '42501') {
      throw new UserFacingLocationSharingError(
        'Only a participant in this location-sharing session can end it.'
      );
    }
    throw withStatus(error, status);
  }

  const row = Array.isArray(data) ? data[0] : null;
  if (!row) {
    throw new UserFacingLocationSharingError(
      'The location-sharing end confirmation was incomplete. Refresh and try again.'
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
  const { error, status } = await client.rpc('set_location_share_paused', { session_id: sessionId, paused });
  if (error) throw withStatus(error, status);
}

export async function getLocationSharePauseStates(client: SupabaseClient<Database>, sessionId: string): Promise<LocationSharePauseState[]> {
  const { data, error, status } = await client.rpc('get_location_share_pause_states', { session_id: sessionId });
  if (error) throw withStatus(error, status);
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
  const { error, status } = await client.rpc('publish_live_location', {
    session_id: sessionId,
    latitude: position.latitude,
    longitude: position.longitude,
    accuracy_m: position.accuracy ?? null,
    heading: position.heading ?? null,
    speed: position.speed ?? null,
    captured_at: position.capturedAt,
  });
  if (error) throw withStatus(error, status);
}

export async function getLiveLocations(
  client: SupabaseClient<Database>,
  sessionId: string
): Promise<LiveLocation[]> {
  const { data, error, status } = await client.rpc('get_live_locations', {
    session_id: sessionId,
  });
  if (error) throw withStatus(error, status);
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
