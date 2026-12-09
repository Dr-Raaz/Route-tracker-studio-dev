import {
  getNextMessageCursor,
  isOptimisticLocalMessage,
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
  const optimisticPrevious = (previous?.messages ?? []).filter((msg) => isOptimisticLocalMessage(msg));

  if (!previous || !previous.loaded || previous.messages.length === 0) {
    const messages =
      optimisticPrevious.length > 0
        ? mergeMessagesChronologically(page.messages, optimisticPrevious)
        : page.messages;
    return {
      messages,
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

export function upsertOptimisticMediaMessage(
  previous: ConversationThreadState | undefined,
  optimisticMessage: ChatMessage
): ConversationThreadState {
  const existing = previous?.messages ?? [];
  const merged = mergeMessagesChronologically(existing, [optimisticMessage]);
  return {
    messages: merged,
    hasMore: previous?.hasMore ?? false,
    nextCursor: previous?.nextCursor ?? (previous?.hasMore ? getNextMessageCursor(merged) : null),
    loaded: previous?.loaded ?? true,
  };
}

export function updateOptimisticMediaMessage(
  previous: ConversationThreadState | undefined,
  localId: string,
  patch: Partial<
    Pick<
      ChatMessage,
      'localUploadStatus' | 'localUploadProgress' | 'localUploadError' | 'mediaPath' | 'localPreviewUrl'
    >
  >
): ConversationThreadState | undefined {
  if (!previous) return previous;
  let changed = false;
  const messages = previous.messages.map((msg) => {
    if (msg.id !== localId) return msg;
    changed = true;
    return { ...msg, ...patch };
  });
  return changed ? { ...previous, messages } : previous;
}

export function patchThreadMessageMetadata(
  previous: ConversationThreadState | undefined,
  messageId: string,
  patch: Partial<
    Pick<
      ChatMessage,
      'downloadedAt' | 'cloudDeletedAt' | 'cloudExpiresAt' | 'fileName' | 'fileSizeBytes'
    >
  >
): ConversationThreadState | undefined {
  if (!previous) return previous;
  let changed = false;
  const messages = previous.messages.map((msg) => {
    if (msg.id !== messageId) return msg;
    changed = true;
    return { ...msg, ...patch };
  });
  return changed ? { ...previous, messages } : previous;
}

export function patchThreadMessageReactions(
  previous: ConversationThreadState | undefined,
  messageId: string,
  reactions: ChatMessage['reactions']
): ConversationThreadState | undefined {
  if (!previous) return previous;
  let changed = false;
  const messages = previous.messages.map((msg) => {
    if (msg.id !== messageId) return msg;
    changed = true;
    return { ...msg, reactions: reactions ?? [] };
  });
  return changed ? { ...previous, messages } : previous;
}

export function reconcileOptimisticMediaMessage(
  previous: ConversationThreadState | undefined,
  localId: string,
  serverMessage: ChatMessage
): ConversationThreadState {
  const remaining = (previous?.messages ?? []).filter((msg) => msg.id !== localId);
  const merged = mergeMessagesChronologically(remaining, [serverMessage]);
  return {
    messages: merged,
    hasMore: previous?.hasMore ?? false,
    nextCursor: previous?.hasMore ? getNextMessageCursor(merged) : null,
    loaded: true,
  };
}

export function removeOptimisticMediaMessage(
  previous: ConversationThreadState | undefined,
  localId: string
): ConversationThreadState | undefined {
  if (!previous) return previous;
  const messages = previous.messages.filter((msg) => msg.id !== localId);
  if (messages.length === previous.messages.length) return previous;
  return {
    ...previous,
    messages,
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
