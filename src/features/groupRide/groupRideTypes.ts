export const GROUP_RIDE_MAX_PARTICIPANTS = 20;

export type GroupRideTransportCategory = 'motorcycle' | 'car' | 'bicycle' | 'walking';

export type GroupRideJoiningPolicy = 'restricted';

export type GroupRideStatus = 'lobby' | 'active' | 'completed' | 'cancelled';

export type GroupRideJoiningMethod = 'credentials';

export type GroupRideParticipantRole = 'leader' | 'sweep' | 'rider';

export type GroupRideReadinessStatus = 'ready' | 'waiting' | 'local-preview';

export type GroupRideAlertKind = 'fuel' | 'break' | 'help' | 'sos';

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
  groupUsername?: string | null;
  hasPassword?: boolean;
  allowCredentialJoining?: boolean;
  allowFriendInvitations?: boolean;
  pendingJoinRequestCount?: number;
  pendingFriendInviteCount?: number;
  participants: GroupRideParticipant[];
  events?: GroupRideEventItem[];
  createdAtIso: string;
  startedAtIso?: string | null;
  endedAtIso?: string | null;
}

export interface CreateGroupRideInput {
  name: string;
  destination: string;
  description: string;
  transportCategory: GroupRideTransportCategory;
  groupUsername?: string;
  groupPassword?: string;
  confirmGroupPassword?: string;
  allowCredentialJoining?: boolean;
  allowFriendInvitations?: boolean;
}

export interface GroupRideSafePreview {
  rideId: string;
  name: string;
  destination: string | null;
  transportCategory: GroupRideTransportCategory;
  status: GroupRideStatus;
  groupUsername: string | null;
  leaderDisplayName: string;
  leaderUsername: string;
  participantCount: number;
  maxParticipants: number;
  callerMembershipStatus: 'active' | 'left' | 'removed' | null;
  existingRequestStatus: 'pending' | 'approved' | 'rejected' | 'cancelled' | 'invalidated' | null;
  allowCredentialJoining: boolean;
}

export interface GroupRideJoinRequestItem {
  requestId: string;
  rideId: string;
  requesterUserId: string;
  requesterUsername: string;
  requesterDisplayName: string;
  joinMethod: GroupRideJoiningMethod;
  status: 'pending';
  createdAtIso: string;
  reviewedAtIso: string | null;
}

export interface MyGroupRideRequestItem {
  requestId: string;
  rideId: string;
  rideName: string;
  groupUsername: string | null;
  destination: string | null;
  transportCategory: GroupRideTransportCategory;
  rideStatus: GroupRideStatus;
  joinMethod: GroupRideJoiningMethod;
  status: 'pending' | 'rejected' | 'invalidated';
  createdAtIso: string;
  reviewedAtIso: string | null;
}

export interface GroupRideFriendInvitationItem {
  invitationId: string;
  rideId: string;
  invitedUserId: string;
  invitedUsername: string;
  invitedDisplayName: string;
  status: 'pending';
  createdAtIso: string;
  respondedAtIso: string | null;
}

export interface MyGroupRideInvitationItem {
  invitationId: string;
  rideId: string;
  rideName: string;
  groupUsername: string | null;
  destination: string | null;
  transportCategory: GroupRideTransportCategory;
  rideStatus: GroupRideStatus;
  inviterUserId: string;
  inviterUsername: string;
  inviterDisplayName: string;
  participantCount: number;
  maxParticipants: number;
  status: 'pending';
  createdAtIso: string;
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

export type GroupRideAlertStatus = 'active' | 'resolved' | 'cancelled';

export interface GroupRideAlertAcknowledgement {
  userId: string;
  displayName: string;
  acknowledgedAtIso: string;
}

export interface GroupRideAlertLocation {
  latitude: number;
  longitude: number;
  accuracyMeters: number | null;
  capturedAtIso: string;
}

export interface GroupRideAlertItem {
  id: string;
  rideId: string;
  senderUserId: string;
  senderDisplayName: string;
  senderUsername: string | null;
  senderRole: GroupRideParticipantRole;
  kind: GroupRideAlertKind;
  status: GroupRideAlertStatus;
  location: GroupRideAlertLocation | null;
  resolvedByUserId: string | null;
  resolvedByDisplayName: string | null;
  resolvedAtIso: string | null;
  acknowledgementCount: number;
  acknowledgedByMe: boolean;
  acknowledgements: GroupRideAlertAcknowledgement[];
  createdAtIso: string;
  createdAtMs: number;
  updatedAtIso: string;
  updatedAtMs: number;
  /** Offset (serverMs - localMs) captured when the row arrived, for skew-safe age display. */
  serverClockOffsetMs: number;
  deduplicated?: boolean;
  alreadyAcknowledged?: boolean;
}

export interface SendGroupRideAlertInput {
  rideId: string;
  kind: GroupRideAlertKind;
  clientRequestId?: string | null;
  location?: GroupRideAlertLocation | null;
}

