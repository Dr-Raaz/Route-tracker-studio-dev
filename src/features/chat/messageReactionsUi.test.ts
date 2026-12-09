import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ChatMessage, ConversationListItem } from '../../services/chat/chatService';
import { ConversationScreen } from './ConversationScreen';
import { MessageReactionCounters } from './MessageReactionCounters';
import { MessageReactionOverlay } from './MessageReactionOverlay';

function makeConversation(overrides: Partial<ConversationListItem> = {}): ConversationListItem {
  return {
    conversationId: 'conv-react-1',
    peerUserId: 'user-bob',
    peerUsername: 'bob',
    peerDisplayName: 'Bob',
    isFriend: true,
    lastMessageId: 'm-text',
    lastMessageSenderId: 'user-bob',
    lastMessageBody: 'Hey there',
    lastMessageCreatedAt: '2026-12-09T10:00:00.000Z',
    lastReadAt: null,
    unreadCount: 0,
    createdAt: '2026-12-09T09:00:00.000Z',
    ...overrides,
  };
}

function makeMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: 'm-1',
    conversationId: 'conv-react-1',
    senderId: 'user-alice',
    body: 'Hello Wayline!',
    createdAt: '2026-12-09T10:00:00.000Z',
    deliveryState: 'read',
    ...overrides,
  };
}

test('MessageReactionCounters renders total counts, reactedByMe flag, and returns empty when no reactions exist', () => {
  const emptyHtml = renderToStaticMarkup(
    React.createElement(MessageReactionCounters, {
      messageId: 'm-empty',
      reactions: [],
      isOwn: true,
    })
  );
  assert.equal(emptyHtml, '');

  const populatedHtml = renderToStaticMarkup(
    React.createElement(MessageReactionCounters, {
      messageId: 'm-pop',
      isOwn: false,
      onToggleReaction: () => undefined,
      reactions: [
        { emoji: '❤️', count: 2, reactedByMe: true },
        { emoji: '😂', count: 1, reactedByMe: false },
      ],
    })
  );

  assert.ok(populatedHtml.includes('data-testid="message-reactions-m-pop"'));
  assert.ok(populatedHtml.includes('data-testid="message-reaction-chip-m-pop-❤️"'));
  assert.ok(populatedHtml.includes('data-reacted-by-me="true"'));
  assert.ok(populatedHtml.includes('data-testid="message-reaction-chip-m-pop-😂"'));
  assert.ok(populatedHtml.includes('data-reacted-by-me="false"'));
  assert.ok(populatedHtml.includes('2'));
  assert.ok(populatedHtml.includes('1'));
});

test('MessageReactionOverlay preserves zero-shift hidden action menu in SSR with Copy gated cleanly', () => {
  const textHtml = renderToStaticMarkup(
    React.createElement(MessageReactionOverlay, {
      message: makeMessage({ id: 'm-txt' }),
      isOwn: true,
      isOpen: false,
      canCopy: true,
      bubbleElement: null,
      containerElement: null,
      onSelectEmoji: () => undefined,
      onReply: () => undefined,
      onCopy: () => undefined,
      onDelete: () => undefined,
      onClose: () => undefined,
    })
  );

  assert.ok(textHtml.includes('data-testid="message-actions"'));
  assert.ok(textHtml.includes('data-testid="copy-message-m-txt"'));
  assert.ok(textHtml.includes('Reply'));
  assert.ok(textHtml.includes('For me'));
  assert.ok(textHtml.includes('For both'));

  const mediaHtml = renderToStaticMarkup(
    React.createElement(MessageReactionOverlay, {
      message: makeMessage({ id: 'm-voice', messageType: 'voice' }),
      isOwn: false,
      isOpen: false,
      canCopy: false,
      bubbleElement: null,
      containerElement: null,
      onSelectEmoji: () => undefined,
      onReply: () => undefined,
      onCopy: () => undefined,
      onDelete: () => undefined,
      onClose: () => undefined,
    })
  );

  assert.ok(mediaHtml.includes('data-testid="message-actions"'));
  assert.ok(!mediaHtml.includes('data-testid="copy-message-m-voice"'));
});

test('ConversationScreen renders reactions across text, voice, video, image, and file messages while skipping optimistic items', () => {
  const reactions = [{ emoji: '🔥', count: 2, reactedByMe: true }];

  const messages: ChatMessage[] = [
    makeMessage({ id: 'm-text', messageType: 'text', reactions }),
    makeMessage({
      id: 'm-voice',
      senderId: 'user-bob',
      messageType: 'voice',
      mediaDurationMs: 4200,
      mediaWaveform: [0.3, 0.8],
      reactions,
    }),
    makeMessage({
      id: 'm-video',
      messageType: 'video',
      mediaDurationMs: 6000,
      reactions,
    }),
    makeMessage({
      id: 'm-image',
      senderId: 'user-bob',
      messageType: 'image',
      fileName: 'trail.jpg',
      mediaMimeType: 'image/jpeg',
      reactions,
    }),
    makeMessage({
      id: 'm-file',
      messageType: 'file',
      fileName: 'gpx-route.pdf',
      mediaMimeType: 'application/pdf',
      reactions,
    }),
    makeMessage({
      id: 'local-media-pending',
      messageType: 'voice',
      localUploadStatus: 'uploading',
      localUploadProgress: 42,
      reactions,
    }),
  ];

  const html = renderToStaticMarkup(
    React.createElement(ConversationScreen, {
      conversation: makeConversation(),
      currentUserId: 'user-alice',
      messages,
      onSendMessage: async () => true,
      onToggleReaction: async () => undefined,
    })
  );

  for (const id of ['m-text', 'm-voice', 'm-video', 'm-image', 'm-file']) {
    assert.ok(html.includes(`data-testid="message-reactions-${id}"`), `Missing counters for ${id}`);
  }
  assert.ok(!html.includes('data-testid="message-reactions-local-media-pending"'));
  assert.ok(html.includes('chat-message-surface'));
  assert.ok(html.includes('data-testid="copy-message-m-text"'));
  assert.ok(!html.includes('data-testid="copy-message-m-voice"'));
  assert.ok(!html.includes('data-testid="copy-message-m-video"'));
  assert.ok(!html.includes('data-testid="copy-message-m-image"'));
  assert.ok(!html.includes('data-testid="copy-message-m-file"'));
});

test('media bubble components do not block parent long-press or swipe pointerdown on outer bubble wrapper', () => {
  const voiceSrc = fs.readFileSync(path.join(process.cwd(), 'src/features/chat/VoiceMessageBubble.tsx'), 'utf8');
  const videoSrc = fs.readFileSync(path.join(process.cwd(), 'src/features/chat/VideoMessageBubble.tsx'), 'utf8');
  const attachSrc = fs.readFileSync(path.join(process.cwd(), 'src/features/chat/AttachmentMessageBubble.tsx'), 'utf8');

  assert.ok(!/data-testid=\{`voice-message-bubble-\$\{message\.id\}`\}\s+onPointerDown/.test(voiceSrc));
  assert.ok(!/data-testid=\{`video-message-bubble-\$\{message\.id\}`\}\s+onPointerDown/.test(videoSrc));
  assert.ok(!/data-testid=\{`attachment-message-bubble-\$\{message\.id\}`\}\s+onPointerDown/.test(attachSrc));
});
