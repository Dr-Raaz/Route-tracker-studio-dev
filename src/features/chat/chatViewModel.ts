import type { AuthState } from '../../services/auth/authState';
import {
  canUseChat,
  type ConversationListItem,
} from '../../services/chat/chatService';
import type { FriendListItem } from '../../services/friends/friendsService';
import type {
  LocationShareSession,
  LocationShareStatus,
} from '../../services/locationSharing/locationSharingService';

export type ChatAccessState =
  | { kind: 'ready' }
  | { kind: 'loading'; title: string; description: string }
  | { kind: 'configuration-error'; title: string; description: string }
  | { kind: 'profile-incomplete'; title: string; description: string }
  | { kind: 'signed-out'; title: string; description: string };

export type ConversationLocationShareViewState =
  | {
      kind: 'none';
      canRequest: boolean;
    }
  | {
      kind: 'pending_outgoing';
      session: LocationShareSession;
      canRequest: false;
    }
  | {
      kind: 'pending_incoming';
      session: LocationShareSession;
      requesterName: string;
      canAccept: boolean;
      canDecline: boolean;
      canRequest: false;
    }
  | {
      kind: 'active';
      session: LocationShareSession;
      canRequest: false;
    }
  | {
      kind: 'declined';
      session: LocationShareSession;
      declinedByCurrentUser: boolean;
      canRequest: boolean;
    }
  | {
      kind: 'closed';
      status: 'expired' | 'ended' | 'canceled';
      session: LocationShareSession;
      canRequest: boolean;
    };

export function getChatAccessState(auth: AuthState): ChatAccessState {
  if (canUseChat(auth)) {
    return { kind: 'ready' };
  }

  if (auth.phase === 'loading') {
    return {
      kind: 'loading',
      title: 'Checking your account',
      description: 'Restoring your sign-in and profile before loading conversations.',
    };
  }

  if (auth.phase === 'configuration-error') {
    return {
      kind: 'configuration-error',
      title: 'Chat service unavailable',
      description: auth.error ?? 'Account services are not configured in this environment.',
    };
  }

  if (auth.phase === 'profile-setup') {
    return {
      kind: 'profile-incomplete',
      title: 'Finish creating your profile',
      description:
        'Choose your unique username in My Profile before messaging friends.',
    };
  }

  return {
    kind: 'signed-out',
    title: 'Sign in and create a profile to message friends',
    description:
      'Local GPS recording and journey history work without an account. Sign in with your email and set up a profile in My Profile to chat with friends.',
  };
}

function isTimestampExpired(isoTimestamp: string, nowMs: number): boolean {
  const expiresMs = Date.parse(isoTimestamp);
  return !Number.isFinite(expiresMs) || expiresMs <= nowMs;
}

export function getEffectiveLocationShareStatus(
  session: LocationShareSession,
  nowMs = Date.now()
): LocationShareStatus {
  if (
    (session.status === 'pending' || session.status === 'active') &&
    isTimestampExpired(session.expiresAt, nowMs)
  ) {
    return 'expired';
  }
  return session.status;
}

export function isLocationShareSessionActive(
  session: LocationShareSession,
  nowMs = Date.now(),
  familyPeerIds?: ReadonlySet<string>
): boolean {
  const canConnect = session.isFriend || Boolean(familyPeerIds?.has(session.peerUserId));
  if (!canConnect || !session.isActive) {
    return false;
  }
  return getEffectiveLocationShareStatus(session, nowMs) === 'active';
}

export function getActiveLocationShareSessionByPeer(
  sessions: readonly LocationShareSession[],
  nowMs = Date.now(),
  familyPeerIds?: ReadonlySet<string>
): Map<string, LocationShareSession> {
  const map = new Map<string, LocationShareSession>();
  for (const session of sessions) {
    if (isLocationShareSessionActive(session, nowMs, familyPeerIds) && !map.has(session.peerUserId)) {
      map.set(session.peerUserId, session);
    }
  }
  return map;
}

function compareSessionRecencyDesc(a: LocationShareSession, b: LocationShareSession): number {
  const timeA = Date.parse(a.requestedAt);
  const timeB = Date.parse(b.requestedAt);
  if (Number.isFinite(timeA) && Number.isFinite(timeB) && timeA !== timeB) {
    return timeB - timeA;
  }
  if (a.requestedAt !== b.requestedAt) {
    return a.requestedAt > b.requestedAt ? -1 : 1;
  }
  if (a.sessionId === b.sessionId) return 0;
  return a.sessionId > b.sessionId ? -1 : 1;
}

export function selectConversationLocationShareSession(
  sessions: readonly LocationShareSession[],
  peerUserId: string | null | undefined,
  nowMs = Date.now(),
  familyPeerIds?: ReadonlySet<string>
): LocationShareSession | null {
  if (!peerUserId) return null;
  const peerSessions = sessions.filter((item) => item.peerUserId === peerUserId);
  if (peerSessions.length === 0) return null;

  const sorted = [...peerSessions].sort((a, b) => {
    const aActive = isLocationShareSessionActive(a, nowMs, familyPeerIds) ? 1 : 0;
    const bActive = isLocationShareSessionActive(b, nowMs, familyPeerIds) ? 1 : 0;
    if (aActive !== bActive) return bActive - aActive;

    const aConnected = a.isFriend || Boolean(familyPeerIds?.has(a.peerUserId));
    const bConnected = b.isFriend || Boolean(familyPeerIds?.has(b.peerUserId));
    const aPending =
      aConnected && getEffectiveLocationShareStatus(a, nowMs) === 'pending' ? 1 : 0;
    const bPending =
      bConnected && getEffectiveLocationShareStatus(b, nowMs) === 'pending' ? 1 : 0;
    if (aPending !== bPending) return bPending - aPending;

    return compareSessionRecencyDesc(a, b);
  });

  return sorted[0] ?? null;
}

export function getConversationLocationShareViewState(
  session: LocationShareSession | null | undefined,
  currentUserId: string | null | undefined,
  isFriend: boolean,
  nowMs = Date.now(),
  isFamilyMember = false
): ConversationLocationShareViewState {
  const canConnect = isFriend || isFamilyMember;

  if (!session) {
    return {
      kind: 'none',
      canRequest: canConnect,
    };
  }

  const effectiveStatus = getEffectiveLocationShareStatus(session, nowMs);
  const sessionPeerAuthorized = session.isFriend || isFamilyMember;

  if (effectiveStatus === 'active' && session.isActive && sessionPeerAuthorized && canConnect) {
    return {
      kind: 'active',
      session,
      canRequest: false,
    };
  }

  if (effectiveStatus === 'pending' && sessionPeerAuthorized && canConnect) {
    const isRecipient = Boolean(currentUserId) && session.recipientId === currentUserId;
    if (isRecipient) {
      const canAccept = Boolean(session.canAccept);
      const canDecline = Boolean(session.canDecline);
      return {
        kind: 'pending_incoming',
        session,
        requesterName: session.peerDisplayName || `@${session.peerUsername}`,
        canAccept,
        canDecline,
        canRequest: false,
      };
    }

    return {
      kind: 'pending_outgoing',
      session,
      canRequest: false,
    };
  }

  if (effectiveStatus === 'declined') {
    return {
      kind: 'declined',
      session,
      declinedByCurrentUser: Boolean(currentUserId) && session.endedBy === currentUserId,
      canRequest: canConnect,
    };
  }

  return {
    kind: 'closed',
    status:
      effectiveStatus === 'ended' || effectiveStatus === 'canceled' ? effectiveStatus : 'expired',
    session,
    canRequest: canConnect,
  };
}

export function sortConversationsForList(
  conversations: readonly ConversationListItem[],
  options?: {
    activeSessionsByPeer?: ReadonlyMap<string, LocationShareSession>;
    familyPeerIds?: ReadonlySet<string>;
  }
): ConversationListItem[] {
  const activeByPeer = options?.activeSessionsByPeer;
  const familyPeerIds = options?.familyPeerIds;

  return [...conversations].sort((a, b) => {
    if (activeByPeer) {
      const aPinned =
        (a.isFriend || Boolean(familyPeerIds?.has(a.peerUserId))) &&
        activeByPeer.has(a.peerUserId)
          ? 1
          : 0;
      const bPinned =
        (b.isFriend || Boolean(familyPeerIds?.has(b.peerUserId))) &&
        activeByPeer.has(b.peerUserId)
          ? 1
          : 0;
      if (aPinned !== bPinned) {
        return bPinned - aPinned;
      }
    }

    const aAnchor = a.lastMessageCreatedAt ?? a.createdAt;
    const bAnchor = b.lastMessageCreatedAt ?? b.createdAt;
    const timeA = Date.parse(aAnchor);
    const timeB = Date.parse(bAnchor);
    if (Number.isFinite(timeA) && Number.isFinite(timeB) && timeA !== timeB) {
      return timeB - timeA;
    }
    if (aAnchor !== bAnchor) {
      return aAnchor > bAnchor ? -1 : 1;
    }
    if (a.conversationId === b.conversationId) return 0;
    return a.conversationId > b.conversationId ? -1 : 1;
  });
}

export function getStartableFriends(
  friends: readonly FriendListItem[],
  conversations: readonly ConversationListItem[]
): FriendListItem[] {
  const existingPeerIds = new Set(conversations.map((conv) => conv.peerUserId));
  return friends.filter((friend) => !existingPeerIds.has(friend.friendUserId));
}
