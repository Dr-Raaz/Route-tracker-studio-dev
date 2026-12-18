import type { AuthState } from '../../services/auth/authState';
import {
  GROUP_RIDE_MAX_PARTICIPANTS,
  GROUP_RIDE_TRANSPORT_OPTIONS,
  type CreateGroupRideInput,
  type GroupRideParticipant,
  type GroupRideSession,
  type GroupRideTransportCategory,
} from './groupRideTypes';

export interface CreateRideValidationErrors {
  name?: string;
  destination?: string;
  description?: string;
  transportCategory?: string;
  groupUsername?: string;
  groupPassword?: string;
  confirmGroupPassword?: string;
  joiningMethods?: string;
}

export interface CreateRideValidationResult {
  valid: boolean;
  errors: CreateRideValidationErrors;
  sanitized: {
    name: string;
    destination: string | null;
    description: string | null;
    transportCategory: GroupRideTransportCategory;
    groupUsername: string | null;
    groupPassword: string | null;
    allowQrJoining: boolean;
    allowCredentialJoining: boolean;
    allowFriendInvitations: boolean;
    maxParticipants: number;
    joiningPolicy: 'restricted';
  };
}

const VALID_TRANSPORT_CATEGORIES = new Set<GroupRideTransportCategory>(
  GROUP_RIDE_TRANSPORT_OPTIONS.map((opt) => opt.id)
);

const GROUP_USERNAME_REGEX = /^[a-z0-9_]{3,32}$/;

export function normalizeGroupUsername(raw: string): string {
  const trimmed = raw.trim();
  const withoutAt = trimmed.startsWith('@') ? trimmed.slice(1) : trimmed;
  return withoutAt.toLowerCase();
}

export function validateGroupUsername(raw: string): string | null {
  const normalized = normalizeGroupUsername(raw);
  if (!normalized) {
    return 'Enter a Group Username so riders can identify your group.';
  }
  if (!GROUP_USERNAME_REGEX.test(normalized)) {
    return 'Group Username must be 3 to 32 letters, numbers, or underscores.';
  }
  return null;
}

export function validateGroupPassword(
  password: string,
  confirmPassword?: string
): { passwordError?: string; confirmError?: string } {
  const result: { passwordError?: string; confirmError?: string } = {};
  if (!password) {
    result.passwordError = 'Enter a Group Password when credential joining is enabled.';
  } else if (password.length < 6 || password.length > 128) {
    result.passwordError = 'Group Password must be between 6 and 128 characters.';
  }
  if (confirmPassword !== undefined && password !== confirmPassword) {
    result.confirmError = 'Group Passwords do not match.';
  }
  return result;
}

export function validateCreateRideInput(input: CreateGroupRideInput): CreateRideValidationResult {
  const errors: CreateRideValidationErrors = {};
  const trimmedName = input.name.trim();
  const trimmedDestination = input.destination.trim();
  const trimmedDescription = input.description.trim();

  const allowQrJoining = input.allowQrJoining ?? true;
  const allowFriendInvitations = input.allowFriendInvitations ?? true;
  const allowCredentialJoining =
    input.allowCredentialJoining ??
    Boolean(input.groupUsername?.trim() || input.groupPassword);

  if (!trimmedName) {
    errors.name = 'Enter a ride name so riders know which group they are joining.';
  } else if (trimmedName.length < 3) {
    errors.name = 'Ride name must be at least 3 characters.';
  } else if (trimmedName.length > 80) {
    errors.name = 'Ride name must be 80 characters or fewer.';
  }

  if (trimmedDestination.length > 120) {
    errors.destination = 'Destination must be 120 characters or fewer.';
  }

  if (trimmedDescription.length > 280) {
    errors.description = 'Description must be 280 characters or fewer.';
  }

  if (!VALID_TRANSPORT_CATEGORIES.has(input.transportCategory)) {
    errors.transportCategory = 'Select a supported transport category.';
  }

  let normalizedUsername: string | null = null;
  let cleanPassword: string | null = null;

  if (allowCredentialJoining) {
    const usernameErr = validateGroupUsername(input.groupUsername ?? '');
    if (usernameErr) {
      errors.groupUsername = usernameErr;
    } else {
      normalizedUsername = normalizeGroupUsername(input.groupUsername ?? '');
    }

    const pwCheck = validateGroupPassword(
      input.groupPassword ?? '',
      input.confirmGroupPassword
    );
    if (pwCheck.passwordError) {
      errors.groupPassword = pwCheck.passwordError;
    } else {
      cleanPassword = input.groupPassword ?? '';
    }
    if (pwCheck.confirmError) {
      errors.confirmGroupPassword = pwCheck.confirmError;
    }
  } else if (input.groupUsername?.trim()) {
    const usernameErr = validateGroupUsername(input.groupUsername);
    if (usernameErr) {
      errors.groupUsername = usernameErr;
    } else {
      normalizedUsername = normalizeGroupUsername(input.groupUsername);
    }
  }

  return {
    valid: Object.keys(errors).length === 0,
    errors,
    sanitized: {
      name: trimmedName,
      destination: trimmedDestination || null,
      description: trimmedDescription || null,
      transportCategory: VALID_TRANSPORT_CATEGORIES.has(input.transportCategory)
        ? input.transportCategory
        : 'motorcycle',
      groupUsername: normalizedUsername,
      groupPassword: cleanPassword,
      allowQrJoining,
      allowCredentialJoining,
      allowFriendInvitations,
      maxParticipants: GROUP_RIDE_MAX_PARTICIPANTS,
      joiningPolicy: 'restricted',
    },
  };
}

export function resolveCurrentRiderIdentity(auth: AuthState): {
  userId: string;
  displayName: string;
  username: string | null;
} {
  const userId = auth.userId?.trim() || 'signed-out-rider';
  const username = auth.profile?.username?.trim() || null;
  const displayName =
    auth.profile?.display_name?.trim() ||
    (username ? `@${username}` : 'You');

  return { userId, displayName, username };
}

export function createDraftGroupRideLobby(
  input: CreateGroupRideInput,
  auth: AuthState,
  nowIso = new Date().toISOString()
): GroupRideSession {
  const validated = validateCreateRideInput(input);
  const identity = resolveCurrentRiderIdentity(auth);

  const leader: GroupRideParticipant = {
    userId: identity.userId,
    displayName: identity.displayName,
    username: identity.username,
    role: 'leader',
    transportCategory: validated.sanitized.transportCategory,
    readiness: 'ready',
    isCurrentUser: true,
    joinedAtIso: nowIso,
  };

  return {
    id: `draft-ride-${Date.now().toString(36)}`,
    name: validated.sanitized.name || 'Untitled Ride',
    destination: validated.sanitized.destination,
    description: validated.sanitized.description,
    transportCategory: validated.sanitized.transportCategory,
    status: 'lobby',
    maxParticipants: GROUP_RIDE_MAX_PARTICIPANTS,
    joiningPolicy: 'restricted',
    isServerBacked: false,
    ownerUserId: identity.userId,
    leaderUserId: identity.userId,
    sweepUserId: null,
    groupUsername: validated.sanitized.groupUsername,
    hasPassword: validated.sanitized.allowCredentialJoining,
    allowQrJoining: validated.sanitized.allowQrJoining,
    allowCredentialJoining: validated.sanitized.allowCredentialJoining,
    allowFriendInvitations: validated.sanitized.allowFriendInvitations,
    qrActive: validated.sanitized.allowQrJoining,
    qrTokenVersion: validated.sanitized.allowQrJoining ? 1 : 0,
    pendingJoinRequestCount: 0,
    pendingFriendInviteCount: 0,
    participants: [leader],
    events: [],
    createdAtIso: nowIso,
    startedAtIso: null,
    endedAtIso: null,
  };
}

export function isUserLeader(
  ride: Pick<GroupRideSession, 'leaderUserId'>,
  currentUserId: string | null | undefined
): boolean {
  if (!currentUserId) return false;
  return ride.leaderUserId === currentUserId;
}

export function canManageLobby(
  ride: Pick<GroupRideSession, 'leaderUserId'>,
  currentUserId: string | null | undefined
): boolean {
  return isUserLeader(ride, currentUserId);
}

export function enforceLobbyParticipantCap(
  participants: readonly GroupRideParticipant[],
  maxParticipants = GROUP_RIDE_MAX_PARTICIPANTS
): GroupRideParticipant[] {
  const cappedLimit = Math.min(Math.max(1, maxParticipants), GROUP_RIDE_MAX_PARTICIPANTS);
  return participants.slice(0, cappedLimit);
}

export function resolveLobbyCapacitySummary(
  participantCount: number,
  maxParticipants = GROUP_RIDE_MAX_PARTICIPANTS
): {
  currentCount: number;
  maxCount: number;
  remainingSpots: number;
  isFull: boolean;
  label: string;
} {
  const maxCount = Math.min(Math.max(1, maxParticipants), GROUP_RIDE_MAX_PARTICIPANTS);
  const currentCount = Math.max(0, Math.min(participantCount, maxCount));
  const remainingSpots = Math.max(0, maxCount - currentCount);
  return {
    currentCount,
    maxCount,
    remainingSpots,
    isFull: currentCount >= maxCount,
    label: `${currentCount} / ${maxCount} riders`,
  };
}

export type DiscoverSubRoute =
  | 'discover'
  | 'group-ride'
  | 'group-ride-create'
  | 'group-ride-join'
  | 'group-ride-lobby'
  | 'group-ride-live'
  | 'group-ride-history-details';

export function resolveDiscoverBackAction(
  currentRoute: string,
  liveOrigin: 'group-ride-lobby' | 'group-ride' = 'group-ride-lobby'
): DiscoverSubRoute | null {
  switch (currentRoute) {
    case 'group-ride-live':
      return liveOrigin;
    case 'group-ride-lobby':
      return 'group-ride';
    case 'group-ride-create':
      return 'group-ride';
    case 'group-ride-join':
      return 'group-ride';
    case 'group-ride-history-details':
      return 'group-ride';
    case 'group-ride':
      return 'discover';
    case 'discover':
    default:
      return null;
  }
}

export function getTransportCategoryOption(category: GroupRideTransportCategory) {
  return (
    GROUP_RIDE_TRANSPORT_OPTIONS.find((item) => item.id === category) ??
    GROUP_RIDE_TRANSPORT_OPTIONS[0]
  );
}
