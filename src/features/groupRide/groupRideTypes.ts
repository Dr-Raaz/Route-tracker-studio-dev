export const GROUP_RIDE_MAX_PARTICIPANTS = 20;

export type GroupRideTransportCategory = 'motorcycle' | 'car' | 'bicycle' | 'walking';

export type GroupRideJoiningPolicy = 'invitation-only';

export type GroupRideStatus = 'lobby' | 'active' | 'completed' | 'cancelled';

export type GroupRideParticipantRole = 'leader' | 'sweep' | 'rider';

export type GroupRideReadinessStatus = 'ready' | 'waiting' | 'local-preview';

export type GroupRideAlertKind = 'fuel' | 'break' | 'help' | 'sos';

export type GroupRideInvitationStatus = 'active' | 'revoked' | 'exhausted' | 'expired';

export interface GroupRideTransportOption {
  id: GroupRideTransportCategory;
  label: string;
  shortLabel: string;
  description: string;
}

export const GROUP_RIDE_TRANSPORT_OPTIONS: readonly GroupRideTransportOption[] = [
  {
    id: 'motorcycle',
    label: 'Motorcycle',
    shortLabel: 'Moto',
    description: 'Group touring, convoy pacing, and fuel/rest stops.',
  },
  {
    id: 'car',
    label: 'Car',
    shortLabel: 'Car',
    description: 'Multi-vehicle road trips and convoy coordination.',
  },
  {
    id: 'bicycle',
    label: 'Bicycle',
    shortLabel: 'Bike',
    description: 'Road or trail cycling pelotons and sweep support.',
  },
  {
    id: 'walking',
    label: 'Walking group',
    shortLabel: 'Walk',
    description: 'Hikes, city walks, and coordinated foot groups.',
  },
] as const;

export interface GroupRideParticipant {
  userId: string;
  displayName: string;
  username: string | null;
  role: GroupRideParticipantRole;
  transportCategory: GroupRideTransportCategory;
  readiness: GroupRideReadinessStatus;
  isCurrentUser: boolean;
  joinedAtIso?: string;
}

export interface GroupRideEventItem {
  id: string;
  eventType: string;
  actorUserId: string | null;
  actorDisplayName: string | null;
  targetUserId: string | null;
  targetDisplayName: string | null;
  createdAtIso: string;
}

export interface GroupRideSession {
  id: string;
  name: string;
  destination: string | null;
  description: string | null;
  transportCategory: GroupRideTransportCategory;
  status: GroupRideStatus;
  maxParticipants: number;
  joiningPolicy: GroupRideJoiningPolicy;
  isServerBacked: boolean;
  ownerUserId?: string;
  leaderUserId: string;
  sweepUserId: string | null;
  participants: GroupRideParticipant[];
  events?: GroupRideEventItem[];
  createdAtIso: string;
  startedAtIso?: string | null;
  endedAtIso?: string | null;
}

export interface GroupRideInvitationMetadata {
  invitationId: string;
  rideId: string;
  codeHint: string;
  label: string | null;
  maxUses: number;
  useCount: number;
  status: GroupRideInvitationStatus;
  expiresAtIso: string;
  revokedAtIso: string | null;
  createdAtIso: string;
}

export interface IssuedGroupRideInvitation {
  invitationId: string;
  rideId: string;
  inviteToken: string;
  inviteCode: string;
  inviteUrl: string;
  qrDataUrl: string;
  codeHint: string;
  label: string | null;
  maxUses: number;
  status: GroupRideInvitationStatus;
  expiresAtIso: string;
  createdAtIso: string;
}

export interface CreateGroupRideInput {
  name: string;
  destination: string;
  description: string;
  transportCategory: GroupRideTransportCategory;
}

export interface CompletedGroupRideSummary {
  id: string;
  name: string;
  destination: string | null;
  transportCategory: GroupRideTransportCategory;
  startedAtIso: string;
  endedAtIso: string;
  distanceMeters: number;
  durationMs: number;
  participantCount: number;
  routeCoordinates: [number, number][];
}
