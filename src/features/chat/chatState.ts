import {
  getNextMessageCursor,
  mergeMessagesChronologically,
  type ChatMessage,
  type ConversationListItem,
  type MessagePageCursor,
  type MessagePageResult,
} from '../../services/chat/chatService';
import { sortConversationsForList } from './chatViewModel';

export interface ConversationThreadState {
  messages: ChatMessage[];
  hasMore: boolean;
  nextCursor: MessagePageCursor | null;
  loaded: boolean;
}

export const EMPTY_THREAD_STATE: ConversationThreadState = {
  messages: [],
  hasMore: false,
  nextCursor: null,
  loaded: false,
};

export function applyLatestMessagesPage(
  previous: ConversationThreadState | undefined,
  page: MessagePageResult
): ConversationThreadState {
  if (!previous || !previous.loaded || previous.messages.length === 0) {
    return {
      messages: page.messages,
      hasMore: page.hasMore,
      nextCursor: page.hasMore ? (page.nextCursor ?? getNextMessageCursor(page.messages)) : null,
      loaded: true,
    };
  }

  const merged = mergeMessagesChronologically(previous.messages, page.messages);
  const previousHadOlderHistory =
    previous.hasMore ||
    (page.messages.length > 0 && previous.messages[0].id !== page.messages[0].id);

  if (previousHadOlderHistory && previous.hasMore) {
    return {
      messages: merged,
      hasMore: true,
      nextCursor: getNextMessageCursor(merged),
      loaded: true,
    };
  }

  return {
    messages: merged,
    hasMore: page.hasMore && !previousHadOlderHistory ? true : previous.hasMore,
    nextCursor:
      previous.hasMore
        ? getNextMessageCursor(merged)
        : page.hasMore && !previousHadOlderHistory
          ? (page.nextCursor ?? getNextMessageCursor(merged))
          : null,
    loaded: true,
  };
}

export function applyOlderMessagesPage(
  previous: ConversationThreadState | undefined,
  page: MessagePageResult
): ConversationThreadState {
  const existing = previous?.messages ?? [];
  const merged = mergeMessagesChronologically(existing, page.messages);
  return {
    messages: merged,
    hasMore: page.hasMore,
    nextCursor: page.hasMore ? (page.nextCursor ?? getNextMessageCursor(merged)) : null,
    loaded: true,
  };
}

export function applySentMessageToThread(
  previous: ConversationThreadState | undefined,
  message: ChatMessage
): ConversationThreadState {
  const existing = previous?.messages ?? [];
  const merged = mergeMessagesChronologically(existing, [message]);
  return {
    messages: merged,
    hasMore: previous?.hasMore ?? false,
    nextCursor: previous?.hasMore ? getNextMessageCursor(merged) : null,
    loaded: true,
  };
}

export function applySentMessageToConversations(
  conversations: readonly ConversationListItem[],
  message: ChatMessage
): ConversationListItem[] {
  const updated = conversations.map((item) =>
    item.conversationId === message.conversationId
      ? {
          ...item,
          lastMessageId: message.id,
          lastMessageSenderId: message.senderId,
          lastMessageBody: message.body,
          lastMessageCreatedAt: message.createdAt,
          lastMessageType: message.messageType ?? 'text',
          lastReadAt: message.createdAt,
          unreadCount: 0,
        }
      : item
  );
  return sortConversationsForList(updated);
}

export function markConversationUnreadCleared(
  conversations: readonly ConversationListItem[],
  conversationId: string,
  readAt?: string
): ConversationListItem[] {
  return conversations.map((item) =>
    item.conversationId === conversationId
      ? {
          ...item,
          unreadCount: 0,
          lastReadAt: readAt ?? item.lastReadAt,
        }
      : item
  );
}
