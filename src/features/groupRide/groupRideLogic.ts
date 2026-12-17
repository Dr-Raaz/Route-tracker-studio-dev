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
}

export interface CreateRideValidationResult {
  valid: boolean;
  errors: CreateRideValidationErrors;
  sanitized: {
    name: string;
    destination: string | null;
    description: string | null;
    transportCategory: GroupRideTransportCategory;
    maxParticipants: number;
    joiningPolicy: 'invitation-only';
  };
}

const VALID_TRANSPORT_CATEGORIES = new Set<GroupRideTransportCategory>(
  GROUP_RIDE_TRANSPORT_OPTIONS.map((opt) => opt.id)
);

export function validateCreateRideInput(input: CreateGroupRideInput): CreateRideValidationResult {
  const errors: CreateRideValidationErrors = {};
  const trimmedName = input.name.trim();
  const trimmedDestination = input.destination.trim();
  const trimmedDescription = input.description.trim();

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
      maxParticipants: GROUP_RIDE_MAX_PARTICIPANTS,
      joiningPolicy: 'invitation-only',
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
    joiningPolicy: 'invitation-only',
    isServerBacked: false,
    ownerUserId: identity.userId,
    leaderUserId: identity.userId,
    sweepUserId: null,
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

export type JoinInvitationOutcome =
  | {
      status: 'empty';
      title: string;
      message: string;
    }
  | {
      status: 'permission-required';
      title: string;
      message: string;
    }
  | {
      status: 'access-denied';
      title: string;
      message: string;
    }
  | {
      status: 'invalid-format';
      title: string;
      message: string;
    }
  | {
      status: 'ready';
      extractedToken: string;
    };

const BARE_NUMERIC_RIDE_ID_PATTERN = /^\d{1,12}$/;
const BARE_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INVITE_CODE_PATTERN = /^[A-Z0-9]{3,4}(?:-?[A-Z0-9]{4}){1,4}$/i;
const OPAQUE_TOKEN_PATTERN = /^gri_[A-Za-z0-9_-]{24,128}$/;

export function extractTokenFromInviteUrl(rawUrl: string): {
  isUrl: boolean;
  hasRideIdOnlyParam: boolean;
  token: string | null;
} {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { isUrl: false, hasRideIdOnlyParam: false, token: null };
  }

  if (
    parsed.protocol !== 'https:' &&
    parsed.protocol !== 'http:' &&
    parsed.protocol !== 'com.wayline.gps:'
  ) {
    return { isUrl: true, hasRideIdOnlyParam: false, token: null };
  }

  const tokenParam =
    parsed.searchParams.get('grInvite') ||
    parsed.searchParams.get('invite') ||
    parsed.searchParams.get('token') ||
    parsed.searchParams.get('code');

  if (tokenParam && tokenParam.trim().length >= 8) {
    const trimmedParam = tokenParam.trim();
    if (
      BARE_NUMERIC_RIDE_ID_PATTERN.test(trimmedParam) ||
      BARE_UUID_PATTERN.test(trimmedParam)
    ) {
      return { isUrl: true, hasRideIdOnlyParam: true, token: null };
    }
    return { isUrl: true, hasRideIdOnlyParam: false, token: trimmedParam };
  }

  const pathMatch = parsed.pathname.match(/\/(?:invite|join)\/([A-Za-z0-9_-]{8,128})\/?$/i);
  if (pathMatch?.[1]) {
    if (
      BARE_NUMERIC_RIDE_ID_PATTERN.test(pathMatch[1]) ||
      BARE_UUID_PATTERN.test(pathMatch[1])
    ) {
      return { isUrl: true, hasRideIdOnlyParam: true, token: null };
    }
    return { isUrl: true, hasRideIdOnlyParam: false, token: pathMatch[1] };
  }

  if (parsed.searchParams.has('rideId') || parsed.searchParams.has('ride_id')) {
    return { isUrl: true, hasRideIdOnlyParam: true, token: null };
  }

  return { isUrl: true, hasRideIdOnlyParam: false, token: null };
}

export function parseIncomingGroupRideInviteUrl(rawUrl: string): string | null {
  const parsed = extractTokenFromInviteUrl(rawUrl);
  return parsed.isUrl && !parsed.hasRideIdOnlyParam ? parsed.token : null;
}

export function validateJoinRideInvitation(params: {
  mode: 'code' | 'link';
  rawValue: string;
  authPhase: AuthState['phase'];
}): JoinInvitationOutcome {
  const trimmed = params.rawValue.trim();

  if (!trimmed) {
    return {
      status: 'empty',
      title: params.mode === 'code' ? 'Invitation code required' : 'Invitation link required',
      message:
        params.mode === 'code'
          ? 'Enter the invitation code shared by the ride leader.'
          : 'Paste an invitation link shared by the ride leader.',
    };
  }

  if (params.authPhase === 'signed-out' || params.authPhase === 'profile-setup') {
    return {
      status: 'permission-required',
      title: 'Sign in required to join rides',
      message:
        'Group Ride verification checks your account identity against the leader’s invitation. Sign in on My Profile before redeeming an invitation.',
    };
  }

  if (params.mode === 'code') {
    // Allow pasting a full link even while on the Code tab.
    if (/^(https?|com\.wayline\.gps):\/\//i.test(trimmed)) {
      const parsedFromLink = extractTokenFromInviteUrl(trimmed);
      if (parsedFromLink.hasRideIdOnlyParam) {
        return {
          status: 'access-denied',
          title: 'Access denied — missing invitation token',
          message:
            'Links containing only a ride ID are rejected. An authorized invitation token from the ride leader is required.',
        };
      }
      if (parsedFromLink.token) {
        return {
          status: 'ready',
          extractedToken: parsedFromLink.token,
        };
      }
    }

    if (
      BARE_NUMERIC_RIDE_ID_PATTERN.test(trimmed) ||
      BARE_UUID_PATTERN.test(trimmed)
    ) {
      return {
        status: 'access-denied',
        title: 'Access denied — invitation required',
        message:
          'This looks like a raw ride ID. Group Rides are strictly invitation-only and cannot be joined by ride ID alone.',
      };
    }

    if (OPAQUE_TOKEN_PATTERN.test(trimmed)) {
      return {
        status: 'ready',
        extractedToken: trimmed,
      };
    }

    if (!INVITE_CODE_PATTERN.test(trimmed)) {
      return {
        status: 'invalid-format',
        title: 'Invalid invitation code format',
        message:
          'Enter the invitation code provided by the ride leader (for example, GRP-84K2-91MZ-7X3Q).',
      };
    }

    return {
      status: 'ready',
      extractedToken: trimmed.toUpperCase(),
    };
  }

  const parsedUrl = extractTokenFromInviteUrl(trimmed);
  if (!parsedUrl.isUrl) {
    return {
      status: 'invalid-format',
      title: 'Invalid invitation link',
      message:
        'Paste a valid ChaTrack invitation URL containing an invitation token.',
    };
  }

  if (parsedUrl.hasRideIdOnlyParam) {
    return {
      status: 'access-denied',
      title: 'Access denied — missing invitation token',
      message:
        'Links containing only a ride ID are rejected. An authorized invitation token from the ride leader is required.',
    };
  }

  if (!parsedUrl.token) {
    return {
      status: 'invalid-format',
      title: 'Invitation token not found in link',
      message:
        'Make sure you copied the full invitation link including its invite token.',
    };
  }

  return {
    status: 'ready',
    extractedToken: parsedUrl.token,
  };
}

export type DiscoverSubRoute =
  | 'discover'
  | 'group-ride'
  | 'group-ride-create'
  | 'group-ride-join'
  | 'group-ride-lobby'
  | 'group-ride-live';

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
