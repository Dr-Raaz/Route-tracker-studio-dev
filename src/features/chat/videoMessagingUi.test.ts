import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AuthState } from '../../services/auth/authState';
import type { ChatMessage, ConversationListItem } from '../../services/chat/chatService';
import type { CapturedVideoRecording } from '../../services/chat/videoMediaLogic';
import { ChatScreen } from './ChatScreen';
import { ConversationScreen } from './ConversationScreen';
import { VideoComposerBar, type VideoComposerController } from './VideoComposerBar';
import { VideoMessageBubble } from './VideoMessageBubble';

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
    lastMessageBody: 'Video message',
    lastMessageCreatedAt: '2026-12-07T10:00:00.000Z',
    lastReadAt: null,
    unreadCount: 1,
    createdAt: '2026-12-07T09:00:00.000Z',
    lastMessageType: 'video',
    ...overrides,
  };
}

function makeVideoMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: 'video-msg-1',
    conversationId: 'conv-1',
    senderId: 'user-alice',
    body: 'Video message',
    createdAt: '2026-12-07T10:00:00.000Z',
    deliveryState: 'read',
    messageType: 'video',
    mediaPath: 'conv-1/user-alice/11111111-1111-4111-8111-111111111111.mp4',
    mediaMimeType: 'video/mp4',
    mediaDurationMs: 14000,
    mediaSizeBytes: 512000,
    mediaWaveform: null,
    ...overrides,
  };
}

function makeVideoController(overrides: Partial<VideoComposerController> = {}): VideoComposerController {
  return {
    phase: 'idle',
    elapsedMs: 0,
    dragHint: 'none',
    facingMode: 'user',
    canSwitchCamera: true,
    previewStream: null,
    recording: null,
    previewObjectUrl: null,
    isPreviewPlaying: false,
    errorMessage: null,
    permissionState: null,
    beginHoldFromSharedGesture: () => undefined,
    handleVideoPointerDown: () => undefined,
    handleVideoPointerMove: () => undefined,
    handleVideoPointerUp: () => undefined,
    handleVideoPointerCancel: () => undefined,
    handleVideoKeyDown: () => undefined,
    switchCamera: async () => undefined,
    stopLockedRecording: async () => undefined,
    sendLockedRecording: async () => undefined,
    sendActiveRecording: async () => undefined,
    cancelActiveRecording: async () => undefined,
    togglePreviewPlayback: () => undefined,
    setPreviewPlayingState: () => undefined,
    discardRecording: () => undefined,
    sendOrRetryVideo: async () => undefined,
    dismissErrorState: () => undefined,
    openSettingsForPermission: async () => undefined,
    ...overrides,
  };
}

test('ConversationScreen renders VideoMessageBubble with square 1:1 non-circular frame, receipts, reply quote, and omits Copy button', () => {
  const ownVideo = makeVideoMessage({ id: 'vid-own', senderId: 'user-alice', deliveryState: 'read' });
  const peerVideo = makeVideoMessage({
    id: 'vid-peer',
    senderId: 'user-bob',
    deliveryState: null,
    replyToMessageId: 'vid-own',
    replyBody: 'Video message',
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
      messages: [textMsg, ownVideo, peerVideo],
      onSendMessage: async () => true,
      onSendVoiceMessage: async () => ({ ok: true }),
      onSendVideoMessage: async () => ({ ok: true }),
    })
  );

  assert.ok(html.includes('data-testid="video-message-bubble-vid-own"'));
  assert.ok(html.includes('data-testid="video-message-bubble-vid-peer"'));
  assert.ok(html.includes('data-testid="message-receipt-vid-own"'));
  assert.ok(html.includes('data-testid="reply-quote-vid-peer"'));

  // Text messages keep Copy, video messages omit Copy
  assert.ok(html.includes('data-testid="copy-message-tm-1"'));
  assert.ok(!html.includes('data-testid="copy-message-vid-own"'));
  assert.ok(!html.includes('data-testid="copy-message-vid-peer"'));
});

test('VideoMessageBubble renders square 1:1 rounded-2xl frame (not circular), centered play control, expand button, duration badge, and timestamp', () => {
  const html = renderToStaticMarkup(
    React.createElement(VideoMessageBubble, {
      message: makeVideoMessage({ mediaDurationMs: 75000 }),
      isOwn: true,
      formattedTime: '10:00',
      fullTimestampLabel: 'Dec 7, 10:00',
    })
  );

  const frameMatch = html.match(/<div[^>]*data-testid="video-square-frame-video-msg-1"[^>]*>/);
  assert.ok(frameMatch, 'Expected square video frame element');
  assert.ok(frameMatch[0].includes('aspect-square'));
  assert.ok(frameMatch[0].includes('rounded-2xl'));
  assert.ok(!frameMatch[0].includes('rounded-full'));

  assert.ok(html.includes('data-testid="video-play-btn"'));
  assert.ok(html.includes('data-testid="video-expand-btn-video-msg-1"'));
  assert.ok(html.includes('data-testid="video-duration-badge"'));
  assert.ok(html.includes('1:15'));
  assert.ok(html.includes('10:00'));
});

test('VideoComposerBar renders hold, locked, preview, and permission_denied states cleanly without blocking upload bars', () => {
  const sampleRecording: CapturedVideoRecording = {
    recordingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    blob: new Blob([new Uint8Array([1, 2, 3])], { type: 'video/mp4' }),
    mimeType: 'video/mp4',
    extension: 'mp4',
    durationMs: 6000,
    sizeBytes: 3,
    facingMode: 'user',
  };

  const holdHtml = renderToStaticMarkup(
    React.createElement(VideoComposerBar, {
      controller: makeVideoController({ phase: 'recording_hold', elapsedMs: 3000 }),
    })
  );
  assert.ok(holdHtml.includes('data-testid="video-live-preview-box"'));
  assert.ok(holdHtml.includes('aspect-square'));
  assert.ok(holdHtml.includes('data-testid="video-recording-hold-bar"'));
  assert.ok(holdHtml.includes('data-testid="video-gesture-targets"'));
  assert.ok(holdHtml.includes('data-testid="video-swipe-cancel-icon"'));
  assert.ok(holdHtml.includes('data-testid="video-swipe-lock-icon"'));
  assert.ok(holdHtml.includes('data-testid="video-switch-camera-btn"'));
  assert.ok(holdHtml.includes('0:03'));

  const lockedHtml = renderToStaticMarkup(
    React.createElement(VideoComposerBar, {
      controller: makeVideoController({ phase: 'recording_locked', elapsedMs: 9000 }),
    })
  );
  assert.ok(lockedHtml.includes('data-testid="video-live-preview-box"'));
  assert.ok(lockedHtml.includes('data-testid="video-recording-locked-bar"'));
  assert.ok(lockedHtml.includes('data-testid="video-cancel-btn"'));
  assert.ok(lockedHtml.includes('data-testid="video-stop-btn"'));
  assert.ok(!lockedHtml.includes('data-testid="video-locked-send-btn"'));

  const previewHtml = renderToStaticMarkup(
    React.createElement(VideoComposerBar, {
      controller: makeVideoController({ phase: 'preview', recording: sampleRecording }),
    })
  );
  assert.ok(previewHtml.includes('data-testid="video-review-box"'));
  assert.ok(previewHtml.includes('data-testid="video-preview-bar"'));
  assert.ok(previewHtml.includes('data-testid="video-preview-play-btn"'));
  assert.ok(previewHtml.includes('data-testid="video-discard-btn"'));
  assert.ok(previewHtml.includes('data-testid="video-send-btn"'));
  assert.ok(previewHtml.includes('0:06'));

  const deniedHtml = renderToStaticMarkup(
    React.createElement(VideoComposerBar, {
      controller: makeVideoController({
        phase: 'permission_denied',
        permissionState: 'permanently_denied',
        errorMessage: 'Camera and microphone access are turned off.',
      }),
    })
  );
  assert.ok(deniedHtml.includes('data-testid="video-permission-denied"'));
  assert.ok(deniedHtml.includes('data-testid="video-open-settings-btn"'));
});

test('VideoMessageBubble renders square 1:1 rounded-2xl upload progress, sending, and failed retry/discard overlays', () => {
  const uploadingHtml = renderToStaticMarkup(
    React.createElement(VideoMessageBubble, {
      message: makeVideoMessage({
        id: 'local-vid-1',
        localUploadStatus: 'uploading',
        localUploadProgress: 72,
        localPreviewUrl: 'blob:video-preview-1',
        deliveryState: null,
      }),
      isOwn: true,
      formattedTime: '10:02',
      fullTimestampLabel: 'Dec 7, 10:02',
    })
  );
  const uploadingFrame = uploadingHtml.match(/<div[^>]*data-testid="video-square-frame-local-vid-1"[^>]*>/);
  assert.ok(uploadingFrame && uploadingFrame[0].includes('aspect-square') && uploadingFrame[0].includes('rounded-2xl'));
  assert.ok(uploadingHtml.includes('data-testid="video-local-preview-local-vid-1"'));
  assert.ok(uploadingHtml.includes('blob:video-preview-1'));
  assert.ok(uploadingHtml.includes('data-testid="video-upload-overlay"'));
  assert.ok(uploadingHtml.includes('data-testid="video-upload-status"'));
  assert.ok(uploadingHtml.includes('72%'));
  assert.ok(uploadingHtml.includes('Uploading video…'));

  const sendingHtml = renderToStaticMarkup(
    React.createElement(VideoMessageBubble, {
      message: makeVideoMessage({
        id: 'local-vid-2',
        localUploadStatus: 'sending',
        localUploadProgress: 90,
        deliveryState: null,
      }),
      isOwn: true,
      formattedTime: '10:02',
      fullTimestampLabel: 'Dec 7, 10:02',
    })
  );
  assert.ok(sendingHtml.includes('Sending…'));
  assert.ok(sendingHtml.includes('Finalizing…'));

  const failedHtml = renderToStaticMarkup(
    React.createElement(VideoMessageBubble, {
      message: makeVideoMessage({
        id: 'local-vid-3',
        localUploadStatus: 'failed',
        localUploadError: 'Upload failed.',
        localPreviewUrl: 'blob:video-preview-3',
        deliveryState: null,
      }),
      isOwn: true,
      formattedTime: '10:02',
      fullTimestampLabel: 'Dec 7, 10:02',
      onRetryUpload: () => undefined,
      onDiscardFailedUpload: () => undefined,
    })
  );
  assert.ok(failedHtml.includes('data-testid="video-upload-failed-overlay"'));
  assert.ok(failedHtml.includes('data-testid="video-upload-error"'));
  assert.ok(failedHtml.includes('Upload failed.'));
  assert.ok(failedHtml.includes('data-testid="video-bubble-retry-btn"'));
  assert.ok(failedHtml.includes('data-testid="video-bubble-discard-btn"'));
});

test('ConversationScreen keeps composer active while optimistic video message is uploading/failed and omits server context menu for optimistic item', () => {
  const optimisticVideo = makeVideoMessage({
    id: 'local-vid-9',
    localUploadStatus: 'failed',
    localUploadError: 'Network timeout',
    deliveryState: null,
  });

  const html = renderToStaticMarkup(
    React.createElement(ConversationScreen, {
      conversation: makeConversation(),
      currentUserId: 'user-alice',
      messages: [optimisticVideo],
      onSendMessage: async () => true,
      onSendVoiceMessage: async () => ({ ok: true }),
      onSendVideoMessage: async () => ({ ok: true }),
      onRetryMediaMessage: async () => undefined,
      onDiscardFailedMediaMessage: () => undefined,
    })
  );

  assert.ok(html.includes('data-testid="video-message-bubble-local-vid-9"'));
  assert.ok(html.includes('data-testid="video-bubble-retry-btn"'));
  assert.ok(html.includes('data-testid="video-bubble-discard-btn"'));
  assert.ok(html.includes('data-testid="composer-mic-btn"'));
  assert.ok(!html.includes('data-testid="message-actions"'));
});

test('ChatScreen shows Video message preview in conversation list', () => {
  const html = renderToStaticMarkup(
    React.createElement(ChatScreen, {
      auth: readyAuth,
      conversations: [
        makeConversation({
          lastMessageSenderId: 'user-alice',
          lastMessageBody: 'Video message',
          lastMessageType: 'video',
        }),
      ],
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
      onSendVideoMessage: async () => ({ ok: true }),
      onDeleteMessage: async () => true,
      onDeleteConversation: async () => true,
      onSetConversationMute: async () => true,
      onRemoveFriend: async () => true,
      onOpenConversation: () => undefined,
    })
  );

  assert.ok(html.includes('You: Video message'));

  const emptyBodyHtml = renderToStaticMarkup(
    React.createElement(ChatScreen, {
      auth: readyAuth,
      conversations: [
        makeConversation({
          conversationId: 'conv-video-empty',
          lastMessageSenderId: 'user-bob',
          lastMessageBody: '',
          lastMessageType: 'video',
        }),
        makeConversation({
          conversationId: 'conv-voice-empty',
          peerUserId: 'user-carol',
          peerUsername: 'carol',
          peerDisplayName: 'Carol',
          lastMessageSenderId: 'user-alice',
          lastMessageBody: '',
          lastMessageType: 'voice',
        }),
      ],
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
      onSendVideoMessage: async () => ({ ok: true }),
      onDeleteMessage: async () => true,
      onDeleteConversation: async () => true,
      onSetConversationMute: async () => true,
      onRemoveFriend: async () => true,
      onOpenConversation: () => undefined,
    })
  );
  assert.ok(emptyBodyHtml.includes('Video message'));
  assert.ok(emptyBodyHtml.includes('You: Voice message'));
  assert.ok(!emptyBodyHtml.includes('No messages yet'));
});
