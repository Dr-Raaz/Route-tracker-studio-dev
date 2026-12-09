import assert from 'node:assert/strict';
import test from 'node:test';
import 'fake-indexeddb/auto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../supabase/database.types';
import type { ChatMessage } from './chatService';
import {
  ATTACHMENT_MAX_FILES_PER_BATCH,
  ATTACHMENT_MAX_SIZE_BYTES,
  ATTACHMENT_STORAGE_BUCKET,
  AttachmentSignedUrlCache,
  buildAttachmentMediaPath,
  classifyAttachmentKind,
  deduplicateFileName,
  formatAttachmentBadgeLabel,
  formatFileSize,
  getAttachmentPreviewLabel,
  getFileExtension,
  inferMimeTypeFromFileName,
  isAttachmentCloudExpired,
  resolveMediaStoreSubdir,
  sanitizeFileName,
  toMessageTypeForAttachment,
  validateAttachmentCandidate,
  type AttachmentCandidate,
} from './attachmentLogic';
import {
  buildCandidatesFromBlobs,
  buildCandidatesFromNativeItems,
  captureNativeCameraAttachment,
  cleanupStaleNativeTempFiles,
  deleteNativeTempAttachments,
  pickNativeDocumentAttachments,
  pickNativeGalleryAttachments,
} from './attachmentPicker';
import {
  deletePendingAttachmentConfirmation,
  deletePrivateAttachmentCopy,
  getPendingAttachmentConfirmation,
  getPrivateAttachmentCopy,
  hasPrivateAttachmentCopy,
  saveBlobToDeviceStorage,
  savePrivateAttachmentCopy,
} from './attachmentLocalStore';
import {
  confirmAttachmentDownload,
  createAttachmentDownloadReceipt,
  ensureAttachmentLocalCopy,
  resolveAttachmentSignedUrl,
  saveAttachmentMessageToDevice,
  uploadAndSendAttachmentMessage,
} from './attachmentService';
import type {
  AttachmentUploadProgressEvent,
  PickedNativeItem,
  WaylineAttachmentPlugin,
} from './waylineAttachmentPlugin';

function makeCandidate(overrides: Partial<AttachmentCandidate> = {}): AttachmentCandidate {
  const blob =
    overrides.file !== undefined
      ? overrides.file
      : new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'application/pdf' });
  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    file: blob,
    nativeTempFileId: overrides.nativeTempFileId ?? null,
    fileName: 'trip-itinerary.pdf',
    mimeType: 'application/pdf',
    sizeBytes: blob ? blob.size : 4,
    category: 'document',
    messageType: 'file',
    extension: 'pdf',
    previewUrl: null,
    durationMs: null,
    ...overrides,
  };
}

/**
 * In-memory simulation of the server-side single-use download receipt protocol
 * mirroring `20261209000000_harden_attachment_download_receipts.sql`.
 */
class ReceiptServerHarness {
  readonly participants = new Set<string>(['user-bob', 'user-alice']);
  readonly storageObjects = new Set<string>(['conv-1/user-bob/notes.txt', 'conv-native/user-bob/trail-video.mp4']);
  readonly message: {
    id: string;
    senderId: string;
    mediaPath: string;
    downloadedAt: string | null;
    cloudExpiresAt: string | null;
    cloudDeletedAt: string | null;
  };
  readonly receipts = new Map<
    string,
    {
      token: string;
      messageId: string;
      receiverUserId: string;
      expiresAtMs: number;
      consumedAt: string | null;
    }
  >();
  nowMs = Date.parse('2026-12-08T12:00:00.000Z');
  private seq = 0;

  constructor(initialExpiresAt = '2027-01-07T10:00:00.000Z', mediaPath = 'conv-1/user-bob/notes.txt') {
    this.message = {
      id: 'srv-receipt-msg-1',
      senderId: 'user-bob',
      mediaPath,
      downloadedAt: null,
      cloudExpiresAt: initialExpiresAt,
      cloudDeletedAt: null,
    };
    this.storageObjects.add(mediaPath);
  }

  createReceipt(actorId: string, messageId: string) {
    if (messageId !== this.message.id) {
      return { data: null, error: { code: 'P0001', message: 'Attachment message not found' } };
    }
    if (!this.participants.has(actorId)) {
      return { data: null, error: { code: 'P0001', message: 'You are not allowed to access this conversation' } };
    }
    if (this.message.senderId === actorId) {
      return { data: null, error: { code: 'P0001', message: 'Only the attachment receiver can request a download receipt' } };
    }
    const cloudExpired =
      Boolean(this.message.cloudDeletedAt) ||
      (this.message.cloudExpiresAt !== null && Date.parse(this.message.cloudExpiresAt) <= this.nowMs);
    if (cloudExpired || !this.storageObjects.has(this.message.mediaPath)) {
      return { data: null, error: { code: 'P0002', message: 'Attachment is no longer available in cloud storage.' } };
    }

    const token = `receipt-${++this.seq}-${'a'.repeat(54)}`;
    const expiresAtMs = this.nowMs + 15 * 60 * 1000;
    const expiresAt = new Date(expiresAtMs).toISOString();
    this.receipts.set(token, {
      token,
      messageId,
      receiverUserId: actorId,
      expiresAtMs,
      consumedAt: null,
    });

    return {
      data: [
        {
          receipt_token: token,
          message_id: this.message.id,
          expires_at: expiresAt,
        },
      ],
      error: null,
    };
  }

  confirmDownload(actorId: string, messageId: string, receiptToken: string) {
    const receipt = this.receipts.get(receiptToken);
    if (!receipt) {
      return { data: null, error: { code: 'P0001', message: 'Download receipt is invalid' } };
    }
    if (receipt.receiverUserId !== actorId) {
      return { data: null, error: { code: 'P0001', message: 'Download receipt does not belong to you' } };
    }
    if (receipt.messageId !== messageId) {
      return { data: null, error: { code: 'P0001', message: 'Download receipt does not match this attachment' } };
    }
    if (receipt.consumedAt !== null) {
      return { data: null, error: { code: 'P0001', message: 'Download receipt has already been used' } };
    }
    if (receipt.expiresAtMs <= this.nowMs) {
      return { data: null, error: { code: 'P0001', message: 'Download receipt has expired' } };
    }

    const nowIso = new Date(this.nowMs).toISOString();
    receipt.consumedAt = nowIso;
    if (!this.message.downloadedAt) {
      this.message.downloadedAt = nowIso;
    }
    const candidateExpiryMs = this.nowMs + 24 * 60 * 60 * 1000;
    const currentExpiryMs = this.message.cloudExpiresAt ? Date.parse(this.message.cloudExpiresAt) : Infinity;
    this.message.cloudExpiresAt = new Date(Math.min(currentExpiryMs, candidateExpiryMs)).toISOString();

    return {
      data: [
        {
          message_id: this.message.id,
          downloaded_at: this.message.downloadedAt,
          cloud_expires_at: this.message.cloudExpiresAt,
          cloud_deleted_at: this.message.cloudDeletedAt,
        },
      ],
      error: null,
    };
  }
}

function createHarnessClient(
  harness: ReceiptServerHarness,
  actorId: string,
  options?: {
    onRpc?: (fn: string, args: Record<string, unknown>) => void;
    overrideConfirmError?: { code: string; message: string } | null;
  }
): SupabaseClient<Database> {
  let signedCount = 0;
  return {
    from: (table: string) => {
      if (table !== 'messages') {
        throw new Error(`Unexpected table query: ${table}`);
      }
      return {
        select: () => ({
          eq: (_col: string, id: string) => ({
            maybeSingle: async () => {
              if (id !== harness.message.id || !harness.participants.has(actorId)) {
                return { data: null, error: null };
              }
              return {
                data: {
                  downloaded_at: harness.message.downloadedAt,
                  cloud_expires_at: harness.message.cloudExpiresAt,
                  cloud_deleted_at: harness.message.cloudDeletedAt,
                },
                error: null,
              };
            },
          }),
        }),
      };
    },
    storage: {
      from: () => ({
        createSignedUrl: async (path: string) => {
          signedCount += 1;
          return { data: { signedUrl: `https://storage.test/${path}?sig=${signedCount}` }, error: null };
        },
      }),
    },
    rpc: async (fn: string, args: Record<string, unknown>) => {
      options?.onRpc?.(fn, args);
      if (fn === 'create_attachment_download_receipt') {
        return harness.createReceipt(actorId, String(args.p_message_id ?? ''));
      }
      if (fn === 'confirm_attachment_download') {
        if (options?.overrideConfirmError) {
          return { data: null, error: options.overrideConfirmError };
        }
        return harness.confirmDownload(
          actorId,
          String(args.p_message_id ?? ''),
          String(args.p_receipt_token ?? '')
        );
      }
      throw new Error(`Unexpected RPC: ${fn}`);
    },
  } as unknown as SupabaseClient<Database>;
}

function createMockAndroidPlugin(): {
  plugin: WaylineAttachmentPlugin;
  tempFiles: Map<string, { fileName: string; mimeType: string; sizeBytes: number; bytes: Uint8Array }>;
  privateFiles: Map<string, { fileName: string; mimeType: string; sizeBytes: number; localUri: string }>;
  mediaStoreSaves: Array<{ messageId: string; fileName: string; mimeType: string; category: string }>;
  uploadedCalls: Array<{ uploadId: string; tempFileId: string; mediaPath: string; bucket: string }>;
  downloadCalls: Array<{ messageId: string; signedUrl: string; expectedSizeBytes?: number | null }>;
  deletedTempIds: string[];
  cleanupCalls: Array<number | undefined>;
  failNextUpload: boolean;
  failNextDownloadMessage: string | null;
  emitProgress: (event: AttachmentUploadProgressEvent) => void;
  seedPickedItem: (item: PickedNativeItem, bytes?: Uint8Array) => void;
} {
  const tempFiles = new Map<string, { fileName: string; mimeType: string; sizeBytes: number; bytes: Uint8Array }>();
  const privateFiles = new Map<string, { fileName: string; mimeType: string; sizeBytes: number; localUri: string }>();
  const mediaStoreSaves: Array<{ messageId: string; fileName: string; mimeType: string; category: string }> = [];
  const uploadedCalls: Array<{ uploadId: string; tempFileId: string; mediaPath: string; bucket: string }> = [];
  const downloadCalls: Array<{ messageId: string; signedUrl: string; expectedSizeBytes?: number | null }> = [];
  const deletedTempIds: string[] = [];
  const cleanupCalls: Array<number | undefined> = [];
  const listeners = new Set<(event: AttachmentUploadProgressEvent) => void>();

  let nextGalleryItems: PickedNativeItem[] = [];
  const state = {
    failNextUpload: false,
    failNextDownloadMessage: null as string | null,
  };

  const plugin: WaylineAttachmentPlugin = {
    pickVisualMedia: async () => ({
      canceled: false,
      items: nextGalleryItems,
      rejectedCount: 0,
    }),
    capturePhoto: async () => ({
      canceled: false,
      item: nextGalleryItems[0],
    }),
    pickDocuments: async () => ({
      canceled: false,
      items: nextGalleryItems,
      rejectedCount: 0,
    }),
    uploadTempAttachment: async (options) => {
      uploadedCalls.push({
        uploadId: options.uploadId,
        tempFileId: options.tempFileId,
        mediaPath: options.mediaPath,
        bucket: options.bucket,
      });
      const entry = tempFiles.get(options.tempFileId);
      if (!entry) throw new Error('Selected temporary file could not be found.');
      if (state.failNextUpload) {
        state.failNextUpload = false;
        throw new Error('HTTP 503 network interruption');
      }
      for (const pct of [25, 65, 100]) {
        const evt: AttachmentUploadProgressEvent = {
          uploadId: options.uploadId,
          loadedBytes: Math.round((entry.sizeBytes * pct) / 100),
          totalBytes: entry.sizeBytes,
          percent: pct,
        };
        listeners.forEach((fn) => fn(evt));
      }
      return { uploaded: true, duplicate: false, sizeBytes: entry.sizeBytes };
    },
    promoteTempToPrivateAttachment: async (options) => {
      const entry = tempFiles.get(options.tempFileId);
      if (!entry) throw new Error('Temporary attachment file is missing.');
      tempFiles.delete(options.tempFileId);
      const localUri = `http://localhost/_capacitor_file_/data/user/0/com.wayline.gps/files/attachments/${options.messageId}/${options.fileName ?? entry.fileName}`;
      privateFiles.set(options.messageId, {
        fileName: options.fileName ?? entry.fileName,
        mimeType: options.mimeType ?? entry.mimeType,
        sizeBytes: entry.sizeBytes,
        localUri,
      });
      return {
        saved: true,
        messageId: options.messageId,
        fileName: options.fileName ?? entry.fileName,
        mimeType: options.mimeType ?? entry.mimeType,
        sizeBytes: entry.sizeBytes,
        localUri,
      };
    },
    downloadPrivateAttachment: async (options) => {
      downloadCalls.push({
        messageId: options.messageId,
        signedUrl: options.signedUrl,
        expectedSizeBytes: options.expectedSizeBytes,
      });
      if (state.failNextDownloadMessage) {
        const msg = state.failNextDownloadMessage;
        state.failNextDownloadMessage = null;
        throw new Error(msg);
      }
      const sizeBytes = options.expectedSizeBytes ?? 128;
      const localUri = `http://localhost/_capacitor_file_/data/user/0/com.wayline.gps/files/attachments/${options.messageId}/${options.fileName}`;
      privateFiles.set(options.messageId, {
        fileName: options.fileName,
        mimeType: options.mimeType,
        sizeBytes,
        localUri,
      });
      return {
        saved: true,
        messageId: options.messageId,
        fileName: options.fileName,
        mimeType: options.mimeType,
        sizeBytes,
        localUri,
      };
    },
    hasPrivateAttachment: async (options) => {
      const entry = privateFiles.get(options.messageId);
      if (!entry) return { exists: false };
      return {
        exists: true,
        fileName: entry.fileName,
        mimeType: entry.mimeType,
        sizeBytes: entry.sizeBytes,
        localUri: entry.localUri,
      };
    },
    getPrivateAttachmentInfo: async (options) => {
      const entry = privateFiles.get(options.messageId);
      if (!entry) return { exists: false };
      return {
        exists: true,
        messageId: options.messageId,
        fileName: entry.fileName,
        mimeType: entry.mimeType,
        sizeBytes: entry.sizeBytes,
        localUri: entry.localUri,
      };
    },
    deletePrivateAttachment: async (options) => {
      const existed = privateFiles.delete(options.messageId);
      return { deleted: existed };
    },
    saveToMediaStore: async (options) => {
      const entry = privateFiles.get(options.messageId);
      if (!entry) throw new Error('Local attachment copy missing.');
      mediaStoreSaves.push(options);
      const duplicateCount = mediaStoreSaves.filter(
        (item) => item.fileName.toLowerCase() === options.fileName.toLowerCase()
      ).length;
      const resolvedName =
        duplicateCount > 1
          ? deduplicateFileName(options.fileName, new Set([options.fileName.toLowerCase()]))
          : options.fileName;
      return {
        saved: true,
        fileName: resolvedName,
        relativePath: resolveMediaStoreSubdir(options.category),
      };
    },
    deleteTempAttachment: async (options) => {
      deletedTempIds.push(options.tempFileId);
      return { deleted: tempFiles.delete(options.tempFileId) };
    },
    cleanupStaleTempFiles: async (options) => {
      cleanupCalls.push(options?.maxAgeMs);
      return { removedCount: tempFiles.size };
    },
    addListener: async (_eventName, listenerFunc) => {
      listeners.add(listenerFunc);
      return {
        remove: async () => {
          listeners.delete(listenerFunc);
        },
      };
    },
  };

  return {
    plugin,
    tempFiles,
    privateFiles,
    mediaStoreSaves,
    uploadedCalls,
    downloadCalls,
    deletedTempIds,
    cleanupCalls,
    get failNextUpload() {
      return state.failNextUpload;
    },
    set failNextUpload(val: boolean) {
      state.failNextUpload = val;
    },
    get failNextDownloadMessage() {
      return state.failNextDownloadMessage;
    },
    set failNextDownloadMessage(val: string | null) {
      state.failNextDownloadMessage = val;
    },
    emitProgress: (evt) => listeners.forEach((fn) => fn(evt)),
    seedPickedItem: (item, bytes = new Uint8Array([1, 2, 3, 4])) => {
      nextGalleryItems = [item];
      tempFiles.set(item.tempFileId, {
        fileName: item.fileName,
        mimeType: item.mimeType,
        sizeBytes: item.sizeBytes,
        bytes,
      });
    },
  };
}

test('attachmentLogic validates safe files, rejects blocked executables/scripts, empty files, and >25MB files', () => {
  assert.equal(validateAttachmentCandidate({ fileName: 'photo.jpg', mimeType: 'image/jpeg', sizeBytes: 1024 }).valid, true);
  assert.equal(validateAttachmentCandidate({ fileName: 'report.pdf', mimeType: 'application/pdf', sizeBytes: 2048 }).valid, true);
  assert.equal(validateAttachmentCandidate({ fileName: 'clip.mp4', mimeType: 'video/mp4', sizeBytes: ATTACHMENT_MAX_SIZE_BYTES }).valid, true);

  for (const dangerous of ['malware.apk', 'installer.exe', 'script.sh', 'payload.js', 'macro.bat', 'setup.msi', 'dropper.ps1']) {
    const res = validateAttachmentCandidate({ fileName: dangerous, mimeType: 'application/octet-stream', sizeBytes: 100 });
    assert.equal(res.valid, false, `Expected ${dangerous} to be blocked`);
    assert.ok(res.error?.includes('blocked'));
  }

  const blockedMime = validateAttachmentCandidate({
    fileName: 'renamed.dat',
    mimeType: 'application/vnd.android.package-archive',
    sizeBytes: 500,
  });
  assert.equal(blockedMime.valid, false);

  const emptyFile = validateAttachmentCandidate({ fileName: 'empty.txt', mimeType: 'text/plain', sizeBytes: 0 });
  assert.equal(emptyFile.valid, false);

  const tooBig = validateAttachmentCandidate({
    fileName: 'huge.zip',
    mimeType: 'application/zip',
    sizeBytes: ATTACHMENT_MAX_SIZE_BYTES + 1,
  });
  assert.equal(tooBig.valid, false);
  assert.ok(tooBig.error?.includes('25 MB'));
});

test('attachmentLogic handles sanitization, classification, badge/size formatting, expiry, and deduplication', () => {
  assert.equal(sanitizeFileName('folder/evil\\name\n.pdf'), 'folder_evil_name_.pdf');
  assert.equal(getFileExtension('Archive.TAR.GZ'), 'gz');
  assert.equal(inferMimeTypeFromFileName('notes.gpx', 'application/octet-stream'), 'application/gpx+xml');

  assert.equal(classifyAttachmentKind('image/jpeg', 'pic.jpg'), 'image');
  assert.equal(toMessageTypeForAttachment('image'), 'image');
  assert.equal(classifyAttachmentKind('video/mp4', 'clip.mp4'), 'video');
  assert.equal(toMessageTypeForAttachment('video'), 'file');
  assert.equal(classifyAttachmentKind('audio/mpeg', 'song.mp3'), 'audio');
  assert.equal(classifyAttachmentKind('application/pdf', 'doc.pdf'), 'document');

  assert.equal(formatFileSize(512), '512 B');
  assert.equal(formatFileSize(1536), '1.5 KB');
  assert.equal(formatFileSize(5 * 1024 * 1024), '5 MB');
  assert.equal(formatAttachmentBadgeLabel('deck.pptx', null), 'PPTX');

  assert.equal(resolveMediaStoreSubdir('image'), 'Pictures/Wayline');
  assert.equal(resolveMediaStoreSubdir('video'), 'Movies/Wayline');
  assert.equal(resolveMediaStoreSubdir('document'), 'Download/Wayline');

  const used = new Set(['photo.jpg', 'photo (1).jpg']);
  assert.equal(deduplicateFileName('photo.jpg', used), 'photo (2).jpg');

  assert.equal(getAttachmentPreviewLabel('image', 'a.jpg', 'image/jpeg'), 'Photo');
  assert.equal(getAttachmentPreviewLabel('file', 'b.mp4', 'video/mp4'), 'Video');
  assert.equal(getAttachmentPreviewLabel('file', 'c.pdf', 'application/pdf'), 'c.pdf');

  const now = Date.parse('2026-12-08T12:00:00.000Z');
  assert.equal(isAttachmentCloudExpired({ cloudExpiresAt: '2026-12-09T12:00:00.000Z', cloudDeletedAt: null }, now), false);
  assert.equal(isAttachmentCloudExpired({ cloudExpiresAt: '2026-12-08T11:59:59.000Z', cloudDeletedAt: null }, now), true);
  assert.equal(isAttachmentCloudExpired({ cloudExpiresAt: '2026-12-10T00:00:00.000Z', cloudDeletedAt: '2026-12-08T10:00:00.000Z' }, now), true);

  assert.equal(
    buildAttachmentMediaPath('conv-1', 'user-a', 'uuid-1', 'PDF'),
    'conv-1/user-a/uuid-1.pdf'
  );
});

test('buildCandidatesFromBlobs enforces batch limit and separates valid vs rejected items', () => {
  const items = [
    { file: new Blob([new Uint8Array([1, 2])], { type: 'image/png' }), fileName: 'snap.png' },
    { file: new Blob([new Uint8Array([3, 4])], { type: 'application/octet-stream' }), fileName: 'bad.apk' },
  ];
  const res = buildCandidatesFromBlobs(items);
  assert.equal(res.candidates.length, 1);
  assert.equal(res.candidates[0].messageType, 'image');
  assert.equal(res.rejectedReasons.length, 1);

  const many = Array.from({ length: ATTACHMENT_MAX_FILES_PER_BATCH + 2 }, (_, idx) => ({
    file: new Blob([new Uint8Array([1])], { type: 'text/plain' }),
    fileName: `file-${idx}.txt`,
  }));
  const batchRes = buildCandidatesFromBlobs(many);
  assert.equal(batchRes.candidates.length, ATTACHMENT_MAX_FILES_PER_BATCH);
  assert.ok(batchRes.rejectedReasons.some((r) => r.includes(`${ATTACHMENT_MAX_FILES_PER_BATCH}`)));
});

test('attachmentLocalStore persists app-private copies in IndexedDB and survives cloud expiry', async () => {
  const messageId = 'msg-local-idb-1';
  const payload = new Blob([new Uint8Array([10, 20, 30, 40])], { type: 'application/pdf' });

  assert.equal(await hasPrivateAttachmentCopy(messageId, 'guide.pdf'), false);
  await savePrivateAttachmentCopy({
    messageId,
    mediaPath: 'conv-1/user-a/guide.pdf',
    fileName: 'guide.pdf',
    mimeType: 'application/pdf',
    blob: payload,
  });

  assert.equal(await hasPrivateAttachmentCopy(messageId, 'guide.pdf'), true);
  const loaded = await getPrivateAttachmentCopy(messageId, 'guide.pdf');
  assert.ok(loaded);
  assert.equal(loaded.fileName, 'guide.pdf');
  assert.equal(loaded.sizeBytes, 4);

  await deletePrivateAttachmentCopy(messageId);
  assert.equal(await hasPrivateAttachmentCopy(messageId, 'guide.pdf'), false);
});

test('uploadAndSendAttachmentMessage uploads to chat-attachments, saves local copy, and reuses mediaPath on retry', async () => {
  const uploadPaths: string[] = [];
  const rpcCalls: Array<{ fn: string; args: Record<string, unknown> }> = [];
  let failRpcFirst = true;

  const mockClient = {
    auth: {
      getSession: async () => ({ data: { session: { access_token: 'tok' } } }),
    },
    storage: {
      from: (bucket: string) => {
        assert.equal(bucket, ATTACHMENT_STORAGE_BUCKET);
        return {
          upload: async (path: string) => {
            uploadPaths.push(path);
            if (uploadPaths.length > 1) {
              return { data: null, error: { statusCode: '409', message: 'Duplicate' } };
            }
            return { data: { path }, error: null };
          },
          createSignedUrl: async (path: string) => ({
            data: { signedUrl: `https://storage.test/${path}?sig=1` },
            error: null,
          }),
        };
      },
    },
    rpc: async (fn: string, args: Record<string, unknown>) => {
      rpcCalls.push({ fn, args });
      if (failRpcFirst) {
        failRpcFirst = false;
        return { data: null, error: { code: '57014', message: 'timeout' } };
      }
      return {
        data: [
          {
            id: 'srv-attach-1',
            conversation_id: args.p_conversation_id,
            sender_id: 'user-alice',
            body: 'trip-itinerary.pdf',
            created_at: '2026-12-08T10:00:00.000Z',
            reply_to_message_id: args.p_reply_to_message_id,
            reply_body: null,
            reply_sender_id: null,
            message_type: 'file',
            media_path: args.p_media_path,
            media_mime_type: args.p_media_mime_type,
            media_duration_ms: null,
            media_size_bytes: args.p_file_size_bytes,
            file_name: args.p_file_name,
            file_size_bytes: args.p_file_size_bytes,
            downloaded_at: null,
            cloud_deleted_at: null,
            cloud_expires_at: '2027-01-07T10:00:00.000Z',
          },
        ],
        error: null,
      };
    },
  } as unknown as SupabaseClient<Database>;

  const candidate = makeCandidate();
  let capturedPath = '';
  await assert.rejects(
    async () => {
      await uploadAndSendAttachmentMessage({
        client: mockClient,
        conversationId: 'conv-1',
        senderId: 'user-alice',
        attachment: candidate,
        isAndroidNative: false,
      });
    },
    (err: { mediaPath?: string }) => {
      capturedPath = err.mediaPath ?? '';
      return capturedPath === 'conv-1/user-alice/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.pdf';
    }
  );

  const retryRes = await uploadAndSendAttachmentMessage({
    client: mockClient,
    conversationId: 'conv-1',
    senderId: 'user-alice',
    attachment: candidate,
    existingMediaPath: capturedPath,
    isAndroidNative: false,
  });

  assert.equal(retryRes.mediaPath, capturedPath);
  assert.equal(retryRes.message.id, 'srv-attach-1');
  assert.equal(retryRes.message.messageType, 'file');
  assert.equal(retryRes.message.fileName, 'trip-itinerary.pdf');
  assert.equal(uploadPaths[0], uploadPaths[1]);
  assert.equal(rpcCalls[1].fn, 'send_attachment_message');
  assert.equal(await hasPrivateAttachmentCopy('srv-attach-1', 'trip-itinerary.pdf'), true);

  await deletePrivateAttachmentCopy('srv-attach-1');
});

test('download receipt protocol enforces receiver-only receipt creation, single-use, wrong-user/wrong-msg/expiry, and concurrency', async () => {
  const harness = new ReceiptServerHarness();
  const senderClient = createHarnessClient(harness, 'user-bob');
  const outsiderClient = createHarnessClient(harness, 'user-charlie');
  const receiverClient = createHarnessClient(harness, 'user-alice');

  // Sender and non-participant cannot request receipt
  await assert.rejects(
    () => createAttachmentDownloadReceipt(senderClient, harness.message.id),
    /only the attachment receiver|not allowed/i
  );
  await assert.rejects(
    () => createAttachmentDownloadReceipt(outsiderClient, harness.message.id),
    /not allowed/i
  );

  // Valid receiver requests receipt
  const receipt = await createAttachmentDownloadReceipt(receiverClient, harness.message.id);
  assert.ok(receipt.receiptToken.length >= 32);

  // Direct confirmation without valid receipt / wrong user / wrong message fail
  const noReceipt = await confirmAttachmentDownload(receiverClient, harness.message.id, '');
  assert.equal(noReceipt.ok, false);

  const wrongUser = await confirmAttachmentDownload(outsiderClient, harness.message.id, receipt.receiptToken);
  assert.equal(wrongUser.ok, false);
  assert.equal(wrongUser.ok ? false : wrongUser.permanent, true);

  const wrongMessage = await confirmAttachmentDownload(receiverClient, 'other-msg-id', receipt.receiptToken);
  assert.equal(wrongMessage.ok, false);

  // Concurrent confirmations: only one succeeds, the other is rejected
  const [c1, c2] = await Promise.all([
    confirmAttachmentDownload(receiverClient, harness.message.id, receipt.receiptToken),
    confirmAttachmentDownload(receiverClient, harness.message.id, receipt.receiptToken),
  ]);
  const successes = [c1, c2].filter((r) => r.ok);
  const failures = [c1, c2].filter((r) => !r.ok);
  assert.equal(successes.length, 1);
  assert.equal(failures.length, 1);

  // Expired receipt is rejected
  const receipt2 = await createAttachmentDownloadReceipt(receiverClient, harness.message.id);
  harness.nowMs += 16 * 60 * 1000;
  const expired = await confirmAttachmentDownload(receiverClient, harness.message.id, receipt2.receiptToken);
  assert.equal(expired.ok, false);

  // Missing object in chat-attachments rejects receipt creation
  harness.storageObjects.delete(harness.message.mediaPath);
  await assert.rejects(
    () => createAttachmentDownloadReceipt(receiverClient, harness.message.id),
    /no longer available/i
  );
});

test('ensureAttachmentLocalCopy uses receipt -> download -> persist -> confirm sequence, retries pending confirmation without re-requesting receipt, and does not extend cached retention', async () => {
  const harness = new ReceiptServerHarness('2027-01-07T10:00:00.000Z');
  const msgId = harness.message.id;
  await deletePrivateAttachmentCopy(msgId);
  await deletePendingAttachmentConfirmation(msgId);

  const rpcSequence: string[] = [];
  const failingDownloadClient = createHarnessClient(harness, 'user-alice', {
    onRpc: (fn) => rpcSequence.push(fn),
  });

  const baseMessage: ChatMessage = {
    id: msgId,
    conversationId: 'conv-1',
    senderId: 'user-bob',
    body: 'notes.txt',
    createdAt: '2026-12-08T10:00:00.000Z',
    messageType: 'file',
    mediaPath: 'conv-1/user-bob/notes.txt',
    mediaMimeType: 'text/plain',
    fileName: 'notes.txt',
    fileSizeBytes: 5,
    downloadedAt: null,
    cloudDeletedAt: null,
    cloudExpiresAt: '2027-01-07T10:00:00.000Z',
  };

  // 1. Failed download must persist pending BEFORE download, then remove pending receipt and NOT confirm
  let pendingSeenDuringDownload = false;
  await assert.rejects(
    () =>
      ensureAttachmentLocalCopy({
        client: failingDownloadClient,
        message: baseMessage,
        currentUserId: 'user-alice',
        isAndroidNative: false,
        fetcher: async () => {
          const pendingDuringFetch = await getPendingAttachmentConfirmation(msgId);
          pendingSeenDuringDownload = Boolean(pendingDuringFetch?.receiptToken);
          return new Response('missing', { status: 500 });
        },
      }),
    /could not download/i
  );
  assert.equal(pendingSeenDuringDownload, true);
  assert.deepEqual(rpcSequence, ['create_attachment_download_receipt']);
  assert.equal(harness.message.downloadedAt, null);
  assert.equal(await getPendingAttachmentConfirmation(msgId), null);

  // 2. Download succeeds, local save succeeds, confirm_attachment_download fails transiently ->
  // local copy remains usable and pending confirmation is retained.
  const transientConfirmClient = createHarnessClient(harness, 'user-alice', {
    onRpc: (fn) => rpcSequence.push(fn),
    overrideConfirmError: { code: '57014', message: 'Network timeout during confirm' },
  });
  rpcSequence.length = 0;

  const partial = await ensureAttachmentLocalCopy({
    client: transientConfirmClient,
    message: baseMessage,
    currentUserId: 'user-alice',
    isAndroidNative: false,
    fetcher: async () => new Response('hello', { status: 200 }),
  });

  assert.equal(partial.fromCache, false);
  assert.equal(partial.record.sizeBytes, 5);
  assert.deepEqual(rpcSequence, ['create_attachment_download_receipt', 'confirm_attachment_download']);
  assert.equal(harness.message.downloadedAt, null);
  const pending = await getPendingAttachmentConfirmation(msgId);
  assert.ok(pending?.receiptToken);

  // 3. Reopening retries confirmation with the stored receipt WITHOUT requesting a new receipt.
  const healthyClient = createHarnessClient(harness, 'user-alice', {
    onRpc: (fn) => rpcSequence.push(fn),
  });
  rpcSequence.length = 0;

  const confirmedRetry = await ensureAttachmentLocalCopy({
    client: healthyClient,
    message: baseMessage,
    currentUserId: 'user-alice',
    isAndroidNative: false,
    fetcher: async () => {
      throw new Error('Must not download again when cached copy exists');
    },
  });

  assert.equal(confirmedRetry.fromCache, true);
  assert.deepEqual(rpcSequence, ['confirm_attachment_download']);
  assert.ok(confirmedRetry.downloadedAt);
  assert.equal(confirmedRetry.cloudExpiresAt, '2026-12-09T12:00:00.000Z');
  assert.equal(await getPendingAttachmentConfirmation(msgId), null);

  // 4. Advance clock 5 hours and reopen cached copy: must NOT confirm again or extend 24h retention!
  harness.nowMs += 5 * 60 * 60 * 1000;
  rpcSequence.length = 0;
  const cachedMessage: ChatMessage = {
    ...baseMessage,
    downloadedAt: confirmedRetry.downloadedAt,
    cloudExpiresAt: confirmedRetry.cloudExpiresAt,
  };
  const reopen = await ensureAttachmentLocalCopy({
    client: healthyClient,
    message: cachedMessage,
    currentUserId: 'user-alice',
    isAndroidNative: false,
  });

  assert.equal(reopen.fromCache, true);
  assert.deepEqual(rpcSequence, []);
  assert.equal(reopen.cloudExpiresAt, '2026-12-09T12:00:00.000Z');

  // Verify offline survival after cloud deletion & failure without local copy
  await deletePrivateAttachmentCopy(msgId);
  const expiredCloudMsg: ChatMessage = {
    ...cachedMessage,
    cloudDeletedAt: '2026-12-10T00:00:00.000Z',
  };
  await assert.rejects(
    () =>
      ensureAttachmentLocalCopy({
        client: healthyClient,
        message: expiredCloudMsg,
        currentUserId: 'user-alice',
        isAndroidNative: false,
      }),
    /no longer available/i
  );

  // Signed URL cache sanity
  const cache = new AttachmentSignedUrlCache();
  const url1 = await resolveAttachmentSignedUrl({ client: healthyClient, mediaPath: 'p/a.jpg', cache });
  const url2 = await resolveAttachmentSignedUrl({ client: healthyClient, mediaPath: 'p/a.jpg', cache });
  const url3 = await resolveAttachmentSignedUrl({ client: healthyClient, mediaPath: 'p/a.jpg', cache, forceRefresh: true });
  assert.equal(url1, url2);
  assert.notEqual(url2, url3);
});

test('Android native picker, streaming upload/progress, temp cleanup, download, reopen via localUri, and MediaStore save never touch Base64', async () => {
  const mock = createMockAndroidPlugin();

  // 1. Native picker returns tempFileId & previewUrl with zero Base64 and builds multi-file batch safely
  const rawPickedItems: PickedNativeItem[] = [
    {
      tempFileId: 'temp-img-1',
      fileName: 'hike.jpg',
      mimeType: 'image/jpeg',
      sizeBytes: 2_500_000,
      previewUrl: 'http://localhost/_capacitor_file_/data/cache/attachment_temp/temp-img-1/hike.jpg',
    },
    {
      tempFileId: 'temp-doc-2',
      fileName: 'route.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 640_000,
      previewUrl: null,
    },
    {
      tempFileId: 'temp-bad-3',
      fileName: 'trojan.apk',
      mimeType: 'application/vnd.android.package-archive',
      sizeBytes: 1024,
      previewUrl: null,
    },
  ];
  for (const item of rawPickedItems) {
    mock.seedPickedItem(item);
  }
  const built = buildCandidatesFromNativeItems(rawPickedItems, { nativePlugin: mock.plugin, isAndroidNative: true });
  assert.equal(built.candidates.length, 2);
  assert.equal(built.rejectedReasons.length, 1);
  assert.equal(built.candidates[0].file, null);
  assert.equal(built.candidates[0].nativeTempFileId, 'temp-img-1');
  assert.ok(built.candidates[0].previewUrl?.includes('/_capacitor_file_/'));
  assert.equal(built.candidates[1].file, null);
  assert.equal(built.candidates[1].previewUrl, null);
  // Blocked picked temp item is deleted
  assert.ok(mock.deletedTempIds.includes('temp-bad-3'));

  // Also exercise native picker wrappers
  mock.seedPickedItem(rawPickedItems[0]);
  const galleryRes = await pickNativeGalleryAttachments({ nativePlugin: mock.plugin, isAndroidNative: true });
  assert.equal(galleryRes?.candidates[0].nativeTempFileId, 'temp-img-1');
  mock.seedPickedItem(rawPickedItems[0]);
  const cameraRes = await captureNativeCameraAttachment({ nativePlugin: mock.plugin, isAndroidNative: true });
  assert.equal(cameraRes?.candidates[0].nativeTempFileId, 'temp-img-1');
  mock.seedPickedItem(rawPickedItems[1]);
  const docsRes = await pickNativeDocumentAttachments({ nativePlugin: mock.plugin, isAndroidNative: true });
  assert.equal(docsRes?.candidates[0].nativeTempFileId, 'temp-doc-2');

  // 2. Streaming upload reports progress, retries without losing temp file, then promotes temp to private storage
  mock.seedPickedItem(rawPickedItems[0]);
  const nativeCandidate = built.candidates[0];
  const progressEvents: number[] = [];

  const nativeClient = {
    auth: {
      getSession: async () => ({ data: { session: { access_token: 'jwt-user-token' } } }),
    },
    storage: {
      from: () => ({
        upload: async () => {
          throw new Error('Web SDK upload must not run when native temp upload is active');
        },
        createSignedUrl: async (path: string) => ({
          data: { signedUrl: `https://storage.test/${path}?sig=native` },
          error: null,
        }),
      }),
    },
    rpc: async (fn: string, args: Record<string, unknown>) => {
      if (fn === 'send_attachment_message') {
        return {
          data: [
            {
              id: 'srv-native-sent-1',
              conversation_id: args.p_conversation_id,
              sender_id: 'user-bob',
              body: 'Photo',
              created_at: '2026-12-08T11:00:00.000Z',
              reply_to_message_id: null,
              reply_body: null,
              reply_sender_id: null,
              message_type: 'image',
              media_path: args.p_media_path,
              media_mime_type: args.p_media_mime_type,
              media_duration_ms: null,
              media_size_bytes: args.p_file_size_bytes,
              file_name: args.p_file_name,
              file_size_bytes: args.p_file_size_bytes,
              downloaded_at: null,
              cloud_deleted_at: null,
              cloud_expires_at: '2027-01-07T11:00:00.000Z',
            },
          ],
          error: null,
        };
      }
      throw new Error(`Unexpected RPC ${fn}`);
    },
  } as unknown as SupabaseClient<Database>;

  mock.failNextUpload = true;
  await assert.rejects(() =>
    uploadAndSendAttachmentMessage({
      client: nativeClient,
      conversationId: 'conv-native',
      senderId: 'user-bob',
      attachment: nativeCandidate,
      nativePlugin: mock.plugin,
      isAndroidNative: true,
      supabaseUrl: 'https://proj.supabase.co',
      supabaseAnonKey: 'anon-key',
    })
  );
  // Temp file must still exist for Retry
  assert.equal(mock.tempFiles.has('temp-img-1'), true);

  const sentNative = await uploadAndSendAttachmentMessage({
    client: nativeClient,
    conversationId: 'conv-native',
    senderId: 'user-bob',
    attachment: nativeCandidate,
    onProgress: (p) => progressEvents.push(p),
    nativePlugin: mock.plugin,
    isAndroidNative: true,
    supabaseUrl: 'https://proj.supabase.co',
    supabaseAnonKey: 'anon-key',
  });
  assert.equal(sentNative.message.id, 'srv-native-sent-1');
  assert.ok(progressEvents.some((p) => p > 12 && p < 88));
  assert.equal(progressEvents.at(-1), 100);
  // Temp file promoted into private storage and removed from temp
  assert.equal(mock.tempFiles.has('temp-img-1'), false);
  assert.equal(mock.privateFiles.has('srv-native-sent-1'), true);

  // Discarding a candidate cleans its native temp file
  await deleteNativeTempAttachments([built.candidates[1]], {
    nativePlugin: mock.plugin,
    isAndroidNative: true,
  });
  assert.ok(mock.deletedTempIds.includes('temp-doc-2'));

  // 3. Receiver native download verifies size, stages atomically, confirms receipt, reopens via localUri, and saves to MediaStore without Base64
  const harness = new ReceiptServerHarness();
  const recvClient = createHarnessClient(harness, 'user-alice');
  const recvMsg: ChatMessage = {
    id: harness.message.id,
    conversationId: 'conv-native',
    senderId: 'user-bob',
    body: 'trail-video.mp4',
    createdAt: '2026-12-08T11:30:00.000Z',
    messageType: 'file',
    mediaPath: 'conv-native/user-bob/trail-video.mp4',
    mediaMimeType: 'video/mp4',
    fileName: 'trail-video.mp4',
    fileSizeBytes: 8_500_000,
    downloadedAt: null,
    cloudDeletedAt: null,
    cloudExpiresAt: '2027-01-07T11:30:00.000Z',
  };

  // Partial/corrupted download fails and does NOT confirm receipt
  mock.failNextDownloadMessage = 'Downloaded attachment size mismatch';
  await assert.rejects(() =>
    ensureAttachmentLocalCopy({
      client: recvClient,
      message: recvMsg,
      currentUserId: 'user-alice',
      nativePlugin: mock.plugin,
      isAndroidNative: true,
    })
  );
  assert.equal(harness.message.downloadedAt, null);

  // Successful native streaming download confirms receipt and saves localUri (blob is null)
  const recvResult = await ensureAttachmentLocalCopy({
    client: recvClient,
    message: recvMsg,
    currentUserId: 'user-alice',
    nativePlugin: mock.plugin,
    isAndroidNative: true,
  });
  assert.equal(recvResult.fromCache, false);
  assert.equal(recvResult.record.blob, null);
  assert.ok(recvResult.record.localUri?.includes('/_capacitor_file_/'));
  assert.ok(recvResult.downloadedAt);

  // Reopen reads private attachment info using localUri (zero Base64)
  const reopenedNative = await getPrivateAttachmentCopy(recvMsg.id, recvMsg.fileName, {
    nativePlugin: mock.plugin,
    isAndroidNative: true,
  });
  assert.equal(reopenedNative?.blob, null);
  assert.ok(reopenedNative?.localUri?.includes('/_capacitor_file_/'));

  // Save to MediaStore references messageId directly (zero Base64) and handles duplicates cleanly
  const saved1 = await saveAttachmentMessageToDevice({
    client: recvClient,
    message: {
      ...recvMsg,
      downloadedAt: recvResult.downloadedAt,
      cloudExpiresAt: recvResult.cloudExpiresAt,
    },
    currentUserId: 'user-alice',
    nativePlugin: mock.plugin,
    isAndroidNative: true,
  });
  assert.equal(saved1.saved, true);
  assert.equal(saved1.fileName, 'trail-video.mp4');
  assert.equal(saved1.locationLabel, 'Movies/Wayline');

  const saved2 = await saveBlobToDeviceStorage(
    {
      messageId: recvMsg.id,
      fileName: 'trail-video.mp4',
      mimeType: 'video/mp4',
      blob: null,
    },
    { nativePlugin: mock.plugin, isAndroidNative: true }
  );
  assert.equal(saved2.fileName, 'trail-video (1).mp4');

  // Stale temp cleanup invokes native cleanup while leaving persistent private files untouched
  await cleanupStaleNativeTempFiles(3600_000, { nativePlugin: mock.plugin, isAndroidNative: true });
  assert.equal(mock.cleanupCalls[0], 3600_000);
  assert.equal(
    await hasPrivateAttachmentCopy(recvMsg.id, recvMsg.fileName, {
      nativePlugin: mock.plugin,
      isAndroidNative: true,
    }),
    true
  );
});

test('crash-safe receipt persistence: persistence failure aborts before download, local save failure deletes pending, and expired receipts recover only when downloaded_at is null', async () => {
  const harness = new ReceiptServerHarness('2027-01-07T10:00:00.000Z');
  const msgId = harness.message.id;
  await deletePrivateAttachmentCopy(msgId);
  await deletePendingAttachmentConfirmation(msgId);

  const baseMessage: ChatMessage = {
    id: msgId,
    conversationId: 'conv-1',
    senderId: 'user-bob',
    body: 'notes.txt',
    createdAt: '2026-12-08T10:00:00.000Z',
    messageType: 'file',
    mediaPath: 'conv-1/user-bob/notes.txt',
    mediaMimeType: 'text/plain',
    fileName: 'notes.txt',
    fileSizeBytes: 5,
    downloadedAt: null,
    cloudDeletedAt: null,
    cloudExpiresAt: '2027-01-07T10:00:00.000Z',
  };

  // A. Failure to persist pending receipt must abort BEFORE starting download or calling confirm
  const rpcA: string[] = [];
  let fetchCalledA = false;
  const originalOpen = globalThis.indexedDB.open.bind(globalThis.indexedDB);
  let failPendingOpen = false;
  const clientA = createHarnessClient(harness, 'user-alice', {
    onRpc: (fn) => {
      rpcA.push(fn);
      if (fn === 'create_attachment_download_receipt') {
        failPendingOpen = true;
      }
    },
  });

  (globalThis.indexedDB as { open: typeof originalOpen }).open = ((...args: Parameters<typeof originalOpen>) => {
    if (failPendingOpen) {
      failPendingOpen = false;
      throw new Error('IndexedDB write blocked');
    }
    return originalOpen(...args);
  }) as typeof originalOpen;

  try {
    await assert.rejects(
      () =>
        ensureAttachmentLocalCopy({
          client: clientA,
          message: baseMessage,
          currentUserId: 'user-alice',
          isAndroidNative: false,
          fetcher: async () => {
            fetchCalledA = true;
            return new Response('hello', { status: 200 });
          },
        }),
      /IndexedDB write blocked/i
    );
  } finally {
    (globalThis.indexedDB as { open: typeof originalOpen }).open = originalOpen;
  }
  assert.equal(fetchCalledA, false);
  assert.deepEqual(rpcA, ['create_attachment_download_receipt']);
  assert.equal(await getPendingAttachmentConfirmation(msgId), null);

  // B. Failure during local blob persistence removes pending receipt and does NOT call confirm
  const rpcB: string[] = [];
  const clientB = createHarnessClient(harness, 'user-alice', {
    onRpc: (fn) => rpcB.push(fn),
  });
  let failBlobSaveOpen = false;
  (globalThis.indexedDB as { open: typeof originalOpen }).open = ((...args: Parameters<typeof originalOpen>) => {
    if (failBlobSaveOpen) {
      failBlobSaveOpen = false;
      throw new Error('QuotaExceededError');
    }
    return originalOpen(...args);
  }) as typeof originalOpen;

  try {
    await assert.rejects(
      () =>
        ensureAttachmentLocalCopy({
          client: clientB,
          message: baseMessage,
          currentUserId: 'user-alice',
          isAndroidNative: false,
          fetcher: async () => {
            failBlobSaveOpen = true;
            return new Response('hello', { status: 200 });
          },
        }),
      /QuotaExceededError/i
    );
  } finally {
    (globalThis.indexedDB as { open: typeof originalOpen }).open = originalOpen;
  }
  assert.deepEqual(rpcB, ['create_attachment_download_receipt']);
  assert.equal(await getPendingAttachmentConfirmation(msgId), null);
  assert.equal(harness.message.downloadedAt, null);

  // C. Crash after local save -> pending receipt expires BEFORE confirm while server downloaded_at is null ->
  // Reopen detects expired receipt, checks server downloaded_at === null, issues a new receipt, and confirms.
  const transientClient = createHarnessClient(harness, 'user-alice', {
    overrideConfirmError: { code: '57014', message: 'Offline right after save' },
  });
  await ensureAttachmentLocalCopy({
    client: transientClient,
    message: baseMessage,
    currentUserId: 'user-alice',
    isAndroidNative: false,
    fetcher: async () => new Response('hello', { status: 200 }),
  });
  const expiredPending = await getPendingAttachmentConfirmation(msgId);
  assert.ok(expiredPending?.receiptToken);

  harness.nowMs += 20 * 60 * 1000;
  const rpcC: string[] = [];
  const recoveryClient = createHarnessClient(harness, 'user-alice', {
    onRpc: (fn) => rpcC.push(fn),
  });

  const recovered = await ensureAttachmentLocalCopy({
    client: recoveryClient,
    message: baseMessage,
    currentUserId: 'user-alice',
    isAndroidNative: false,
    fetcher: async () => {
      throw new Error('Must not re-download already persisted local copy');
    },
  });

  assert.equal(recovered.fromCache, true);
  assert.deepEqual(rpcC, [
    'confirm_attachment_download',
    'create_attachment_download_receipt',
    'confirm_attachment_download',
  ]);
  assert.ok(recovered.downloadedAt);
  assert.equal(recovered.cloudExpiresAt, '2026-12-09T12:20:00.000Z');
  assert.equal(await getPendingAttachmentConfirmation(msgId), null);

  // D. Already confirmed on server (downloaded_at set, stale client message.downloadedAt === null) + expired pending receipt ->
  // Must NOT issue a new receipt or extend/restart the 24-hour cleanup timer.
  const earlierConfirmedAt = '2026-12-08T08:00:00.000Z';
  const earlierExpiryAt = '2026-12-09T08:00:00.000Z';
  harness.message.downloadedAt = earlierConfirmedAt;
  harness.message.cloudExpiresAt = earlierExpiryAt;

  // Seed an expired pending receipt for the cached copy (simulating crash on another client)
  const staleReceipt = await createAttachmentDownloadReceipt(recoveryClient, msgId);
  const { savePendingAttachmentConfirmation } = await import('./attachmentLocalStore');
  await savePendingAttachmentConfirmation({
    messageId: msgId,
    receiptToken: staleReceipt.receiptToken,
    expiresAt: staleReceipt.expiresAt,
    createdAt: new Date(harness.nowMs).toISOString(),
  });
  harness.nowMs += 20 * 60 * 1000;

  const rpcD: string[] = [];
  const postConfirmClient = createHarnessClient(harness, 'user-alice', {
    onRpc: (fn) => rpcD.push(fn),
  });

  const staleClientOpen = await ensureAttachmentLocalCopy({
    client: postConfirmClient,
    message: baseMessage, // stale downloadedAt: null
    currentUserId: 'user-alice',
    isAndroidNative: false,
  });

  assert.equal(staleClientOpen.fromCache, true);
  assert.deepEqual(rpcD, ['confirm_attachment_download']);
  assert.equal(staleClientOpen.downloadedAt, earlierConfirmedAt);
  assert.equal(staleClientOpen.cloudExpiresAt, earlierExpiryAt);
  assert.equal(harness.message.cloudExpiresAt, earlierExpiryAt);
  assert.equal(await getPendingAttachmentConfirmation(msgId), null);

  await deletePrivateAttachmentCopy(msgId);
});
