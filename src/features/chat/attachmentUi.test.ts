import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AuthState } from '../../services/auth/authState';
import type { ChatMessage, ConversationListItem } from '../../services/chat/chatService';
import type { AttachmentCandidate } from '../../services/chat/attachmentLogic';
import { AttachmentMessageBubble } from './AttachmentMessageBubble';
import { AttachmentPickerSheet } from './AttachmentPickerSheet';
import { AttachmentPreviewModal } from './AttachmentPreviewModal';
import { ChatScreen } from './ChatScreen';
import { ConversationScreen } from './ConversationScreen';

const readyAuth: AuthState = {
  phase: 'authenticated',
  userId: 'user-alice',
  email: 'alice@example.test',
  profile: {
    user_id: 'user-alice',
    username: 'alice',
    display_name: 'Alice',
    created_at: '2026-12-08T00:00:00.000Z',
    updated_at: '2026-12-08T00:00:00.000Z',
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
    lastMessageBody: '📷 Photo',
    lastMessageCreatedAt: '2026-12-08T10:00:00.000Z',
    lastReadAt: null,
    unreadCount: 0,
    createdAt: '2026-12-08T09:00:00.000Z',
    lastMessageType: 'image',
    ...overrides,
  };
}

function makeAttachmentMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: 'att-msg-1',
    conversationId: 'conv-1',
    senderId: 'user-alice',
    body: 'itinerary.pdf',
    createdAt: '2026-12-08T10:00:00.000Z',
    deliveryState: 'delivered',
    messageType: 'file',
    mediaPath: 'conv-1/user-alice/11111111-1111-4111-8111-111111111111.pdf',
    mediaMimeType: 'application/pdf',
    fileName: 'itinerary.pdf',
    fileSizeBytes: 245_760,
    mediaSizeBytes: 245_760,
    downloadedAt: null,
    cloudDeletedAt: null,
    cloudExpiresAt: '2027-01-07T10:00:00.000Z',
    ...overrides,
  };
}

test('ConversationScreen places Paperclip attach button inside the input capsule without disturbing mic/send buttons', () => {
  const html = renderToStaticMarkup(
    React.createElement(ConversationScreen, {
      conversation: makeConversation(),
      currentUserId: 'user-alice',
      messages: [],
      onSendMessage: async () => true,
      onSendVoiceMessage: async () => ({ ok: true }),
      onSendVideoMessage: async () => ({ ok: true }),
      onSendAttachmentMessages: async () => ({ ok: true, localIds: [] }),
    })
  );

  assert.ok(html.includes('data-testid="composer-attach-btn"'));
  assert.ok(html.includes('aria-label="Attach files"'));
  assert.ok(html.includes('data-testid="composer-mic-btn"'));
  assert.ok(html.includes('data-testid="attachment-gallery-input"'));
  assert.ok(html.includes('data-testid="attachment-camera-input"'));
  assert.ok(html.includes('data-testid="attachment-files-input"'));

  const inputPos = html.indexOf('placeholder="Message @bob"');
  const attachPos = html.indexOf('data-testid="composer-attach-btn"');
  const micPos = html.indexOf('data-testid="composer-mic-btn"');
  assert.ok(inputPos > 0 && attachPos > inputPos && micPos > attachPos);
});

test('AttachmentPickerSheet renders Gallery, Camera, and exact Upload files from device option', () => {
  const html = renderToStaticMarkup(
    React.createElement(AttachmentPickerSheet, {
      open: true,
      onClose: () => undefined,
      onSelectGallery: () => undefined,
      onSelectCamera: () => undefined,
      onSelectFiles: () => undefined,
    })
  );

  assert.ok(html.includes('data-testid="attachment-picker-sheet"'));
  assert.ok(html.includes('data-testid="attachment-option-gallery"'));
  assert.ok(html.includes('Gallery'));
  assert.ok(html.includes('data-testid="attachment-option-camera"'));
  assert.ok(html.includes('Camera'));
  assert.ok(html.includes('data-testid="attachment-option-files"'));
  assert.ok(html.includes('Upload files from device'));
});

test('AttachmentPreviewModal renders image, video, document cards, remove controls, warnings, Cancel, and Send (N)', () => {
  const items: AttachmentCandidate[] = [
    {
      id: 'c-img',
      file: new Blob([new Uint8Array([1, 2])], { type: 'image/jpeg' }),
      fileName: 'mountain.jpg',
      mimeType: 'image/jpeg',
      sizeBytes: 1_572_864,
      category: 'image',
      messageType: 'image',
      extension: 'jpg',
      previewUrl: 'blob:img-preview',
    },
    {
      id: 'c-vid',
      file: new Blob([new Uint8Array([3, 4])], { type: 'video/mp4' }),
      fileName: 'trail.mp4',
      mimeType: 'video/mp4',
      sizeBytes: 4_194_304,
      category: 'video',
      messageType: 'file',
      extension: 'mp4',
      previewUrl: 'blob:vid-preview',
    },
    {
      id: 'c-doc',
      file: new Blob([new Uint8Array([5, 6])], { type: 'application/pdf' }),
      fileName: 'route-map.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 327_680,
      category: 'document',
      messageType: 'file',
      extension: 'pdf',
      previewUrl: null,
    },
  ];

  const html = renderToStaticMarkup(
    React.createElement(AttachmentPreviewModal, {
      open: true,
      items,
      rejectedReasons: ['".apk" files are blocked for security reasons.'],
      onRemoveItem: () => undefined,
      onAddMore: () => undefined,
      onCancel: () => undefined,
      onSend: () => undefined,
    })
  );

  assert.ok(html.includes('data-testid="attachment-preview-modal"'));
  assert.ok(html.includes('data-testid="attachment-preview-warnings"'));
  assert.ok(html.includes('.apk'));
  assert.ok(html.includes('data-testid="preview-image-c-img"'));
  assert.ok(html.includes('data-testid="preview-video-c-vid"'));
  assert.ok(html.includes('route-map.pdf'));
  assert.ok(html.includes('PDF'));
  assert.ok(html.includes('data-testid="preview-remove-c-img"'));
  assert.ok(html.includes('data-testid="preview-remove-c-doc"'));
  assert.ok(html.includes('data-testid="attachment-preview-cancel-btn"'));
  assert.ok(html.includes('data-testid="attachment-preview-send-btn"'));
  assert.ok(html.includes('Send (3)'));
});

test('AttachmentMessageBubble renders uploading, failed retry/discard, image, document, expired cloud state, and Save to device', () => {
  const uploadingHtml = renderToStaticMarkup(
    React.createElement(AttachmentMessageBubble, {
      message: makeAttachmentMessage({
        id: 'local-att-1',
        localUploadStatus: 'uploading',
        localUploadProgress: 64,
        deliveryState: null,
      }),
      isOwn: true,
      formattedTime: '10:01',
      fullTimestampLabel: 'Dec 8, 10:01',
    })
  );
  assert.ok(uploadingHtml.includes('Uploading 64%'));
  assert.ok(uploadingHtml.includes('data-testid="attachment-upload-progress"'));

  const failedHtml = renderToStaticMarkup(
    React.createElement(AttachmentMessageBubble, {
      message: makeAttachmentMessage({
        id: 'local-att-2',
        localUploadStatus: 'failed',
        localUploadError: 'Network error',
        deliveryState: null,
      }),
      isOwn: true,
      formattedTime: '10:02',
      fullTimestampLabel: 'Dec 8, 10:02',
      onRetryUpload: () => undefined,
      onDiscardFailedUpload: () => undefined,
    })
  );
  assert.ok(failedHtml.includes('Network error'));
  assert.ok(failedHtml.includes('data-testid="attachment-bubble-retry-btn"'));
  assert.ok(failedHtml.includes('data-testid="attachment-bubble-discard-btn"'));

  const sentDocHtml = renderToStaticMarkup(
    React.createElement(AttachmentMessageBubble, {
      message: makeAttachmentMessage({ id: 'srv-doc-1' }),
      isOwn: true,
      formattedTime: '10:03',
      fullTimestampLabel: 'Dec 8, 10:03',
      onOpenLocalCopy: async () => ({
        record: {
          messageId: 'srv-doc-1',
          mediaPath: 'p',
          fileName: 'itinerary.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 100,
          blob: new Blob(['x']),
          savedAt: '2026-12-08T10:03:00.000Z',
        },
        objectUrl: 'blob:doc',
      }),
      onSaveToDevice: async () => ({ saved: true, fileName: 'itinerary.pdf', locationLabel: 'Downloads' }),
    })
  );
  assert.ok(sentDocHtml.includes('itinerary.pdf'));
  assert.ok(sentDocHtml.includes('PDF'));
  assert.ok(sentDocHtml.includes('240 KB'));
  assert.ok(sentDocHtml.includes('data-testid="attachment-open-btn-srv-doc-1"'));
  assert.ok(sentDocHtml.includes('data-testid="attachment-save-btn-srv-doc-1"'));
  assert.ok(sentDocHtml.includes('Save to device'));
  assert.ok(sentDocHtml.includes('data-testid="message-receipt-srv-doc-1"'));

  const expiredHtml = renderToStaticMarkup(
    React.createElement(AttachmentMessageBubble, {
      message: makeAttachmentMessage({
        id: 'srv-expired-1',
        cloudDeletedAt: '2026-12-07T00:00:00.000Z',
      }),
      isOwn: false,
      formattedTime: '10:04',
      fullTimestampLabel: 'Dec 8, 10:04',
      onSaveToDevice: async () => ({ saved: true, fileName: 'x', locationLabel: 'Downloads' }),
    })
  );
  assert.ok(expiredHtml.includes('Unavailable — file expired'));
  assert.ok(!expiredHtml.includes('data-testid="attachment-save-btn-srv-expired-1"'));
});

test('ConversationScreen renders image/file bubbles without Copy action and ChatScreen shows attachment previews', () => {
  const imageMsg = makeAttachmentMessage({
    id: 'att-img-1',
    messageType: 'image',
    body: '📷 Photo',
    fileName: 'sunset.jpg',
    mediaMimeType: 'image/jpeg',
  });
  const docMsg = makeAttachmentMessage({
    id: 'att-doc-1',
    messageType: 'file',
    body: 'guide.pdf',
    fileName: 'guide.pdf',
    replyToMessageId: 'att-img-1',
    replyBody: 'Photo',
    replySenderId: 'user-alice',
  });

  const convHtml = renderToStaticMarkup(
    React.createElement(ConversationScreen, {
      conversation: makeConversation(),
      currentUserId: 'user-alice',
      messages: [imageMsg, docMsg],
      onSendMessage: async () => true,
      onSendAttachmentMessages: async () => ({ ok: true, localIds: [] }),
      onSaveAttachmentToDevice: async () => ({ saved: true, fileName: 'guide.pdf', locationLabel: 'Downloads' }),
    })
  );

  assert.ok(convHtml.includes('data-testid="attachment-message-bubble-att-img-1"'));
  assert.ok(convHtml.includes('data-testid="attachment-message-bubble-att-doc-1"'));
  assert.ok(convHtml.includes('data-testid="reply-quote-att-doc-1"'));
  assert.ok(!convHtml.includes('data-testid="copy-message-att-img-1"'));
  assert.ok(!convHtml.includes('data-testid="copy-message-att-doc-1"'));

  const chatHtml = renderToStaticMarkup(
    React.createElement(ChatScreen, {
      auth: readyAuth,
      conversations: [
        makeConversation({
          conversationId: 'conv-img',
          lastMessageSenderId: 'user-alice',
          lastMessageBody: '📷 Photo',
          lastMessageType: 'image',
        }),
        makeConversation({
          conversationId: 'conv-file',
          peerUserId: 'user-carol',
          peerUsername: 'carol',
          peerDisplayName: 'Carol',
          lastMessageSenderId: 'user-carol',
          lastMessageBody: '',
          lastMessageType: 'file',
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
      onDeleteMessage: async () => true,
      onDeleteConversation: async () => true,
      onSetConversationMute: async () => true,
      onRemoveFriend: async () => true,
      onOpenConversation: () => undefined,
    })
  );

  assert.ok(chatHtml.includes('You: 📷 Photo'));
  assert.ok(chatHtml.includes('📎 File'));
});
