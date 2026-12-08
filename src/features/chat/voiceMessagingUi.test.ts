import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AuthState } from '../../services/auth/authState';
import type { ChatMessage, ConversationListItem } from '../../services/chat/chatService';
import type { CapturedVoiceRecording } from '../../services/chat/voiceAudioLogic';
import { ChatScreen } from './ChatScreen';
import { ConversationScreen } from './ConversationScreen';
import { VoiceComposerBar, type VoiceComposerController } from './VoiceComposerBar';
import { VoiceMessageBubble } from './VoiceMessageBubble';

const readyAuth: AuthState = {
  phase: 'authenticated',
  userId: 'user-alice',
  email: 'alice@example.test',
  profile: {
    user_id: 'user-alice',
    username: 'alice',
    display_name: 'Alice',
    created_at: '2026-12-07T00:00:00.000Z',
    updated_at: '2026-12-07T00:00:00.000Z',
  },
  error: null,
};

function makeConversation(overrides: Partial<ConversationListItem> = {}): ConversationListItem {
  return {
    conversationId: 'conv-1',
    peerUserId: 'user-bob',
    peerUsername: 'bob',
    peerDisplayName: 'Bob',
    isFriend: true,
    lastMessageId: 'msg-1',
    lastMessageSenderId: 'user-bob',
    lastMessageBody: 'Voice message',
    lastMessageCreatedAt: '2026-12-07T10:00:00.000Z',
    lastReadAt: null,
    unreadCount: 1,
    createdAt: '2026-12-07T09:00:00.000Z',
    lastMessageType: 'voice',
    ...overrides,
  };
}

function makeVoiceMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: 'voice-msg-1',
    conversationId: 'conv-1',
    senderId: 'user-alice',
    body: 'Voice message',
    createdAt: '2026-12-07T10:00:00.000Z',
    deliveryState: 'read',
    messageType: 'voice',
    mediaPath: 'conv-1/user-alice/11111111-1111-4111-8111-111111111111.m4a',
    mediaMimeType: 'audio/mp4',
    mediaDurationMs: 12000,
    mediaSizeBytes: 42000,
    mediaWaveform: [0.2, 0.6, 0.85, 0.45, 0.7],
    ...overrides,
  };
}

function makeController(overrides: Partial<VoiceComposerController> = {}): VoiceComposerController {
  return {
    phase: 'idle',
    elapsedMs: 0,
    meterBars: [0.2, 0.4, 0.6],
    dragHint: 'none',
    recording: null,
    errorMessage: null,
    permissionState: null,
    isPreviewPlaying: false,
    previewPositionMs: 0,
    handleMicPointerDown: () => undefined,
    handleMicPointerMove: () => undefined,
    handleMicPointerUp: () => undefined,
    handleMicPointerCancel: () => undefined,
    handleMicKeyDown: () => undefined,
    stopLockedRecording: async () => undefined,
    sendLockedRecording: async () => undefined,
    sendActiveRecording: async () => undefined,
    cancelActiveRecording: async () => undefined,
    togglePreviewPlayback: () => undefined,
    discardRecording: () => undefined,
    sendOrRetryVoice: async () => undefined,
    dismissErrorState: () => undefined,
    openSettingsForPermission: async () => undefined,
    ...overrides,
  };
}

test('ConversationScreen renders single microphone button when input is empty and never two send/mic buttons', () => {
  const html = renderToStaticMarkup(
    React.createElement(ConversationScreen, {
      conversation: makeConversation(),
      currentUserId: 'user-alice',
      onSendMessage: async () => true,
      onSendVoiceMessage: async () => ({ ok: true }),
    })
  );

  assert.ok(html.includes('data-testid="composer-mic-btn"'));
  assert.ok(!html.includes('data-testid="composer-send-btn"'));
  assert.equal((html.match(/data-testid="composer-(mic|send)-btn"/g) ?? []).length, 1);
});

test('ConversationScreen renders VoiceMessageBubble with receipts and omits Copy button for voice messages', () => {
  const ownVoice = makeVoiceMessage({ id: 'vm-own', senderId: 'user-alice', deliveryState: 'read' });
  const peerVoice = makeVoiceMessage({
    id: 'vm-peer',
    senderId: 'user-bob',
    deliveryState: null,
    replyToMessageId: 'vm-own',
    replyBody: 'Voice message',
    replySenderId: 'user-alice',
  });
  const textMsg: ChatMessage = {
    id: 'tm-1',
    conversationId: 'conv-1',
    senderId: 'user-bob',
    body: 'Hello',
    createdAt: '2026-12-07T09:59:00.000Z',
    messageType: 'text',
  };

  const html = renderToStaticMarkup(
    React.createElement(ConversationScreen, {
      conversation: makeConversation(),
      currentUserId: 'user-alice',
      messages: [textMsg, ownVoice, peerVoice],
      onSendMessage: async () => true,
      onSendVoiceMessage: async () => ({ ok: true }),
    })
  );

  assert.ok(html.includes('data-testid="voice-message-bubble-vm-own"'));
  assert.ok(html.includes('data-testid="voice-message-bubble-vm-peer"'));
  assert.ok(html.includes('data-testid="message-receipt-vm-own"'));
  assert.ok(html.includes('data-testid="reply-quote-vm-peer"'));

  // Text messages keep Copy, voice messages omit Copy
  assert.ok(html.includes('data-testid="copy-message-tm-1"'));
  assert.ok(!html.includes('data-testid="copy-message-vm-own"'));
  assert.ok(!html.includes('data-testid="copy-message-vm-peer"'));
});

test('VoiceMessageBubble renders waveform seek bar, duration, speed control, and timestamp', () => {
  const html = renderToStaticMarkup(
    React.createElement(VoiceMessageBubble, {
      message: makeVoiceMessage({ mediaDurationMs: 75000 }),
      isOwn: true,
      formattedTime: '10:00',
      fullTimestampLabel: 'Dec 7, 10:00',
    })
  );

  assert.ok(html.includes('data-testid="voice-play-btn"'));
  assert.ok(html.includes('data-testid="voice-seek-bar"'));
  assert.ok(html.includes('role="slider"'));
  assert.ok(html.includes('1:15'));
  assert.ok(html.includes('data-testid="voice-speed-btn"'));
  assert.ok(html.includes('1x'));
  assert.ok(html.includes('10:00'));
});

test('VoiceComposerBar renders hold, locked, preview, and permission_denied states cleanly without blocking upload bars', () => {
  const sampleRecording: CapturedVoiceRecording = {
    recordingId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    blob: new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/mp4' }),
    mimeType: 'audio/mp4',
    extension: 'm4a',
    durationMs: 6000,
    sizeBytes: 3,
    waveform: [0.3, 0.7, 0.5],
  };

  const holdHtml = renderToStaticMarkup(
    React.createElement(VoiceComposerBar, {
      controller: makeController({ phase: 'recording_hold', elapsedMs: 3000 }),
    })
  );
  assert.ok(holdHtml.includes('data-testid="voice-recording-hold-bar"'));
  assert.ok(holdHtml.includes('0:03'));
  assert.ok(holdHtml.includes('data-testid="voice-gesture-targets"'));
  assert.ok(holdHtml.includes('data-testid="voice-swipe-cancel-icon"'));
  assert.ok(holdHtml.includes('data-testid="voice-swipe-lock-icon"'));
  assert.ok(!holdHtml.includes('data-testid="voice-lock-btn"'));
  assert.ok(!holdHtml.includes('data-testid="voice-cancel-btn"'));

  const lockedHtml = renderToStaticMarkup(
    React.createElement(VoiceComposerBar, {
      controller: makeController({ phase: 'recording_locked', elapsedMs: 9000 }),
    })
  );
  assert.ok(lockedHtml.includes('data-testid="voice-recording-locked-bar"'));
  assert.ok(lockedHtml.includes('data-testid="voice-stop-btn"'));
  assert.ok(lockedHtml.includes('data-testid="voice-cancel-btn"'));
  assert.ok(!lockedHtml.includes('data-testid="voice-locked-send-btn"'));

  const previewHtml = renderToStaticMarkup(
    React.createElement(VoiceComposerBar, {
      controller: makeController({ phase: 'preview', recording: sampleRecording }),
    })
  );
  assert.ok(previewHtml.includes('data-testid="voice-preview-bar"'));
  assert.ok(previewHtml.includes('data-testid="voice-preview-play-btn"'));
  assert.ok(previewHtml.includes('data-testid="voice-discard-btn"'));
  assert.ok(previewHtml.includes('data-testid="voice-send-btn"'));
  assert.ok(previewHtml.includes('0:06'));

  const deniedHtml = renderToStaticMarkup(
    React.createElement(VoiceComposerBar, {
      controller: makeController({
        phase: 'permission_denied',
        permissionState: 'permanently_denied',
        errorMessage: 'Microphone permission is permanently denied.',
      }),
    })
  );
  assert.ok(deniedHtml.includes('data-testid="voice-permission-denied"'));
  assert.ok(deniedHtml.includes('data-testid="voice-open-settings-btn"'));
});

test('VoiceMessageBubble renders uploading, sending, and failed states inside bubble without white-on-white 3D theme buttons', () => {
  const uploadingHtml = renderToStaticMarkup(
    React.createElement(VoiceMessageBubble, {
      message: makeVoiceMessage({
        id: 'local-media-1',
        localUploadStatus: 'uploading',
        localUploadProgress: 64,
        deliveryState: null,
      }),
      isOwn: true,
      formattedTime: '10:01',
      fullTimestampLabel: 'Dec 7, 10:01',
    })
  );
  assert.ok(uploadingHtml.includes('data-upload-status="uploading"'));
  assert.ok(uploadingHtml.includes('data-testid="voice-upload-spinner"'));
  assert.ok(uploadingHtml.includes('data-testid="voice-upload-status"'));
  assert.ok(uploadingHtml.includes('Uploading 64%'));

  const sendingHtml = renderToStaticMarkup(
    React.createElement(VoiceMessageBubble, {
      message: makeVoiceMessage({
        id: 'local-media-2',
        localUploadStatus: 'sending',
        localUploadProgress: 90,
        deliveryState: null,
      }),
      isOwn: true,
      formattedTime: '10:01',
      fullTimestampLabel: 'Dec 7, 10:01',
    })
  );
  assert.ok(sendingHtml.includes('data-upload-status="sending"'));
  assert.ok(sendingHtml.includes('Sending…'));

  const failedHtml = renderToStaticMarkup(
    React.createElement(VoiceMessageBubble, {
      message: makeVoiceMessage({
        id: 'local-media-3',
        localUploadStatus: 'failed',
        localUploadError: 'Network timeout',
        deliveryState: null,
      }),
      isOwn: true,
      formattedTime: '10:01',
      fullTimestampLabel: 'Dec 7, 10:01',
      onRetryUpload: () => undefined,
      onDiscardFailedUpload: () => undefined,
    })
  );
  assert.ok(failedHtml.includes('data-upload-status="failed"'));
  assert.ok(failedHtml.includes('data-testid="voice-upload-error"'));
  assert.ok(failedHtml.includes('Network timeout'));
  assert.ok(failedHtml.includes('data-testid="voice-bubble-retry-btn"'));
  assert.ok(failedHtml.includes('data-testid="voice-bubble-discard-btn"'));
  assert.ok(!failedHtml.includes('bg-white '));
});

test('ConversationScreen keeps composer active while optimistic voice message is uploading and omits server context menu for optimistic item', () => {
  const optimisticVoice = makeVoiceMessage({
    id: 'local-media-9',
    localUploadStatus: 'uploading',
    localUploadProgress: 42,
    deliveryState: null,
  });

  const html = renderToStaticMarkup(
    React.createElement(ConversationScreen, {
      conversation: makeConversation(),
      currentUserId: 'user-alice',
      messages: [optimisticVoice],
      onSendMessage: async () => true,
      onSendVoiceMessage: async () => ({ ok: true }),
      onRetryMediaMessage: async () => undefined,
      onDiscardFailedMediaMessage: () => undefined,
    })
  );

  assert.ok(html.includes('data-testid="voice-message-bubble-local-media-9"'));
  assert.ok(html.includes('Uploading 42%'));
  assert.ok(html.includes('data-testid="composer-mic-btn"'));
  assert.ok(!html.includes('data-testid="message-actions"'));
});

test('ChatScreen shows Voice message preview in conversation list', () => {
  const html = renderToStaticMarkup(
    React.createElement(ChatScreen, {
      auth: readyAuth,
      conversations: [makeConversation({ lastMessageSenderId: 'user-alice', lastMessageBody: 'Voice message', lastMessageType: 'voice' })],
      friends: [],
      selectedConversationId: null,
      selectedConversation: null,
      messages: [],
      hasMoreMessages: false,
      isLoadingConversations: false,
      isLoadingMessages: false,
      isLoadingOlder: false,
      isSending: false,
      isOpeningConversation: false,
      error: null,
      onSelectConversation: async () => undefined,
      onOpenConversationWithFriend: async () => null,
      onLoadOlderMessages: async () => undefined,
      onSendMessage: async () => true,
      onSendVoiceMessage: async () => ({ ok: true }),
      onDeleteMessage: async () => true,
      onDeleteConversation: async () => true,
      onSetConversationMute: async () => true,
      onRemoveFriend: async () => true,
      onOpenConversation: () => undefined,
    })
  );

  assert.ok(html.includes('You: Voice message'));
});
