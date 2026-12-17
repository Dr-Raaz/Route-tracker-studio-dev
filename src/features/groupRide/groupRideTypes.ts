export const GROUP_RIDE_MAX_PARTICIPANTS = 20;

export type GroupRideTransportCategory = 'motorcycle' | 'car' | 'bicycle' | 'walking';

export type GroupRideJoiningPolicy = 'invitation-only';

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
}

export interface GroupRideSession {
  id: string;
  name: string;
  destination: string | null;
  description: string | null;
  transportCategory: GroupRideTransportCategory;
  maxParticipants: number;
  joiningPolicy: GroupRideJoiningPolicy;
  isServerBacked: false;
  leaderUserId: string;
  sweepUserId: string | null;
  participants: GroupRideParticipant[];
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
