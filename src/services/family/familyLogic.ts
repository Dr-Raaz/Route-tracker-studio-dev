import type { AuthState } from '../auth/authState';

export const FAMILY_CONSENT_VERSION = 'family-consent-v1';

export const FAMILY_CONSENT_NON_CLAIM =
  'Family membership does not verify biological parenthood or legal guardianship.';

export interface FamilyConsentDisclosureItem {
  id: string;
  title: string;
  body: string;
}

export const FAMILY_CONSENT_DISCLOSURES: readonly FamilyConsentDisclosureItem[] = [
  {
    id: 'view-available-location',
    title: 'Inviter can view your available location',
    body: 'Once you join, the inviting Family member can view your available live location inside the Family experience.',
  },
  {
    id: 'ongoing-without-repeated-requests',
    title: 'Ongoing sharing without repeated prompts',
    body: 'Location sharing through this Family connection remains ongoing and does not require accepting repeated location-sharing requests each time.',
  },
  {
    id: 'background-and-device-limits',
    title: 'Background updates and device conditions',
    body: 'Location updates may continue when ChaTrack is minimized, subject to device location permissions, OS background restrictions, battery optimization, and network connectivity.',
  },
  {
    id: 'family-feature-access',
    title: 'Access through Family safety and chat',
    body: 'The inviting Family member can view your available location through their Family member view and directly from your Family conversation.',
  },
  {
    id: 'no-automatic-reciprocal-access',
    title: 'One-way access only',
    body: 'Accepting this invitation does not automatically grant you access to view the inviter’s location.',
  },
  {
    id: 'normal-chat-request-still-available',
    title: 'Separate requests remain available in normal Chat',
    body: 'You can still send a separate one-off live location request to the inviter through normal Chat whenever you need to ask for their location.',
  },
  {
    id: 'family-chat-experience',
    title: 'Access to Family chat',
    body: 'Joining connects both accounts so you can message each other using ChaTrack’s existing chat experience without adding an ordinary friend link.',
  },
  {
    id: 'revocation-safeguards',
    title: 'Revoking membership and safeguards',
    body: 'Family membership and location-sharing permissions can be revoked from Family settings, subject to guardian or age-related safeguards where applicable.',
  },
];

export const FAMILY_CONSENT_SUMMARY = [
  FAMILY_CONSENT_NON_CLAIM,
  ...FAMILY_CONSENT_DISCLOSURES.map((item, idx) => `${idx + 1}. ${item.title}: ${item.body}`),
].join(' ');

export const FAMILY_LOCATION_CURRENT_MAX_AGE_MS = 2 * 60 * 1000;

export interface FamilyLocationSnapshotLike {
  subjectUserId: string;
  latitude: number | null;
  longitude: number | null;
  accuracyMeters: number | null;
  heading: number | null;
  speedMetersPerSecond: number | null;
  capturedAt: string | null;
  updatedAt: string | null;
  peerLastSeenAt: string | null;
  serverNow: string;
  isLocationPaused?: boolean;
  locationPausedAt?: string | null;
  locationResumedAt?: string | null;
}

export type FamilyLocationFreshnessStatus = 'current' | 'stale' | 'unavailable' | 'offline' | 'paused';

export interface FamilyLocationClassification {
  status: FamilyLocationFreshnessStatus;
  label: string;
  description: string;
  hasCoordinates: boolean;
  lastUpdatedIso: string | null;
  ageSeconds: number | null;
}

export type ConversationEarthButtonMode =
  | 'hidden'
  | 'family_direct_map'
  | 'normal_location_share';

export interface FamilyPeerRelationship {
  membershipId: string;
  groupId: string;
  groupName: string;
  isFamilyMember: true;
  canViewPeerLocation: boolean;
  isSharingWithPeer: boolean;
  isLocationPaused?: boolean;
  locationPausedAt?: string | null;
  locationResumedAt?: string | null;
  joinedAt: string;
}

export function canUseFamily(auth: AuthState): boolean {
  return auth.phase === 'authenticated' && Boolean(auth.userId) && Boolean(auth.profile);
}

export function hasValidFamilyCoordinates(
  snapshot: Pick<FamilyLocationSnapshotLike, 'latitude' | 'longitude'> | null | undefined
): boolean {
  if (!snapshot) return false;
  return (
    typeof snapshot.latitude === 'number' &&
    typeof snapshot.longitude === 'number' &&
    Number.isFinite(snapshot.latitude) &&
    Number.isFinite(snapshot.longitude) &&
    snapshot.latitude >= -90 &&
    snapshot.latitude <= 90 &&
    snapshot.longitude >= -180 &&
    snapshot.longitude <= 180
  );
}

export function formatExactTimestamp(isoTimestamp: string | null | undefined): string {
  if (!isoTimestamp) return 'No location timestamp yet';
  const parsed = Date.parse(isoTimestamp);
  if (!Number.isFinite(parsed)) return 'Timestamp unavailable';
  try {
    return new Intl.DateTimeFormat(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).format(new Date(parsed));
  } catch {
    return new Date(parsed).toISOString();
  }
}

export function formatRelativeAgeLabel(ageSeconds: number | null): string {
  if (ageSeconds === null || !Number.isFinite(ageSeconds)) return 'No updates yet';
  if (ageSeconds < 10) return 'Just now';
  if (ageSeconds < 60) return `${ageSeconds}s ago`;
  const minutes = Math.floor(ageSeconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

export function classifyFamilyLocationStatus(params: {
  snapshot: FamilyLocationSnapshotLike | null;
  fetchedAtClientMs?: number | null;
  isViewerOnline: boolean;
  isLoading: boolean;
  error: string | null;
  nowMs?: number;
  isPaused?: boolean;
  pausedAt?: string | null;
  resumedAt?: string | null;
}): FamilyLocationClassification {
  const {
    snapshot,
    fetchedAtClientMs = null,
    isViewerOnline,
    isLoading,
    error,
    nowMs = Date.now(),
    isPaused,
    pausedAt,
    resumedAt,
  } = params;

  const effectivePaused = Boolean(isPaused ?? snapshot?.isLocationPaused);
  const effectivePausedAt = pausedAt ?? snapshot?.locationPausedAt ?? null;
  const effectiveResumedAt = resumedAt ?? snapshot?.locationResumedAt ?? null;

  if (effectivePaused) {
    return {
      status: 'paused',
      label: 'Location paused',
      description: 'Family location updates are paused by the Family organizer.',
      hasCoordinates: false,
      lastUpdatedIso: effectivePausedAt,
      ageSeconds: null,
    };
  }

  const hasCoords = hasValidFamilyCoordinates(snapshot);
  const capturedAt = hasCoords ? snapshot?.capturedAt ?? null : null;
  const capturedMs = capturedAt ? Date.parse(capturedAt) : Number.NaN;

  let ageSeconds: number | null = null;
  if (snapshot && Number.isFinite(capturedMs)) {
    const serverNowMs = Date.parse(snapshot.serverNow);
    const referenceNowMs =
      Number.isFinite(serverNowMs) && fetchedAtClientMs !== null && Number.isFinite(fetchedAtClientMs)
        ? serverNowMs + Math.max(0, nowMs - fetchedAtClientMs)
        : Number.isFinite(serverNowMs)
          ? serverNowMs
          : nowMs;
    ageSeconds = Math.max(0, Math.floor((referenceNowMs - capturedMs) / 1000));
  }

  if (!isViewerOnline) {
    return {
      status: 'offline',
      label: 'Offline',
      description: capturedAt
        ? 'You are offline. Showing the last fetched coordinate — live updates will resume when back online.'
        : 'You are offline. Connect to the internet to check Family location updates.',
      hasCoordinates: hasCoords,
      lastUpdatedIso: capturedAt,
      ageSeconds,
    };
  }

  if (!hasCoords || !capturedAt || !Number.isFinite(capturedMs)) {
    if (isLoading && !error) {
      return {
        status: 'unavailable',
        label: 'Checking location…',
        description: 'Requesting the latest Family location from the server.',
        hasCoordinates: false,
        lastUpdatedIso: null,
        ageSeconds: null,
      };
    }

    if (effectiveResumedAt && !error) {
      return {
        status: 'unavailable',
        label: 'Location unavailable',
        description:
          'Family location updates resumed. Waiting for a fresh location update from the member’s device.',
        hasCoordinates: false,
        lastUpdatedIso: null,
        ageSeconds: null,
      };
    }

    return {
      status: 'unavailable',
      label: 'Location unavailable',
      description:
        error ??
        'No location has been reported yet. Updates appear when the member’s device has GPS access and network connectivity.',
      hasCoordinates: false,
      lastUpdatedIso: null,
      ageSeconds: null,
    };
  }

  const ageMs = (ageSeconds ?? 0) * 1000;
  if (ageMs > FAMILY_LOCATION_CURRENT_MAX_AGE_MS) {
    return {
      status: 'stale',
      label: 'Stale location',
      description:
        'This position is older than 2 minutes and may not reflect their current location (device may be offline, paused by OS battery rules, or without GPS signal).',
      hasCoordinates: true,
      lastUpdatedIso: capturedAt,
      ageSeconds,
    };
  }

  return {
    status: 'current',
    label: 'Current location',
    description: 'Recent live position received from their device.',
    hasCoordinates: true,
    lastUpdatedIso: capturedAt,
    ageSeconds,
  };
}

export function resolveConversationEarthButtonMode(params: {
  isFriend: boolean;
  isFamilyMember: boolean;
  canViewPeerFamilyLocation: boolean;
}): ConversationEarthButtonMode {
  if (params.canViewPeerFamilyLocation) {
    return 'family_direct_map';
  }
  if (params.isFriend || params.isFamilyMember) {
    return 'normal_location_share';
  }
  return 'hidden';
}

export function buildFamilyPeerLookup<
  T extends {
    membershipId: string;
    groupId: string;
    groupName: string;
    peerUserId: string;
    canViewPeerLocation: boolean;
    isSharingWithPeer: boolean;
    isLocationPaused?: boolean;
    locationPausedAt?: string | null;
    locationResumedAt?: string | null;
    joinedAt: string;
  },
>(memberships: readonly T[]): Record<string, FamilyPeerRelationship> {
  const map: Record<string, FamilyPeerRelationship> = {};
  for (const item of memberships) {
    const existing = map[item.peerUserId];
    map[item.peerUserId] = {
      membershipId: existing?.membershipId ?? item.membershipId,
      groupId: existing?.groupId ?? item.groupId,
      groupName: existing?.groupName ?? item.groupName,
      isFamilyMember: true,
      canViewPeerLocation: Boolean(existing?.canViewPeerLocation || item.canViewPeerLocation),
      isSharingWithPeer: Boolean(existing?.isSharingWithPeer || item.isSharingWithPeer),
      isLocationPaused: existing
        ? Boolean(existing.isLocationPaused && item.isLocationPaused)
        : Boolean(item.isLocationPaused),
      locationPausedAt: existing?.locationPausedAt ?? item.locationPausedAt ?? null,
      locationResumedAt: existing?.locationResumedAt ?? item.locationResumedAt ?? null,
      joinedAt: existing?.joinedAt ?? item.joinedAt,
    };
  }
  return map;
}
