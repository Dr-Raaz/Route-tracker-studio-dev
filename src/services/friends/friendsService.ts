import type { SupabaseClient } from '@supabase/supabase-js';
import type { AuthState } from '../auth/authState';
import type { Database } from '../supabase/database.types';
import { validateUsername } from '../../utils/username';
import { requestPushNotification } from '../notifications/pushNotificationService';

export type FriendRelationshipStatus =
  | 'self'
  | 'friends'
  | 'outgoing_pending'
  | 'incoming_pending'
  | 'none';

export type FriendRequestDirection = 'incoming' | 'outgoing';
export type FriendRequestDecision = 'accept' | 'decline' | 'cancel';
export type SendFriendRequestOutcome = 'created' | 'already_pending' | 'crossed_incoming';

export interface UsernameLookupResult {
  userId: string;
  username: string;
  displayName: string | null;
  relationshipStatus: FriendRelationshipStatus;
  pendingRequestId: string | null;
}

export interface FriendRequestItem {
  requestId: string;
  direction: FriendRequestDirection;
  peerUserId: string;
  peerUsername: string;
  peerDisplayName: string | null;
  status: 'pending';
  createdAt: string;
}

export interface FriendListItem {
  friendshipId: string;
  friendUserId: string;
  username: string;
  displayName: string | null;
  createdAt: string;
}

export interface SendFriendRequestResult {
  requestId: string;
  outcome: SendFriendRequestOutcome;
  status: 'pending' | 'accepted' | 'declined' | 'canceled';
  senderId: string;
  recipientId: string;
  createdAt: string;
}

export interface RespondFriendRequestResult {
  id: string;
  status: 'accepted' | 'declined' | 'canceled';
  friendshipId: string | null;
  respondedAt: string;
}

export class UserFacingFriendsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserFacingFriendsError';
  }
}

export function canUseFriends(auth: AuthState): boolean {
  return auth.phase === 'authenticated' && Boolean(auth.userId) && Boolean(auth.profile);
}

function safeCodeToken(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed === 'unspecified_code' || trimmed === 'unspecified_error') return undefined;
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
  if (!error || typeof error !== 'object' || typeof status !== 'number') return error;
  const record = error as Record<string, unknown>;
  if (typeof record.status === 'number') return error;
  return Object.assign(new Error('Friends RPC error'), {
    code: record.code,
    details: record.details,
    status,
  });
}

export function toUserFacingFriendsError(error: unknown): string {
  if (error instanceof UserFacingFriendsError) return error.message;

  const { code, status } = safeErrorMetadata(error);
  const normalizedCode = code?.toUpperCase() ?? '';

  if (normalizedCode === 'P0429' || status === 429) {
    return 'Too many username searches. Please wait a minute and try again.';
  }
  if (normalizedCode === '23514') {
    return 'Use 3 to 24 letters, numbers, or underscores. Usernames are not case-sensitive.';
  }
  if (normalizedCode === '22023') {
    return 'That friend action could not be completed with the selected user.';
  }
  if (normalizedCode === 'P0002') {
    return 'That user or friend request could not be found.';
  }
  if (normalizedCode === 'P0001') {
    return 'This friend request or relationship changed before your action completed. Refresh and try again.';
  }
  if (normalizedCode === '42501' || status === 403) {
    return 'Sign in with a verified email and completed profile before managing friends.';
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
    return 'Friends service setup is incomplete on the server. Apply the Friends database migration and try again.';
  }

  const message = error instanceof Error ? error.message : '';
  if (error instanceof TypeError || /fetch|load failed|network|connection/i.test(message)) {
    return 'Could not reach the friends service. Check your connection and try again.';
  }

  return 'The friends request could not be completed. Please try again.';
}

export function partitionFriendRequests(requests: readonly FriendRequestItem[]): {
  incoming: FriendRequestItem[];
  outgoing: FriendRequestItem[];
} {
  const incoming: FriendRequestItem[] = [];
  const outgoing: FriendRequestItem[] = [];
  for (const item of requests) {
    if (item.direction === 'incoming') {
      incoming.push(item);
    } else {
      outgoing.push(item);
    }
  }
  return { incoming, outgoing };
}

export async function lookupProfileByUsername(
  client: SupabaseClient<Database>,
  candidateUsername: string
): Promise<UsernameLookupResult | null> {
  const validation = validateUsername(candidateUsername);
  if (!validation.valid) {
    throw new UserFacingFriendsError(
      validation.error ?? 'Use 3 to 24 letters, numbers, or underscores. Usernames are not case-sensitive.'
    );
  }

  const { data, error, status } = await client.rpc('lookup_profile_by_username', {
    candidate_username: validation.normalized,
  });
  if (error) {
    throw withStatus(error, status);
  }

  const row = Array.isArray(data) ? data[0] : null;
  if (!row) return null;

  return {
    userId: row.user_id,
    username: row.username,
    displayName: row.display_name ?? null,
    relationshipStatus: row.relationship_status,
    pendingRequestId: row.pending_request_id ?? null,
  };
}

export async function sendFriendRequest(
  client: SupabaseClient<Database>,
  targetUserId: string
): Promise<SendFriendRequestResult> {
  if (!targetUserId.trim()) {
    throw new UserFacingFriendsError('Select a valid user before sending a friend request.');
  }

  const { data, error, status } = await client.rpc('send_friend_request', {
    target_user_id: targetUserId,
  });
  if (error) {
    const code = safeErrorMetadata(error).code?.toUpperCase();
    if (code === 'P0001') {
      throw new UserFacingFriendsError('You are already friends with this user.');
    }
    if (code === '22023') {
      throw new UserFacingFriendsError('You cannot send a friend request to yourself.');
    }
    throw withStatus(error, status);
  }

  const row = Array.isArray(data) ? data[0] : null;
  if (!row) {
    throw new UserFacingFriendsError('The friend request response was incomplete. Refresh and try again.');
  }

  if (row.outcome === 'created' && row.status === 'pending') {
    await requestPushNotification(client, { kind: 'friend_request', request_id: row.request_id });
  }

  return {
    requestId: row.request_id,
    outcome: row.outcome,
    status: row.status,
    senderId: row.sender_id,
    recipientId: row.recipient_id,
    createdAt: row.created_at,
  };
}

export async function respondFriendRequest(
  client: SupabaseClient<Database>,
  requestId: string,
  decision: FriendRequestDecision
): Promise<RespondFriendRequestResult> {
  if (!requestId.trim()) {
    throw new UserFacingFriendsError('Select a valid friend request first.');
  }

  const { data, error, status } = await client.rpc('respond_friend_request', {
    request_id: requestId,
    decision,
  });
  if (error) {
    const code = safeErrorMetadata(error).code?.toUpperCase();
    if (code === 'P0001') {
      throw new UserFacingFriendsError('This friend request is no longer pending.');
    }
    if (code === '42501') {
      throw new UserFacingFriendsError(
        decision === 'cancel'
          ? 'Only the sender can cancel an outgoing friend request.'
          : 'Only the recipient can accept or decline this friend request.'
      );
    }
    throw withStatus(error, status);
  }

  const row = Array.isArray(data) ? data[0] : null;
  if (!row) {
    throw new UserFacingFriendsError('The friend request response was incomplete. Refresh and try again.');
  }

  return {
    id: row.id,
    status: row.status,
    friendshipId: row.friendship_id ?? null,
    respondedAt: row.responded_at,
  };
}

export async function listFriendRequests(
  client: SupabaseClient<Database>
): Promise<FriendRequestItem[]> {
  const { data, error, status } = await client.rpc('list_friend_requests');
  if (error) {
    throw withStatus(error, status);
  }

  return (data ?? []).map((row) => ({
    requestId: row.request_id,
    direction: row.direction,
    peerUserId: row.peer_user_id,
    peerUsername: row.peer_username,
    peerDisplayName: row.peer_display_name ?? null,
    status: row.status,
    createdAt: row.created_at,
  }));
}

export async function listFriends(
  client: SupabaseClient<Database>
): Promise<FriendListItem[]> {
  const { data, error, status } = await client.rpc('list_friends');
  if (error) {
    throw withStatus(error, status);
  }

  return (data ?? []).map((row) => ({
    friendshipId: row.friendship_id,
    friendUserId: row.friend_user_id,
    username: row.username,
    displayName: row.display_name ?? null,
    createdAt: row.created_at,
  }));
}

export async function removeFriend(
  client: SupabaseClient<Database>,
  targetUserId: string
): Promise<boolean> {
  if (!targetUserId.trim()) {
    throw new UserFacingFriendsError('Select a valid friend before removing.');
  }

  const { data, error, status } = await client.rpc('remove_friend', {
    target_user_id: targetUserId,
  });
  if (error) {
    throw withStatus(error, status);
  }

  return Boolean(data);
}
