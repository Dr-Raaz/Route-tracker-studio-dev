import type { AuthState } from '../../services/auth/authState';
import {
  canUseChat,
  type ConversationListItem,
} from '../../services/chat/chatService';
import type { FriendListItem } from '../../services/friends/friendsService';

export type ChatAccessState =
  | { kind: 'ready' }
  | { kind: 'loading'; title: string; description: string }
  | { kind: 'configuration-error'; title: string; description: string }
  | { kind: 'profile-incomplete'; title: string; description: string }
  | { kind: 'signed-out'; title: string; description: string };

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

export function sortConversationsForList(
  conversations: readonly ConversationListItem[]
): ConversationListItem[] {
  return [...conversations].sort((a, b) => {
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
