import type { ConversationListItem } from '../chat/chatService';
import type { FriendRequestItem } from '../friends/friendsService';

export interface NotificationTrackerState {
  hydratedConversations: boolean;
  hydratedFriendRequests: boolean;
  seenMessageIds: Set<string>;
  seenIncomingRequestIds: Set<string>;
}

export interface ConversationNotificationContext {
  currentUserId: string | null;
  activeConversationId: string | null;
  isConversationVisible: boolean;
}

export interface ConversationNotificationOutcome {
  hasUnreadChat: boolean;
  shouldPlayChatSound: boolean;
  triggeredMessageIds: string[];
}

export interface FriendNotificationOutcome {
  hasPendingFriendRequests: boolean;
  shouldPlayFriendRequestSound: boolean;
  triggeredRequestIds: string[];
}

export function createNotificationTrackerState(): NotificationTrackerState {
  return {
    hydratedConversations: false,
    hydratedFriendRequests: false,
    seenMessageIds: new Set<string>(),
    seenIncomingRequestIds: new Set<string>(),
  };
}

export function hasUnreadIncomingMessages(conversations: readonly ConversationListItem[]): boolean {
  return conversations.some((conv) => conv.unreadCount > 0);
}

export function hasPendingIncomingFriendRequests(requests: readonly FriendRequestItem[]): boolean {
  return requests.some((req) => req.direction === 'incoming' && req.status === 'pending');
}

export function markNotificationMessageSeen(
  state: NotificationTrackerState,
  messageId: string | null | undefined
): void {
  if (typeof messageId === 'string' && messageId.trim().length > 0) {
    state.seenMessageIds.add(messageId);
  }
}

export function reconcileConversationNotifications(
  state: NotificationTrackerState,
  conversations: readonly ConversationListItem[],
  context: ConversationNotificationContext
): ConversationNotificationOutcome {
  const hasUnreadChat = hasUnreadIncomingMessages(conversations);

  if (!state.hydratedConversations) {
    state.hydratedConversations = true;
    for (const conv of conversations) {
      markNotificationMessageSeen(state, conv.lastMessageId);
    }
    return {
      hasUnreadChat,
      shouldPlayChatSound: false,
      triggeredMessageIds: [],
    };
  }

  const triggeredMessageIds: string[] = [];

  for (const conv of conversations) {
    const messageId = conv.lastMessageId;
    if (!messageId) continue;

    const alreadySeen = state.seenMessageIds.has(messageId);
    state.seenMessageIds.add(messageId);

    if (alreadySeen) continue;
    if (conv.unreadCount <= 0) continue;
    if (conv.mutedUntil && Date.parse(conv.mutedUntil) > Date.now()) continue;
    if (context.currentUserId && conv.lastMessageSenderId === context.currentUserId) continue;

    const activelyReadingConversation =
      context.isConversationVisible && context.activeConversationId === conv.conversationId;
    if (activelyReadingConversation) continue;

    triggeredMessageIds.push(messageId);
  }

  return {
    hasUnreadChat,
    shouldPlayChatSound: triggeredMessageIds.length > 0,
    triggeredMessageIds,
  };
}

export function reconcileFriendRequestNotifications(
  state: NotificationTrackerState,
  requests: readonly FriendRequestItem[]
): FriendNotificationOutcome {
  const incomingPending = requests.filter(
    (req) => req.direction === 'incoming' && req.status === 'pending'
  );
  const hasPendingFriendRequests = incomingPending.length > 0;

  if (!state.hydratedFriendRequests) {
    state.hydratedFriendRequests = true;
    for (const req of incomingPending) {
      state.seenIncomingRequestIds.add(req.requestId);
    }
    return {
      hasPendingFriendRequests,
      shouldPlayFriendRequestSound: false,
      triggeredRequestIds: [],
    };
  }

  const triggeredRequestIds: string[] = [];
  for (const req of incomingPending) {
    if (!state.seenIncomingRequestIds.has(req.requestId)) {
      state.seenIncomingRequestIds.add(req.requestId);
      triggeredRequestIds.push(req.requestId);
    }
  }

  return {
    hasPendingFriendRequests,
    shouldPlayFriendRequestSound: triggeredRequestIds.length > 0,
    triggeredRequestIds,
  };
}
