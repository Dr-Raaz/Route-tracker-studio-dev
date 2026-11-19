import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChatMessage, ConversationListItem } from '../../services/chat/chatService';
import {
  applyLatestMessagesPage,
  applyOlderMessagesPage,
  applySentMessageToConversations,
  applySentMessageToThread,
  markConversationUnreadCleared,
  type ConversationThreadState,
} from './chatState';

function makeMessage(id: string, createdAt: string, body = `msg-${id}`): ChatMessage {
  return {
    id,
    conversationId: 'conv-1',
    senderId: 'user-a',
    body,
    createdAt,
  };
}

function makeConversation(overrides: Partial<ConversationListItem> = {}): ConversationListItem {
  return {
    conversationId: 'conv-1',
    peerUserId: 'user-b',
    peerUsername: 'bob',
    peerDisplayName: 'Bob',
    isFriend: true,
    lastMessageId: null,
    lastMessageSenderId: null,
    lastMessageBody: null,
    lastMessageCreatedAt: null,
    lastReadAt: null,
    unreadCount: 0,
    createdAt: '2026-11-19T10:00:00Z',
    ...overrides,
  };
}

test('applyLatestMessagesPage initializes unloaded thread and preserves cursor when hasMore is true', () => {
  const m2 = makeMessage('m2', '2026-11-19T10:02:00Z');
  const m3 = makeMessage('m3', '2026-11-19T10:03:00Z');
  const next = applyLatestMessagesPage(undefined, {
    messages: [m2, m3],
    hasMore: true,
    nextCursor: { beforeCreatedAt: m2.createdAt, beforeId: m2.id },
  });

  assert.equal(next.loaded, true);
  assert.equal(next.hasMore, true);
  assert.deepEqual(
    next.messages.map((m) => m.id),
    ['m2', 'm3']
  );
  assert.deepEqual(next.nextCursor, { beforeCreatedAt: m2.createdAt, beforeId: m2.id });
});

test('applyLatestMessagesPage keeps older loaded history and existing hasMore cursor on refresh', () => {
  const m1 = makeMessage('m1', '2026-11-19T10:01:00Z');
  const m2 = makeMessage('m2', '2026-11-19T10:02:00Z');
  const m3 = makeMessage('m3', '2026-11-19T10:03:00Z');

  const existing: ConversationThreadState = {
    messages: [m1, m2],
    hasMore: true,
    nextCursor: { beforeCreatedAt: m1.createdAt, beforeId: m1.id },
    loaded: true,
  };

  const refreshed = applyLatestMessagesPage(existing, {
    messages: [m2, m3],
    hasMore: true,
    nextCursor: { beforeCreatedAt: m2.createdAt, beforeId: m2.id },
  });

  assert.deepEqual(
    refreshed.messages.map((m) => m.id),
    ['m1', 'm2', 'm3']
  );
  assert.equal(refreshed.hasMore, true);
  assert.deepEqual(refreshed.nextCursor, { beforeCreatedAt: m1.createdAt, beforeId: m1.id });
});

test('applyOlderMessagesPage prepends older messages and updates hasMore/nextCursor', () => {
  const m1 = makeMessage('m1', '2026-11-19T10:01:00Z');
  const m2 = makeMessage('m2', '2026-11-19T10:02:00Z');
  const m3 = makeMessage('m3', '2026-11-19T10:03:00Z');

  const existing: ConversationThreadState = {
    messages: [m2, m3],
    hasMore: true,
    nextCursor: { beforeCreatedAt: m2.createdAt, beforeId: m2.id },
    loaded: true,
  };

  const next = applyOlderMessagesPage(existing, {
    messages: [m1],
    hasMore: false,
    nextCursor: null,
  });

  assert.deepEqual(
    next.messages.map((m) => m.id),
    ['m1', 'm2', 'm3']
  );
  assert.equal(next.hasMore, false);
  assert.equal(next.nextCursor, null);
});

test('applySentMessageToThread and applySentMessageToConversations update thread and promote conversation', () => {
  const c1 = makeConversation({
    conversationId: 'conv-1',
    lastMessageCreatedAt: '2026-11-19T10:01:00Z',
    unreadCount: 2,
  });
  const c2 = makeConversation({
    conversationId: 'conv-2',
    peerUserId: 'user-c',
    peerUsername: 'carol',
    lastMessageCreatedAt: '2026-11-19T10:05:00Z',
  });

  const sent = makeMessage('m9', '2026-11-19T10:10:00Z', 'On my way');
  const thread = applySentMessageToThread(undefined, sent);
  assert.equal(thread.messages.length, 1);
  assert.equal(thread.messages[0].body, 'On my way');

  const sorted = applySentMessageToConversations([c1, c2], sent);
  assert.deepEqual(
    sorted.map((c) => c.conversationId),
    ['conv-1', 'conv-2']
  );
  assert.equal(sorted[0].lastMessageBody, 'On my way');
  assert.equal(sorted[0].unreadCount, 0);
});

test('markConversationUnreadCleared zeroes unreadCount for target conversation only', () => {
  const c1 = makeConversation({ conversationId: 'conv-1', unreadCount: 3 });
  const c2 = makeConversation({ conversationId: 'conv-2', unreadCount: 1 });

  const next = markConversationUnreadCleared([c1, c2], 'conv-1', '2026-11-19T10:12:00Z');
  assert.equal(next[0].unreadCount, 0);
  assert.equal(next[0].lastReadAt, '2026-11-19T10:12:00Z');
  assert.equal(next[1].unreadCount, 1);
});
