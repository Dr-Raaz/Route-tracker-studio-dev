import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../supabase/database.types';
import { toUserFacingChatError, type ChatMessage } from './chatService';
import {
  ATTACHMENT_STORAGE_BUCKET,
  AttachmentSignedUrlCache,
  buildAttachmentMediaPath,
  isAttachmentCloudExpired,
  sanitizeFileName,
  validateAttachmentCandidate,
  type AttachmentCandidate,
} from './attachmentLogic';
import {
  getPrivateAttachmentCopy,
  saveBlobToDeviceStorage,
  savePrivateAttachmentCopy,
  type LocalAttachmentRecord,
  type SaveToDeviceResult,
} from './attachmentLocalStore';

export interface UploadAndSendAttachmentParams {
  client: SupabaseClient<Database>;
  conversationId: string;
  senderId: string;
  attachment: AttachmentCandidate;
  existingMediaPath?: string | null;
  replyToMessageId?: string | null;
  onProgress?: (percent: number) => void;
}

export interface UploadAndSendAttachmentResult {
  message: ChatMessage;
  mediaPath: string;
}

export class AttachmentUploadError extends Error {
  readonly mediaPath: string;

  constructor(message: string, mediaPath: string) {
    super(message);
    this.name = 'AttachmentUploadError';
    this.mediaPath = mediaPath;
  }
}

export function toUserFacingAttachmentError(error: unknown): string {
  if (error instanceof AttachmentUploadError) return error.message;
  const msg = error instanceof Error ? error.message : '';
  if (/payload too large|entity too large|size limit|exceeds/i.test(msg)) {
    return 'Attachment exceeds the 25 MB limit.';
  }
  if (/blocked|executable|not permitted|mime/i.test(msg)) {
    return 'This file type is blocked for security reasons.';
  }
  return toUserFacingChatError(error);
}

function isStorageDuplicateError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const rec = error as { statusCode?: string | number; status?: number; message?: string };
  return (
    rec.statusCode === 409 ||
    rec.statusCode === '409' ||
    rec.status === 409 ||
    /already exists|duplicate/i.test(rec.message ?? '')
  );
}

export async function uploadAndSendAttachmentMessage({
  client,
  conversationId,
  senderId,
  attachment,
  existingMediaPath = null,
  replyToMessageId = null,
  onProgress,
}: UploadAndSendAttachmentParams): Promise<UploadAndSendAttachmentResult> {
  const safeName = sanitizeFileName(attachment.fileName);
  const validation = validateAttachmentCandidate({
    fileName: safeName,
    mimeType: attachment.mimeType,
    sizeBytes: attachment.sizeBytes,
  });
  if (!validation.valid) {
    throw new AttachmentUploadError(
      validation.error ?? 'Attachment is invalid.',
      existingMediaPath ?? ''
    );
  }

  const mediaPath =
    existingMediaPath && existingMediaPath.trim().length > 0
      ? existingMediaPath
      : buildAttachmentMediaPath(
          conversationId,
          senderId,
          attachment.id,
          attachment.extension
        );

  onProgress?.(12);

  let uploadProgress = 12;
  const ticker =
    typeof setInterval === 'function'
      ? setInterval(() => {
          uploadProgress = Math.min(82, uploadProgress + 8);
          onProgress?.(uploadProgress);
        }, 180)
      : null;

  let uploadRes;
  try {
    uploadRes = await client.storage
      .from(ATTACHMENT_STORAGE_BUCKET)
      .upload(mediaPath, attachment.file, {
        contentType: attachment.mimeType || 'application/octet-stream',
        cacheControl: '3600',
        upsert: false,
      });
  } finally {
    if (ticker !== null) {
      clearInterval(ticker);
    }
  }

  if (uploadRes.error && !isStorageDuplicateError(uploadRes.error)) {
    throw new AttachmentUploadError(toUserFacingAttachmentError(uploadRes.error), mediaPath);
  }

  onProgress?.(88);

  const { data, error } = await client.rpc('send_attachment_message', {
    p_conversation_id: conversationId,
    p_message_type: attachment.messageType,
    p_media_path: mediaPath,
    p_media_mime_type: attachment.mimeType || 'application/octet-stream',
    p_file_name: safeName,
    p_file_size_bytes: Math.round(attachment.sizeBytes),
    p_media_duration_ms:
      typeof attachment.durationMs === 'number' && attachment.durationMs > 0
        ? Math.round(attachment.durationMs)
        : null,
    p_reply_to_message_id: replyToMessageId,
  });

  if (error) {
    throw new AttachmentUploadError(toUserFacingAttachmentError(error), mediaPath);
  }

  const row = Array.isArray(data) ? data[0] : null;
  if (!row) {
    throw new AttachmentUploadError(
      'Attachment could not be confirmed by the server. Retry sending.',
      mediaPath
    );
  }

  // Persist sender's own copy in app-private storage so offline reopen & Save to device work immediately.
  await savePrivateAttachmentCopy({
    messageId: row.id,
    mediaPath: row.media_path ?? mediaPath,
    fileName: row.file_name ?? safeName,
    mimeType: row.media_mime_type ?? attachment.mimeType,
    blob: attachment.file,
  }).catch(() => undefined);

  onProgress?.(100);

  return {
    mediaPath,
    message: {
      id: row.id,
      conversationId: row.conversation_id,
      senderId: row.sender_id,
      body: row.body,
      createdAt: row.created_at,
      replyToMessageId: row.reply_to_message_id ?? null,
      replyBody: row.reply_body ?? null,
      replySenderId: row.reply_sender_id ?? null,
      deliveryState: 'sent',
      messageType: row.message_type === 'image' ? 'image' : 'file',
      mediaPath: row.media_path,
      mediaMimeType: row.media_mime_type,
      mediaDurationMs: row.media_duration_ms,
      mediaSizeBytes: row.media_size_bytes,
      mediaWaveform: null,
      fileName: row.file_name,
      fileSizeBytes: row.file_size_bytes,
      downloadedAt: row.downloaded_at ?? null,
      cloudDeletedAt: row.cloud_deleted_at ?? null,
      cloudExpiresAt: row.cloud_expires_at ?? null,
    },
  };
}

export async function deleteAttachmentMediaObject(
  client: SupabaseClient<Database>,
  mediaPath: string
): Promise<void> {
  if (!mediaPath.trim()) return;
  try {
    await client.storage.from(ATTACHMENT_STORAGE_BUCKET).remove([mediaPath]);
  } catch {
    // Non-fatal cleanup
  }
}

export async function resolveAttachmentSignedUrl(params: {
  client: SupabaseClient<Database>;
  mediaPath: string;
  cache?: AttachmentSignedUrlCache;
  ttlSeconds?: number;
  forceRefresh?: boolean;
}): Promise<string> {
  const { client, mediaPath, cache, ttlSeconds = 120, forceRefresh = false } = params;
  if (!mediaPath.trim()) {
    throw new Error('Attachment path is missing.');
  }

  if (!forceRefresh && cache) {
    const cached = cache.get(mediaPath);
    if (cached) return cached;
  } else if (forceRefresh && cache) {
    cache.invalidate(mediaPath);
  }

  const { data, error } = await client.storage
    .from(ATTACHMENT_STORAGE_BUCKET)
    .createSignedUrl(mediaPath, ttlSeconds);

  if (error || !data?.signedUrl) {
    throw new Error('Attachment download URL could not be created.');
  }

  cache?.set(mediaPath, data.signedUrl, ttlSeconds);
  return data.signedUrl;
}

export interface EnsureLocalAttachmentResult {
  record: LocalAttachmentRecord;
  fromCache: boolean;
  downloadedAt?: string | null;
  cloudExpiresAt?: string | null;
}

export async function confirmAttachmentDownload(
  client: SupabaseClient<Database>,
  messageId: string
): Promise<{
  downloadedAt: string | null;
  cloudExpiresAt: string | null;
  cloudDeletedAt: string | null;
} | null> {
  const { data, error } = await client.rpc('confirm_attachment_download', {
    p_message_id: messageId,
  });
  if (error) return null;
  const row = Array.isArray(data) ? data[0] : null;
  if (!row) return null;
  return {
    downloadedAt: row.downloaded_at ?? null,
    cloudExpiresAt: row.cloud_expires_at ?? null,
    cloudDeletedAt: row.cloud_deleted_at ?? null,
  };
}

export async function ensureAttachmentLocalCopy(params: {
  client: SupabaseClient<Database>;
  message: ChatMessage;
  currentUserId: string | null;
  cache?: AttachmentSignedUrlCache;
  fetcher?: typeof fetch;
}): Promise<EnsureLocalAttachmentResult> {
  const { client, message, currentUserId, cache, fetcher = fetch } = params;
  const existing = await getPrivateAttachmentCopy(message.id, message.fileName);
  if (existing) {
    return {
      record: existing,
      fromCache: true,
      downloadedAt: message.downloadedAt ?? null,
      cloudExpiresAt: message.cloudExpiresAt ?? null,
    };
  }

  if (isAttachmentCloudExpired(message)) {
    throw new Error('This file is no longer available in cloud storage.');
  }

  if (!message.mediaPath) {
    throw new Error('Attachment path is unavailable.');
  }

  const signedUrl = await resolveAttachmentSignedUrl({
    client,
    mediaPath: message.mediaPath,
    cache,
  });

  const response = await fetcher(signedUrl);
  if (!response.ok) {
    if (response.status === 404 || response.status === 400) {
      throw new Error('This file is no longer available in cloud storage.');
    }
    throw new Error('Could not download attachment. Please try again.');
  }

  const blob = await response.blob();
  if (!blob || blob.size === 0) {
    throw new Error('Downloaded attachment was empty.');
  }

  const fileName = message.fileName || message.body || 'attachment.bin';
  const mimeType = message.mediaMimeType || blob.type || 'application/octet-stream';
  const record = await savePrivateAttachmentCopy({
    messageId: message.id,
    mediaPath: message.mediaPath,
    fileName,
    mimeType,
    blob,
  });

  let downloadedAt = message.downloadedAt ?? null;
  let cloudExpiresAt = message.cloudExpiresAt ?? null;
  if (currentUserId && message.senderId !== currentUserId) {
    const confirmed = await confirmAttachmentDownload(client, message.id).catch(() => null);
    if (confirmed) {
      downloadedAt = confirmed.downloadedAt;
      cloudExpiresAt = confirmed.cloudExpiresAt;
    }
  }

  return {
    record,
    fromCache: false,
    downloadedAt,
    cloudExpiresAt,
  };
}

export async function saveAttachmentMessageToDevice(params: {
  client: SupabaseClient<Database>;
  message: ChatMessage;
  currentUserId: string | null;
  cache?: AttachmentSignedUrlCache;
  fetcher?: typeof fetch;
}): Promise<SaveToDeviceResult & { downloadedAt?: string | null; cloudExpiresAt?: string | null }> {
  const ensured = await ensureAttachmentLocalCopy(params);
  const saved = await saveBlobToDeviceStorage({
    messageId: params.message.id,
    fileName: ensured.record.fileName,
    mimeType: ensured.record.mimeType,
    blob: ensured.record.blob,
  });
  return {
    ...saved,
    downloadedAt: ensured.downloadedAt,
    cloudExpiresAt: ensured.cloudExpiresAt,
  };
}
