import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../supabase/database.types';
import type {
  CreateGroupRideInput,
  GroupRideEventItem,
  GroupRideInvitationMetadata,
  GroupRideParticipant,
  GroupRideParticipantRole,
  GroupRideReadinessStatus,
  GroupRideSession,
  GroupRideTransportCategory,
  IssuedGroupRideInvitation,
} from '../../features/groupRide/groupRideTypes';
import {
  buildGroupRideInviteUrl,
  generateGroupRideInviteQrDataUrl,
} from './groupRideInviteLinks';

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
    return 'You are already an active participant in this Group Ride.';
  }
  if (normalizedCode === 'P0002') {
    if (/invitation/i.test(normalizedMsg)) {
      return 'That Group Ride invitation code or link could not be found.';
    }
    return 'That Group Ride could not be found.';
  }
  if (normalizedCode === 'P0001') {
    if (normalizedMsg) return normalizedMsg;
    return 'This Group Ride action is no longer valid for the current ride or invitation state.';
  }
  if (normalizedCode === '23514') {
    if (normalizedMsg) return normalizedMsg;
    return 'Check the entered Group Ride details and try again.';
  }
  if (normalizedCode === '42501' || status === 403) {
    if (/bare ride id/i.test(normalizedMsg)) {
      return 'Access denied: Group Rides are invitation-only and cannot be joined with a bare ride ID.';
    }
    if (/leader/i.test(normalizedMsg)) {
      return normalizedMsg;
    }
    if (/verified chatrack account/i.test(normalizedMsg)) {
      return 'Sign in and complete your ChaTrack profile before using Group Ride.';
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
  joining_policy: 'invitation-only';
  max_participants: number;
  owner_user_id: string;
  leader_user_id: string;
  sweep_user_id: string | null;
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
    joiningPolicy: 'invitation-only',
    isServerBacked: true,
    ownerUserId: row.owner_user_id,
    leaderUserId: row.leader_user_id,
    sweepUserId: row.sweep_user_id ?? null,
    participants: mapParticipantsJson(row.participants, currentUserId),
    events: mapEventsJson(row.events),
    createdAtIso: row.created_at,
    startedAtIso: row.started_at ?? null,
    endedAtIso: row.ended_at ?? null,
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
  const { data, error } = await client.rpc('create_group_ride', {
    p_name: input.name.trim(),
    p_transport_category: input.transportCategory,
    p_destination: input.destination.trim() || null,
    p_description: input.description.trim() || null,
  });
  if (error) throw error;
  const row = Array.isArray(data) ? data[0] : null;
  if (!row) {
    throw new UserFacingGroupRideError('Could not confirm Group Ride creation.');
  }
  return mapGroupRideRpcRow(row, currentUserId);
}

export async function createGroupRideInvitation(
  client: SupabaseClient<Database>,
  params: {
    rideId: string;
    expiresInHours?: number;
    maxUses?: number;
    label?: string;
  }
): Promise<IssuedGroupRideInvitation> {
  const { data, error } = await client.rpc('create_group_ride_invitation', {
    p_ride_id: params.rideId,
    p_expires_in_hours: params.expiresInHours ?? 24,
    p_max_uses: params.maxUses ?? 20,
    p_label: params.label?.trim() || null,
  });
  if (error) throw error;
  const row = Array.isArray(data) ? data[0] : null;
  if (!row) {
    throw new UserFacingGroupRideError('Could not generate a Group Ride invitation.');
  }
  const inviteUrl = buildGroupRideInviteUrl(row.invite_token);
  const qrDataUrl = await generateGroupRideInviteQrDataUrl(inviteUrl);
  return {
    invitationId: row.invitation_id,
    rideId: row.ride_id,
    inviteToken: row.invite_token,
    inviteCode: row.invite_code,
    inviteUrl,
    qrDataUrl,
    codeHint: row.code_hint,
    label: row.label ?? null,
    maxUses: row.max_uses,
    status: row.status,
    expiresAtIso: row.expires_at,
    createdAtIso: row.created_at,
  };
}

export async function listGroupRideInvitations(
  client: SupabaseClient<Database>,
  rideId: string
): Promise<GroupRideInvitationMetadata[]> {
  const { data, error } = await client.rpc('list_group_ride_invitations', {
    p_ride_id: rideId,
  });
  if (error) throw error;
  return (data ?? []).map((row) => ({
    invitationId: row.invitation_id,
    rideId: row.ride_id,
    codeHint: row.code_hint,
    label: row.label ?? null,
    maxUses: row.max_uses,
    useCount: row.use_count,
    status: row.status,
    expiresAtIso: row.expires_at,
    revokedAtIso: row.revoked_at ?? null,
    createdAtIso: row.created_at,
  }));
}

export async function revokeGroupRideInvitation(
  client: SupabaseClient<Database>,
  invitationId: string
): Promise<boolean> {
  const { data, error } = await client.rpc('revoke_group_ride_invitation', {
    p_invitation_id: invitationId,
  });
  if (error) throw error;
  return Boolean(data);
}

export async function redeemGroupRideInvitation(
  client: SupabaseClient<Database>,
  tokenOrCode: string,
  currentUserId: string
): Promise<{ ride: GroupRideSession; joinedEventId: string }> {
  const { data, error } = await client.rpc('redeem_group_ride_invitation', {
    p_token: tokenOrCode.trim(),
  });
  if (error) throw error;
  const row = Array.isArray(data) ? data[0] : null;
  if (!row) {
    throw new UserFacingGroupRideError('Could not redeem that Group Ride invitation.');
  }
  return {
    ride: mapGroupRideRpcRow(row, currentUserId),
    joinedEventId: row.joined_event_id,
  };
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
