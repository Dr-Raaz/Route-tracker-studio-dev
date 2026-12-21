import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../supabase/database.types';
import type {
  CreateGroupRideInput,
  GroupRideAlertItem,
  GroupRideEventItem,
  GroupRideFriendInvitationItem,
  GroupRideJoinRequestItem,
  GroupRideJoiningMethod,
  GroupRideParticipant,
  GroupRideParticipantRole,
  GroupRideReadinessStatus,
  GroupRideSafePreview,
  GroupRideSession,
  GroupRideTransportCategory,
  MyGroupRideInvitationItem,
  MyGroupRideRequestItem,
  SendGroupRideAlertInput,
} from '../../features/groupRide/groupRideTypes';
import { normalizeGroupUsername } from '../../features/groupRide/groupRideLogic';
import { normalizeGroupRideAlertRow } from '../../features/groupRide/groupRideAlertLogic';

export class UserFacingGroupRideError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserFacingGroupRideError';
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

function safeErrorMetadata(error: unknown): {
  code?: string;
  status?: number;
  message?: string;
} {
  if (!error || typeof error !== 'object') return {};
  const record = error as Record<string, unknown>;
  let code = safeCodeToken(record.code);
  if (!code && record.details && typeof record.details === 'object') {
    const details = record.details as Record<string, unknown>;
    code = safeCodeToken(details.code) ?? safeCodeToken(details.error);
  }
  const status = typeof record.status === 'number' ? record.status : undefined;
  const message = typeof record.message === 'string' ? record.message : undefined;
  return { code, status, message };
}

export function toUserFacingGroupRideError(error: unknown): string {
  if (error instanceof UserFacingGroupRideError) return error.message;
  const { code, status, message } = safeErrorMetadata(error);
  const normalizedCode = code?.toUpperCase();
  const normalizedMsg = message?.trim() ?? '';

  if (normalizedCode === '23505') {
    if (normalizedMsg && /username/i.test(normalizedMsg)) {
      return normalizedMsg;
    }
    return 'You are already an active participant in this Group Ride.';
  }
  if (normalizedCode === 'P0002') {
    if (normalizedMsg) return normalizedMsg;
    return 'That Group Ride could not be found.';
  }
  if (normalizedCode === 'P0001') {
    if (normalizedMsg) return normalizedMsg;
    return 'This Group Ride action is no longer valid for the current ride state.';
  }
  if (normalizedCode === '23514') {
    if (normalizedMsg) return normalizedMsg;
    return 'Check the entered Group Ride details and try again.';
  }
  if (normalizedCode === 'P0429' || status === 429) {
    if (normalizedMsg) return normalizedMsg;
    return 'Too many Group Ride attempts. Please wait a few minutes before trying again.';
  }
  if (normalizedCode === '42501' || status === 403) {
    if (/leader|friend|permission|verified/i.test(normalizedMsg)) {
      if (/verified chatrack account/i.test(normalizedMsg)) {
        return 'Sign in and complete your ChaTrack profile before using Group Ride.';
      }
      return normalizedMsg;
    }
    return 'You do not have permission for this Group Ride action.';
  }
  if (
    status === 401 ||
    normalizedCode === 'SESSION_EXPIRED' ||
    normalizedCode === 'BAD_JWT' ||
    normalizedCode === 'PGRST301'
  ) {
    return 'Your session has expired. Sign in again to continue.';
  }
  if (
    normalizedCode === 'PGRST202' ||
    normalizedCode === 'PGRST205' ||
    normalizedCode === '42883' ||
    normalizedCode === '42P01' ||
    status === 404
  ) {
    return 'Group Ride backend setup is incomplete on the server. Apply the latest Supabase migration and try again.';
  }
  if (status === 0 || (typeof status === 'number' && status >= 500)) {
    return 'Group Ride service is temporarily unavailable. Check your connection and try again.';
  }

  return 'Could not complete that Group Ride request right now. Please try again.';
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asTransportCategory(value: unknown): GroupRideTransportCategory {
  if (
    value === 'motorcycle' ||
    value === 'car' ||
    value === 'bicycle' ||
    value === 'walking'
  ) {
    return value;
  }
  return 'motorcycle';
}

function asParticipantRole(value: unknown): GroupRideParticipantRole {
  if (value === 'leader' || value === 'sweep' || value === 'rider') {
    return value;
  }
  return 'rider';
}

function asReadiness(value: unknown): GroupRideReadinessStatus {
  if (value === 'ready' || value === 'waiting') {
    return value;
  }
  return 'waiting';
}

function mapParticipantsJson(
  raw: unknown,
  currentUserId: string
): GroupRideParticipant[] {
  return asArray(raw)
    .map((entry): GroupRideParticipant | null => {
      if (!entry || typeof entry !== 'object') return null;
      const r = entry as Record<string, unknown>;
      const userId = typeof r.user_id === 'string' ? r.user_id : '';
      if (!userId) return null;
      const username = typeof r.username === 'string' ? r.username : null;
      const displayName =
        typeof r.display_name === 'string' && r.display_name.trim()
          ? r.display_name.trim()
          : username
            ? `@${username}`
            : 'Rider';
      return {
        userId,
        displayName,
        username,
        role: asParticipantRole(r.role),
        transportCategory: asTransportCategory(r.transport_category),
        readiness: asReadiness(r.readiness),
        isCurrentUser: userId === currentUserId,
        joinedAtIso: typeof r.joined_at === 'string' ? r.joined_at : undefined,
      };
    })
    .filter((item): item is GroupRideParticipant => item !== null);
}

function mapEventsJson(raw: unknown): GroupRideEventItem[] {
  return asArray(raw)
    .map((entry): GroupRideEventItem | null => {
      if (!entry || typeof entry !== 'object') return null;
      const r = entry as Record<string, unknown>;
      const id = typeof r.id === 'string' ? r.id : '';
      const eventType = typeof r.event_type === 'string' ? r.event_type : '';
      const createdAtIso = typeof r.created_at === 'string' ? r.created_at : '';
      if (!id || !eventType || !createdAtIso) return null;
      return {
        id,
        eventType,
        actorUserId: typeof r.actor_user_id === 'string' ? r.actor_user_id : null,
        actorDisplayName:
          typeof r.actor_display_name === 'string' ? r.actor_display_name : null,
        targetUserId: typeof r.target_user_id === 'string' ? r.target_user_id : null,
        targetDisplayName:
          typeof r.target_display_name === 'string' ? r.target_display_name : null,
        createdAtIso,
      };
    })
    .filter((item): item is GroupRideEventItem => item !== null);
}

type GroupRideRpcRow = {
  ride_id: string;
  name: string;
  destination: string | null;
  description: string | null;
  transport_category: 'motorcycle' | 'car' | 'bicycle' | 'walking';
  status: 'lobby' | 'active' | 'completed' | 'cancelled';
  joining_policy: 'restricted';
  max_participants: number;
  owner_user_id: string;
  leader_user_id: string;
  sweep_user_id: string | null;
  group_username?: string | null;
  has_password?: boolean;
  allow_credential_joining?: boolean;
  allow_friend_invitations?: boolean;
  pending_join_request_count?: number;
  pending_friend_invite_count?: number;
  created_at: string;
  started_at: string | null;
  ended_at: string | null;
  updated_at: string;
  participants: unknown;
  events: unknown;
};

export function mapGroupRideRpcRow(
  row: GroupRideRpcRow,
  currentUserId: string
): GroupRideSession {
  return {
    id: row.ride_id,
    name: row.name,
    destination: row.destination ?? null,
    description: row.description ?? null,
    transportCategory: asTransportCategory(row.transport_category),
    status: row.status,
    maxParticipants: Math.min(Math.max(2, row.max_participants), 20),
    joiningPolicy: 'restricted',
    isServerBacked: true,
    ownerUserId: row.owner_user_id,
    leaderUserId: row.leader_user_id,
    sweepUserId: row.sweep_user_id ?? null,
    groupUsername: row.group_username ?? null,
    hasPassword: Boolean(row.has_password),
    allowCredentialJoining: row.allow_credential_joining ?? Boolean(row.has_password),
    allowFriendInvitations: row.allow_friend_invitations ?? true,
    pendingJoinRequestCount: row.pending_join_request_count ?? 0,
    pendingFriendInviteCount: row.pending_friend_invite_count ?? 0,
    participants: mapParticipantsJson(row.participants, currentUserId),
    events: mapEventsJson(row.events),
    createdAtIso: row.created_at,
    startedAtIso: row.started_at ?? null,
    endedAtIso: row.ended_at ?? null,
  };
}

function mapSafePreviewRow(row: {
  ride_id: string;
  name: string;
  destination: string | null;
  transport_category: 'motorcycle' | 'car' | 'bicycle' | 'walking';
  status: 'lobby' | 'active' | 'completed' | 'cancelled';
  group_username: string | null;
  leader_display_name: string;
  leader_username: string;
  participant_count: number;
  max_participants: number;
  caller_membership_status: 'active' | 'left' | 'removed' | null;
  existing_request_status:
    | 'pending'
    | 'approved'
    | 'rejected'
    | 'cancelled'
    | 'invalidated'
    | null;
  allow_credential_joining: boolean;
}): GroupRideSafePreview {
  return {
    rideId: row.ride_id,
    name: row.name,
    destination: row.destination ?? null,
    transportCategory: asTransportCategory(row.transport_category),
    status: row.status,
    groupUsername: row.group_username ?? null,
    leaderDisplayName: row.leader_display_name,
    leaderUsername: row.leader_username,
    participantCount: row.participant_count,
    maxParticipants: row.max_participants,
    callerMembershipStatus: row.caller_membership_status ?? null,
    existingRequestStatus: row.existing_request_status ?? null,
    allowCredentialJoining: Boolean(row.allow_credential_joining),
  };
}

export async function listMyGroupRides(
  client: SupabaseClient<Database>,
  currentUserId: string
): Promise<GroupRideSession[]> {
  const { data, error } = await client.rpc('list_my_group_rides');
  if (error) throw error;
  return (data ?? []).map((row) => mapGroupRideRpcRow(row, currentUserId));
}

export async function getGroupRideDetails(
  client: SupabaseClient<Database>,
  rideId: string,
  currentUserId: string
): Promise<GroupRideSession | null> {
  if (!rideId.trim()) {
    throw new UserFacingGroupRideError('Group Ride ID is required.');
  }
  const { data, error } = await client.rpc('get_group_ride_details', {
    p_ride_id: rideId,
  });
  if (error) throw error;
  const row = Array.isArray(data) ? data[0] : null;
  return row ? mapGroupRideRpcRow(row, currentUserId) : null;
}

export async function createGroupRide(
  client: SupabaseClient<Database>,
  input: CreateGroupRideInput,
  currentUserId: string
): Promise<GroupRideSession> {
  const allowCredentialJoining =
    input.allowCredentialJoining ??
    Boolean(input.groupUsername?.trim() || input.groupPassword);
  const normalizedUsername = input.groupUsername?.trim()
    ? normalizeGroupUsername(input.groupUsername)
    : null;

  const { data, error } = await client.rpc('create_group_ride', {
    p_name: input.name.trim(),
    p_transport_category: input.transportCategory,
    p_destination: input.destination.trim() || null,
    p_description: input.description.trim() || null,
    p_group_username: normalizedUsername,
    p_group_password: allowCredentialJoining ? input.groupPassword ?? null : null,
    p_allow_credential_joining: allowCredentialJoining,
    p_allow_friend_invitations: input.allowFriendInvitations ?? true,
  });
  if (error) throw error;
  const row = Array.isArray(data) ? data[0] : null;
  if (!row) {
    throw new UserFacingGroupRideError('Could not confirm Group Ride creation.');
  }
  return mapGroupRideRpcRow(row, currentUserId);
}

export async function checkGroupUsernameAvailability(
  client: SupabaseClient<Database>,
  candidateUsername: string
): Promise<boolean> {
  const normalized = normalizeGroupUsername(candidateUsername);
  if (!normalized) return false;
  const { data, error } = await client.rpc('check_group_username_availability', {
    p_group_username: normalized,
  });
  if (error) throw error;
  return Boolean(data);
}

export async function updateGroupRideJoiningSettings(
  client: SupabaseClient<Database>,
  params: {
    rideId: string;
    allowCredentialJoining: boolean;
    allowFriendInvitations: boolean;
  }
): Promise<{
  rideId: string;
  allowCredentialJoining: boolean;
  allowFriendInvitations: boolean;
  eventId: string;
}> {
  const { data, error } = await client.rpc('update_group_ride_joining_settings', {
    p_ride_id: params.rideId,
    p_allow_credential_joining: params.allowCredentialJoining,
    p_allow_friend_invitations: params.allowFriendInvitations,
  });
  if (error) throw error;
  const row = Array.isArray(data) ? data[0] : null;
  if (!row) {
    throw new UserFacingGroupRideError('Could not update Group Ride joining settings.');
  }
  return {
    rideId: row.ride_id,
    allowCredentialJoining: row.allow_credential_joining,
    allowFriendInvitations: row.allow_friend_invitations,
    eventId: row.event_id,
  };
}

export async function updateGroupRideCredentials(
  client: SupabaseClient<Database>,
  params: {
    rideId: string;
    groupPassword: string;
    groupUsername?: string | null;
  }
): Promise<{
  rideId: string;
  groupUsername: string;
  hasPassword: boolean;
  passwordUpdatedAtIso: string;
  invalidatedRequestCount: number;
  eventId: string;
}> {
  const normalizedUsername = params.groupUsername?.trim()
    ? normalizeGroupUsername(params.groupUsername)
    : null;
  const { data, error } = await client.rpc('update_group_ride_credentials', {
    p_ride_id: params.rideId,
    p_group_password: params.groupPassword,
    p_group_username: normalizedUsername,
  });
  if (error) throw error;
  const row = Array.isArray(data) ? data[0] : null;
  if (!row) {
    throw new UserFacingGroupRideError('Could not update Group Ride credentials.');
  }
  return {
    rideId: row.ride_id,
    groupUsername: row.group_username,
    hasPassword: row.has_password,
    passwordUpdatedAtIso: row.password_updated_at,
    invalidatedRequestCount: row.invalidated_request_count,
    eventId: row.event_id,
  };
}

export async function removeGroupRideParticipant(
  client: SupabaseClient<Database>,
  rideId: string,
  targetUserId: string
): Promise<{ rideId: string; removedUserId: string; eventId: string }> {
  const { data, error } = await client.rpc('remove_group_ride_participant', {
    p_ride_id: rideId,
    p_target_user_id: targetUserId,
  });
  if (error) throw error;
  const row = Array.isArray(data) ? data[0] : null;
  if (!row) {
    throw new UserFacingGroupRideError('Could not remove that participant.');
  }
  return {
    rideId: row.ride_id,
    removedUserId: row.removed_user_id,
    eventId: row.event_id,
  };
}

export async function previewGroupRideByCredentials(
  client: SupabaseClient<Database>,
  groupUsername: string,
  groupPassword: string
): Promise<GroupRideSafePreview> {
  const normalizedUsername = normalizeGroupUsername(groupUsername);
  if (!normalizedUsername || !groupPassword) {
    throw new UserFacingGroupRideError('Enter both Group Username and Group Password.');
  }
  const { data, error } = await client.rpc('preview_group_ride_by_credentials', {
    p_group_username: normalizedUsername,
    p_group_password: groupPassword,
  });
  if (error) throw error;
  const row = Array.isArray(data) ? data[0] : null;
  if (!row || typeof row.ride_id !== 'string' || !row.ride_id) {
    throw new UserFacingGroupRideError('Invalid Group Username or Group Password.');
  }
  return mapSafePreviewRow(row);
}

export async function requestJoinGroupRide(
  client: SupabaseClient<Database>,
  params: {
    rideId: string;
    joinMethod: GroupRideJoiningMethod;
    secret: string;
  }
): Promise<{
  requestId: string;
  rideId: string;
  status: string;
  joinMethod: GroupRideJoiningMethod;
  outcome: 'created' | 'already_pending';
  eventId: string | null;
  createdAtIso: string;
}> {
  const { data, error } = await client.rpc('request_join_group_ride', {
    p_ride_id: params.rideId,
    p_join_method: params.joinMethod,
    p_secret: params.secret,
  });
  if (error) throw error;
  const row = Array.isArray(data) ? data[0] : null;
  if (!row || typeof row.request_id !== 'string' || !row.request_id) {
    throw new UserFacingGroupRideError(
      'Invalid Group Username or Group Password, or this Group Ride is no longer accepting credential requests.'
    );
  }
  return {
    requestId: row.request_id,
    rideId: row.ride_id,
    status: row.status,
    joinMethod: row.join_method,
    outcome: row.outcome,
    eventId: row.event_id ?? null,
    createdAtIso: row.created_at,
  };
}

export async function respondGroupRideJoinRequest(
  client: SupabaseClient<Database>,
  requestId: string,
  decision: 'approve' | 'reject' | 'cancel'
): Promise<{
  requestId: string;
  rideId: string;
  status: 'approved' | 'rejected' | 'cancelled';
  reviewedAtIso: string;
  eventId: string;
}> {
  const { data, error } = await client.rpc('respond_group_ride_join_request', {
    p_request_id: requestId,
    p_decision: decision,
  });
  if (error) throw error;
  const row = Array.isArray(data) ? data[0] : null;
  if (!row) {
    throw new UserFacingGroupRideError('Could not update join request.');
  }
  return {
    requestId: row.request_id,
    rideId: row.ride_id,
    status: row.status,
    reviewedAtIso: row.reviewed_at,
    eventId: row.event_id,
  };
}

export async function listGroupRideJoinRequests(
  client: SupabaseClient<Database>,
  rideId: string
): Promise<GroupRideJoinRequestItem[]> {
  const { data, error } = await client.rpc('list_group_ride_join_requests', {
    p_ride_id: rideId,
  });
  if (error) throw error;
  return (data ?? []).map((row) => ({
    requestId: row.request_id,
    rideId: row.ride_id,
    requesterUserId: row.requester_user_id,
    requesterUsername: row.requester_username,
    requesterDisplayName: row.requester_display_name,
    joinMethod: row.join_method,
    status: row.status,
    createdAtIso: row.created_at,
    reviewedAtIso: row.reviewed_at ?? null,
  }));
}

export async function listMyGroupRideRequests(
  client: SupabaseClient<Database>
): Promise<MyGroupRideRequestItem[]> {
  const { data, error } = await client.rpc('list_my_group_ride_requests');
  if (error) throw error;
  return (data ?? []).map((row) => ({
    requestId: row.request_id,
    rideId: row.ride_id,
    rideName: row.ride_name,
    groupUsername: row.group_username ?? null,
    destination: row.destination ?? null,
    transportCategory: asTransportCategory(row.transport_category),
    rideStatus: row.ride_status,
    joinMethod: row.join_method,
    status: row.status,
    createdAtIso: row.created_at,
    reviewedAtIso: row.reviewed_at ?? null,
  }));
}

export async function inviteFriendsToGroupRide(
  client: SupabaseClient<Database>,
  rideId: string,
  friendUserIds: string[]
): Promise<
  Array<{
    invitationId: string;
    rideId: string;
    invitedUserId: string;
    status: 'pending';
    outcome: 'created' | 'already_pending';
    eventId: string | null;
  }>
> {
  const { data, error } = await client.rpc('invite_friends_to_group_ride', {
    p_ride_id: rideId,
    p_friend_user_ids: friendUserIds,
  });
  if (error) throw error;
  return (data ?? []).map((row) => ({
    invitationId: row.invitation_id,
    rideId: row.ride_id,
    invitedUserId: row.invited_user_id,
    status: row.status,
    outcome: row.outcome,
    eventId: row.event_id ?? null,
  }));
}

export async function respondGroupRideFriendInvitation(
  client: SupabaseClient<Database>,
  invitationId: string,
  decision: 'accept' | 'decline' | 'cancel'
): Promise<{
  invitationId: string;
  rideId: string;
  status: 'accepted' | 'declined' | 'cancelled';
  respondedAtIso: string;
  eventId: string;
}> {
  const { data, error } = await client.rpc('respond_group_ride_friend_invitation', {
    p_invitation_id: invitationId,
    p_decision: decision,
  });
  if (error) throw error;
  const row = Array.isArray(data) ? data[0] : null;
  if (!row) {
    throw new UserFacingGroupRideError('Could not respond to that ride invitation.');
  }
  return {
    invitationId: row.invitation_id,
    rideId: row.ride_id,
    status: row.status,
    respondedAtIso: row.responded_at,
    eventId: row.event_id,
  };
}

export async function listGroupRideFriendInvitations(
  client: SupabaseClient<Database>,
  rideId: string
): Promise<GroupRideFriendInvitationItem[]> {
  const { data, error } = await client.rpc('list_group_ride_friend_invitations', {
    p_ride_id: rideId,
  });
  if (error) throw error;
  return (data ?? []).map((row) => ({
    invitationId: row.invitation_id,
    rideId: row.ride_id,
    invitedUserId: row.invited_user_id,
    invitedUsername: row.invited_username,
    invitedDisplayName: row.invited_display_name,
    status: row.status,
    createdAtIso: row.created_at,
    respondedAtIso: row.responded_at ?? null,
  }));
}

export async function listMyGroupRideInvitations(
  client: SupabaseClient<Database>
): Promise<MyGroupRideInvitationItem[]> {
  const { data, error } = await client.rpc('list_my_group_ride_invitations');
  if (error) throw error;
  return (data ?? []).map((row) => ({
    invitationId: row.invitation_id,
    rideId: row.ride_id,
    rideName: row.ride_name,
    groupUsername: row.group_username ?? null,
    destination: row.destination ?? null,
    transportCategory: asTransportCategory(row.transport_category),
    rideStatus: row.ride_status,
    inviterUserId: row.inviter_user_id,
    inviterUsername: row.inviter_username,
    inviterDisplayName: row.inviter_display_name,
    participantCount: row.participant_count,
    maxParticipants: row.max_participants,
    status: row.status,
    createdAtIso: row.created_at,
  }));
}

export async function startGroupRide(
  client: SupabaseClient<Database>,
  rideId: string
): Promise<{ rideId: string; status: 'active'; startedAtIso: string; eventId: string }> {
  const { data, error } = await client.rpc('start_group_ride', { p_ride_id: rideId });
  if (error) throw error;
  const row = Array.isArray(data) ? data[0] : null;
  if (!row) {
    throw new UserFacingGroupRideError('Could not start the Group Ride.');
  }
  return {
    rideId: row.ride_id,
    status: row.status,
    startedAtIso: row.started_at,
    eventId: row.event_id,
  };
}

export async function endGroupRide(
  client: SupabaseClient<Database>,
  rideId: string
): Promise<{
  rideId: string;
  status: 'completed' | 'cancelled';
  endedAtIso: string;
  eventId: string;
}> {
  const { data, error } = await client.rpc('end_group_ride', { p_ride_id: rideId });
  if (error) throw error;
  const row = Array.isArray(data) ? data[0] : null;
  if (!row) {
    throw new UserFacingGroupRideError('Could not end the Group Ride.');
  }
  return {
    rideId: row.ride_id,
    status: row.status,
    endedAtIso: row.ended_at,
    eventId: row.event_id,
  };
}

export async function leaveGroupRide(
  client: SupabaseClient<Database>,
  rideId: string
): Promise<{ rideId: string; rideStatus: string; leftAtIso: string; eventId: string }> {
  const { data, error } = await client.rpc('leave_group_ride', { p_ride_id: rideId });
  if (error) throw error;
  const row = Array.isArray(data) ? data[0] : null;
  if (!row) {
    throw new UserFacingGroupRideError('Could not leave the Group Ride.');
  }
  return {
    rideId: row.ride_id,
    rideStatus: row.ride_status,
    leftAtIso: row.left_at,
    eventId: row.event_id,
  };
}

export async function updateGroupRideRoles(
  client: SupabaseClient<Database>,
  params: {
    rideId: string;
    sweepUserId?: string | null;
    newLeaderUserId?: string | null;
    clearSweep?: boolean;
  }
): Promise<{
  rideId: string;
  leaderUserId: string;
  sweepUserId: string | null;
  latestEventId: string | null;
}> {
  const { data, error } = await client.rpc('update_group_ride_roles', {
    p_ride_id: params.rideId,
    p_sweep_user_id: params.sweepUserId ?? null,
    p_new_leader_user_id: params.newLeaderUserId ?? null,
    p_clear_sweep: Boolean(params.clearSweep),
  });
  if (error) throw error;
  const row = Array.isArray(data) ? data[0] : null;
  if (!row) {
    throw new UserFacingGroupRideError('Could not update Group Ride roles.');
  }
  return {
    rideId: row.ride_id,
    leaderUserId: row.leader_user_id,
    sweepUserId: row.sweep_user_id ?? null,
    latestEventId: row.latest_event_id ?? null,
  };
}

export async function setGroupRideReadiness(
  client: SupabaseClient<Database>,
  rideId: string,
  readiness: 'waiting' | 'ready'
): Promise<boolean> {
  const { data, error } = await client.rpc('set_group_ride_readiness', {
    p_ride_id: rideId,
    p_readiness: readiness,
  });
  if (error) throw error;
  return Boolean(data);
}

export interface GroupRideLocationRow {
  user_id: string;
  latitude: number;
  longitude: number;
  accuracy_m: number | null;
  heading: number | null;
  speed: number | null;
  captured_at: string;
  updated_at: string;
  server_now: string;
}

export interface PublishGroupRideLocationParams {
  rideId: string;
  latitude: number;
  longitude: number;
  accuracyMeters: number | null;
  headingDegrees: number | null;
  speedMps: number | null;
  capturedAtIso: string;
}

export async function publishGroupRideLocation(
  client: SupabaseClient<Database>,
  params: PublishGroupRideLocationParams
): Promise<string> {
  const { data, error } = await client.rpc('publish_group_ride_location', {
    p_ride_id: params.rideId,
    p_latitude: params.latitude,
    p_longitude: params.longitude,
    p_accuracy_m: params.accuracyMeters,
    p_heading: params.headingDegrees,
    p_speed: params.speedMps,
    p_captured_at: params.capturedAtIso,
  });
  if (error) throw error;
  return typeof data === 'string' ? data : '';
}

export async function getGroupRideLocations(
  client: SupabaseClient<Database>,
  rideId: string
): Promise<GroupRideLocationRow[]> {
  const { data, error } = await client.rpc('get_group_ride_locations', {
    p_ride_id: rideId,
  });
  if (error) throw error;
  return Array.isArray(data) ? data : [];
}

export async function sendGroupRideAlert(
  client: SupabaseClient<Database>,
  input: SendGroupRideAlertInput
): Promise<GroupRideAlertItem> {
  const { data, error } = await client.rpc('send_group_ride_alert', {
    p_ride_id: input.rideId,
    p_alert_kind: input.kind,
    p_client_request_id: input.clientRequestId ?? null,
    p_latitude: input.location?.latitude ?? null,
    p_longitude: input.location?.longitude ?? null,
    p_accuracy_m: input.location?.accuracyMeters ?? null,
    p_location_captured_at: input.location?.capturedAtIso ?? null,
  });
  if (error) throw error;
  const normalized = normalizeGroupRideAlertRow(data, input.rideId);
  if (!normalized) {
    throw new UserFacingGroupRideError('Server returned an unexpected alert response. Please try again.');
  }
  return normalized;
}

export async function listGroupRideAlerts(
  client: SupabaseClient<Database>,
  rideId: string,
  limit = 50
): Promise<GroupRideAlertItem[]> {
  const { data, error } = await client.rpc('list_group_ride_alerts', {
    p_ride_id: rideId,
    p_limit: limit,
  });
  if (error) throw error;
  if (!Array.isArray(data)) return [];
  const localNow = Date.now();
  return data
    .map((row) => normalizeGroupRideAlertRow(row, rideId, localNow))
    .filter((item): item is GroupRideAlertItem => item !== null);
}

export async function acknowledgeGroupRideAlert(
  client: SupabaseClient<Database>,
  alertId: string,
  expectedRideId?: string
): Promise<GroupRideAlertItem> {
  const { data, error } = await client.rpc('acknowledge_group_ride_alert', {
    p_alert_id: alertId,
  });
  if (error) throw error;
  const normalized = normalizeGroupRideAlertRow(data, expectedRideId);
  if (!normalized) {
    throw new UserFacingGroupRideError('Server returned an unexpected acknowledgement response.');
  }
  return normalized;
}

export async function resolveGroupRideSos(
  client: SupabaseClient<Database>,
  alertId: string,
  expectedRideId?: string
): Promise<GroupRideAlertItem> {
  const { data, error } = await client.rpc('resolve_group_ride_sos', {
    p_alert_id: alertId,
  });
  if (error) throw error;
  const normalized = normalizeGroupRideAlertRow(data, expectedRideId);
  if (!normalized) {
    throw new UserFacingGroupRideError('Server returned an unexpected SOS resolution response.');
  }
  return normalized;
}


