import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../supabase/database.types';
import {
  FAMILY_CONSENT_SUMMARY,
  FAMILY_CONSENT_VERSION,
  type FamilyLocationSnapshotLike,
} from './familyLogic';

export interface FamilyGroup {
  groupId: string;
  organizerUserId: string;
  name: string;
  createdAt: string;
  updatedAt: string;
}

export type FamilyInviteCandidateStatus =
  | 'self'
  | 'already_member'
  | 'pending_invited'
  | 'eligible';

export interface FamilyInviteCandidate {
  userId: string;
  username: string;
  displayName: string | null;
  inviteStatus: FamilyInviteCandidateStatus;
  pendingInvitationId: string | null;
}

export interface FamilyInvitation {
  invitationId: string;
  groupId: string;
  groupName: string;
  direction: 'incoming' | 'outgoing';
  inviterUserId: string;
  inviterUsername: string;
  inviterDisplayName: string | null;
  recipientUserId: string;
  recipientUsername: string;
  recipientDisplayName: string | null;
  status: 'pending';
  createdAt: string;
  expiresAt: string;
}

export interface FamilyMembership {
  membershipId: string;
  groupId: string;
  groupName: string;
  myRole: 'organizer' | 'member';
  peerUserId: string;
  peerUsername: string;
  peerDisplayName: string | null;
  canViewPeerLocation: boolean;
  isSharingWithPeer: boolean;
  isLocationPaused: boolean;
  locationPausedAt: string | null;
  locationResumedAt: string | null;
  joinedAt: string;
  consentVersion: string | null;
  consentAcceptedAt: string | null;
}

export interface SetFamilyMemberLocationPausedResult {
  membershipId: string;
  isLocationPaused: boolean;
  locationPausedAt: string | null;
  locationResumedAt: string | null;
}

export interface InviteFamilyMemberResult {
  invitationId: string;
  groupId: string;
  outcome: 'created' | 'already_pending';
  status: 'pending' | 'accepted' | 'declined' | 'canceled' | 'expired';
  inviterUserId: string;
  recipientUserId: string;
  createdAt: string;
  expiresAt: string;
}

export interface RespondFamilyInvitationResult {
  invitationId: string;
  status: 'accepted' | 'declined' | 'canceled';
  membershipId: string | null;
  respondedAt: string;
}

export interface FamilyMemberLocationSnapshot extends FamilyLocationSnapshotLike {
  subjectUsername: string;
  subjectDisplayName: string | null;
}

export class UserFacingFamilyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserFacingFamilyError';
  }
}

function safeCodeToken(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed === 'unspecified_code' || trimmed === 'unspecified_error') return undefined;
  return /^[a-z0-9_-]{1,64}$/i.test(trimmed) ? trimmed : undefined;
}

function safeErrorMetadata(error: unknown): { code?: string; status?: number; message?: string } {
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

export function toUserFacingFamilyError(error: unknown): string {
  if (error instanceof UserFacingFamilyError) return error.message;
  const { code, status } = safeErrorMetadata(error);
  const normalizedCode = code?.toUpperCase();

  if (normalizedCode === 'P0429' || status === 429) {
    return 'Too many searches. Wait a minute and try again.';
  }
  if (normalizedCode === '23514') {
    return 'Please check the entered username or Family details and try again.';
  }
  if (normalizedCode === '23505') {
    return 'This person is already an active member of your Family group.';
  }
  if (normalizedCode === 'P0002') {
    return 'That ChaTrack account or Family invitation could not be found.';
  }
  if (normalizedCode === 'P0001') {
    return 'This Family invitation or membership has expired or is no longer active.';
  }
  if (normalizedCode === '42501' || status === 403) {
    return 'You do not have permission for this Family action.';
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
    return 'Family safety setup is incomplete on the server. Apply the latest database migration and try again.';
  }
  if (status === 0 || (typeof status === 'number' && status >= 500)) {
    return 'Family service is temporarily unavailable. Check your connection and try again.';
  }

  return 'Could not complete that Family request right now. Please try again.';
}

export async function getMyFamilyGroup(
  client: SupabaseClient<Database>
): Promise<FamilyGroup | null> {
  const { data, error } = await client.rpc('get_my_family_group');
  if (error) throw error;
  const row = Array.isArray(data) ? data[0] : null;
  if (!row) return null;
  return {
    groupId: row.group_id,
    organizerUserId: row.organizer_user_id,
    name: row.name,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function createOrGetMyFamilyGroup(
  client: SupabaseClient<Database>,
  name?: string
): Promise<FamilyGroup> {
  const args = name?.trim() ? { p_name: name.trim() } : {};
  const { data, error } = await client.rpc('create_or_get_my_family_group', args);
  if (error) throw error;
  const row = Array.isArray(data) ? data[0] : null;
  if (!row) {
    throw new UserFacingFamilyError('Could not create your Family group right now.');
  }
  return {
    groupId: row.group_id,
    organizerUserId: row.organizer_user_id,
    name: row.name,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function lookupFamilyInviteCandidate(
  client: SupabaseClient<Database>,
  username: string
): Promise<FamilyInviteCandidate | null> {
  const trimmed = username.trim();
  if (!/^[A-Za-z0-9_]{3,24}$/.test(trimmed)) {
    throw new UserFacingFamilyError(
      'Enter an exact ChaTrack username (3 to 24 letters, numbers, or underscores).'
    );
  }
  const { data, error } = await client.rpc('lookup_family_invite_candidate', {
    candidate_username: trimmed,
  });
  if (error) throw error;
  const row = Array.isArray(data) ? data[0] : null;
  if (!row) return null;
  return {
    userId: row.user_id,
    username: row.username,
    displayName: row.display_name ?? null,
    inviteStatus: row.invite_status,
    pendingInvitationId: row.pending_invitation_id ?? null,
  };
}

export async function inviteFamilyMember(
  client: SupabaseClient<Database>,
  targetUserId: string
): Promise<InviteFamilyMemberResult> {
  if (!targetUserId.trim()) {
    throw new UserFacingFamilyError('Select a ChaTrack user to invite first.');
  }
  const { data, error } = await client.rpc('invite_family_member', {
    target_user_id: targetUserId,
  });
  if (error) throw error;
  const row = Array.isArray(data) ? data[0] : null;
  if (!row) {
    throw new UserFacingFamilyError('Family invitation confirmation was incomplete.');
  }
  return {
    invitationId: row.invitation_id,
    groupId: row.group_id,
    outcome: row.outcome,
    status: row.status,
    inviterUserId: row.inviter_user_id,
    recipientUserId: row.recipient_user_id,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

export async function respondFamilyInvitation(
  client: SupabaseClient<Database>,
  params: {
    invitationId: string;
    decision: 'accept' | 'decline' | 'cancel';
    consentAccepted?: boolean;
    consentVersion?: string;
    consentSummary?: string;
  }
): Promise<RespondFamilyInvitationResult> {
  if (!params.invitationId.trim()) {
    throw new UserFacingFamilyError('Select a Family invitation first.');
  }

  let consentVersion: string | null = null;
  let consentSummary: string | null = null;
  if (params.decision === 'accept') {
    if (!params.consentAccepted) {
      throw new UserFacingFamilyError(
        'Please review and acknowledge the Family location-sharing disclosures before joining.'
      );
    }
    consentVersion = (params.consentVersion ?? FAMILY_CONSENT_VERSION).trim();
    consentSummary = (params.consentSummary ?? FAMILY_CONSENT_SUMMARY).trim();
    if (!consentVersion || consentSummary.length < 16) {
      throw new UserFacingFamilyError(
        'A valid consent confirmation is required before joining a Family group.'
      );
    }
  }

  const { data, error } = await client.rpc('respond_family_invitation', {
    p_invitation_id: params.invitationId,
    p_decision: params.decision,
    p_consent_version: consentVersion,
    p_consent_summary: consentSummary,
  });
  if (error) throw error;
  const row = Array.isArray(data) ? data[0] : null;
  if (!row) {
    throw new UserFacingFamilyError('Family invitation response confirmation was incomplete.');
  }
  return {
    invitationId: row.invitation_id,
    status: row.status,
    membershipId: row.membership_id ?? null,
    respondedAt: row.responded_at,
  };
}

export async function listFamilyInvitations(
  client: SupabaseClient<Database>
): Promise<FamilyInvitation[]> {
  const { data, error } = await client.rpc('list_family_invitations');
  if (error) throw error;
  return (data ?? []).map((row) => ({
    invitationId: row.invitation_id,
    groupId: row.group_id,
    groupName: row.group_name,
    direction: row.direction,
    inviterUserId: row.inviter_user_id,
    inviterUsername: row.inviter_username,
    inviterDisplayName: row.inviter_display_name ?? null,
    recipientUserId: row.recipient_user_id,
    recipientUsername: row.recipient_username,
    recipientDisplayName: row.recipient_display_name ?? null,
    status: row.status,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  }));
}

export async function listFamilyMemberships(
  client: SupabaseClient<Database>
): Promise<FamilyMembership[]> {
  const { data, error } = await client.rpc('list_family_memberships');
  if (error) throw error;
  return (data ?? []).map((row) => ({
    membershipId: row.membership_id,
    groupId: row.group_id,
    groupName: row.group_name,
    myRole: row.my_role,
    peerUserId: row.peer_user_id,
    peerUsername: row.peer_username,
    peerDisplayName: row.peer_display_name ?? null,
    canViewPeerLocation: Boolean(row.can_view_peer_location),
    isSharingWithPeer: Boolean(row.is_sharing_with_peer),
    isLocationPaused: Boolean(row.is_location_paused),
    locationPausedAt: row.location_paused_at ?? null,
    locationResumedAt: row.location_resumed_at ?? null,
    joinedAt: row.joined_at,
    consentVersion: row.consent_version ?? null,
    consentAcceptedAt: row.consent_accepted_at ?? null,
  }));
}

export async function setFamilyMemberLocationPaused(
  client: SupabaseClient<Database>,
  membershipId: string,
  paused: boolean
): Promise<SetFamilyMemberLocationPausedResult> {
  if (!membershipId.trim()) {
    throw new UserFacingFamilyError('Select a Family membership first.');
  }
  const { data, error } = await client.rpc('set_family_member_location_paused', {
    p_membership_id: membershipId,
    p_paused: paused,
  });
  if (error) throw error;
  const row = Array.isArray(data) ? data[0] : null;
  if (!row) {
    throw new UserFacingFamilyError('Could not update Family location pause state.');
  }
  return {
    membershipId: row.membership_id,
    isLocationPaused: Boolean(row.is_location_paused),
    locationPausedAt: row.location_paused_at ?? null,
    locationResumedAt: row.location_resumed_at ?? null,
  };
}

export async function removeFamilyMember(
  client: SupabaseClient<Database>,
  membershipId: string
): Promise<boolean> {
  if (!membershipId.trim()) {
    throw new UserFacingFamilyError('Select a Family membership first.');
  }
  const { data, error } = await client.rpc('remove_family_member', {
    p_membership_id: membershipId,
  });
  if (error) throw error;
  return Boolean(data);
}

export async function publishFamilyLiveLocation(
  client: SupabaseClient<Database>,
  position: {
    latitude: number;
    longitude: number;
    accuracy?: number | null;
    heading?: number | null;
    speed?: number | null;
    capturedAt: string;
  }
): Promise<string> {
  const { data, error } = await client.rpc('publish_family_live_location', {
    latitude: position.latitude,
    longitude: position.longitude,
    accuracy_m: position.accuracy ?? null,
    heading: position.heading ?? null,
    speed: position.speed ?? null,
    captured_at: position.capturedAt,
  });
  if (error) throw error;
  return data;
}

export async function getFamilyMemberLocation(
  client: SupabaseClient<Database>,
  subjectUserId: string
): Promise<FamilyMemberLocationSnapshot | null> {
  if (!subjectUserId.trim()) {
    throw new UserFacingFamilyError('Select a Family member first.');
  }
  const { data, error } = await client.rpc('get_family_member_location', {
    p_subject_user_id: subjectUserId,
  });
  if (error) throw error;
  const row = Array.isArray(data) ? data[0] : null;
  if (!row) return null;
  return {
    subjectUserId: row.subject_user_id,
    subjectUsername: row.subject_username,
    subjectDisplayName: row.subject_display_name ?? null,
    latitude: row.latitude ?? null,
    longitude: row.longitude ?? null,
    accuracyMeters: row.accuracy_m ?? null,
    heading: row.heading ?? null,
    speedMetersPerSecond: row.speed ?? null,
    capturedAt: row.captured_at ?? null,
    updatedAt: row.updated_at ?? null,
    peerLastSeenAt: row.peer_last_seen_at ?? null,
    serverNow: row.server_now,
    isLocationPaused: Boolean(row.is_location_paused),
    locationPausedAt: row.location_paused_at ?? null,
    locationResumedAt: row.location_resumed_at ?? null,
  };
}
