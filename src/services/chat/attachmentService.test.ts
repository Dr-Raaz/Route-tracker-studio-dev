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
import { buildCandidatesFromBlobs } from './attachmentPicker';
import {
  deletePrivateAttachmentCopy,
  getPrivateAttachmentCopy,
  hasPrivateAttachmentCopy,
  savePrivateAttachmentCopy,
} from './attachmentLocalStore';
import {
  ensureAttachmentLocalCopy,
  resolveAttachmentSignedUrl,
  uploadAndSendAttachmentMessage,
} from './attachmentService';

function makeCandidate(overrides: Partial<AttachmentCandidate> = {}): AttachmentCandidate {
  const blob = overrides.file ?? new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'application/pdf' });
  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    file: blob,
    fileName: 'trip-itinerary.pdf',
    mimeType: 'application/pdf',
    sizeBytes: blob.size,
    category: 'document',
    messageType: 'file',
    extension: 'pdf',
    previewUrl: null,
    durationMs: null,
    ...overrides,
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

test('ensureAttachmentLocalCopy downloads once, confirms receiver download, and serves offline after cloud expiry', async () => {
  const msgId = 'srv-recv-attach-1';
  await deletePrivateAttachmentCopy(msgId);

  let signedUrlCalls = 0;
  let fetchCalls = 0;
  let confirmCalls = 0;

  const mockClient = {
    storage: {
      from: () => ({
        createSignedUrl: async (path: string) => {
          signedUrlCalls += 1;
          return { data: { signedUrl: `https://storage.test/${path}?sig=${signedUrlCalls}` }, error: null };
        },
      }),
    },
    rpc: async (fn: string, args: Record<string, unknown>) => {
      assert.equal(fn, 'confirm_attachment_download');
      assert.equal(args.p_message_id, msgId);
      confirmCalls += 1;
      return {
        data: [
          {
            message_id: msgId,
            downloaded_at: '2026-12-08T12:00:00.000Z',
            cloud_expires_at: '2026-12-09T12:00:00.000Z',
            cloud_deleted_at: null,
          },
        ],
        error: null,
      };
    },
  } as unknown as SupabaseClient<Database>;

  const cache = new AttachmentSignedUrlCache();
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

  const first = await ensureAttachmentLocalCopy({
    client: mockClient,
    message: baseMessage,
    currentUserId: 'user-alice',
    cache,
    fetcher: async () => {
      fetchCalls += 1;
      return new Response('hello', { status: 200 });
    },
  });

  assert.equal(first.fromCache, false);
  assert.equal(fetchCalls, 1);
  assert.equal(confirmCalls, 1);
  assert.equal(first.cloudExpiresAt, '2026-12-09T12:00:00.000Z');

  // Even after cloud deletion, receiver reuses app-private offline copy without hitting network or RPC.
  const expiredMessage: ChatMessage = {
    ...baseMessage,
    cloudDeletedAt: '2026-12-09T13:00:00.000Z',
  };
  const second = await ensureAttachmentLocalCopy({
    client: mockClient,
    message: expiredMessage,
    currentUserId: 'user-alice',
    cache,
    fetcher: async () => {
      fetchCalls += 1;
      return new Response('should-not-fetch', { status: 404 });
    },
  });

  assert.equal(second.fromCache, true);
  assert.equal(fetchCalls, 1);
  assert.equal(confirmCalls, 1);

  await deletePrivateAttachmentCopy(msgId);

  // Without a local copy, expired cloud attachment fails cleanly.
  await assert.rejects(
    async () => {
      await ensureAttachmentLocalCopy({
        client: mockClient,
        message: expiredMessage,
        currentUserId: 'user-alice',
        cache,
      });
    },
    /no longer available/i
  );

  // Verify signed URL cache hits and forceRefresh bypass
  const url1 = await resolveAttachmentSignedUrl({ client: mockClient, mediaPath: 'p/a.jpg', cache });
  const url2 = await resolveAttachmentSignedUrl({ client: mockClient, mediaPath: 'p/a.jpg', cache });
  const url3 = await resolveAttachmentSignedUrl({ client: mockClient, mediaPath: 'p/a.jpg', cache, forceRefresh: true });
  assert.equal(url1, url2);
  assert.notEqual(url2, url3);
});
