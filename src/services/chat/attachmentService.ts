import { Capacitor, type PluginListenerHandle } from '@capacitor/core';
import type { SupabaseClient } from '@supabase/supabase-js';
import { supabaseConfiguration } from '../supabase/client';
import type { Database } from '../supabase/database.types';
import { toUserFacingChatError, type ChatMessage } from './chatService';
import {
  ATTACHMENT_STORAGE_BUCKET,
  AttachmentSignedUrlCache,
  buildAttachmentMediaPath,
  createAttachmentUuid,
  isAttachmentCloudExpired,
  sanitizeFileName,
  validateAttachmentCandidate,
  type AttachmentCandidate,
} from './attachmentLogic';
import {
  deletePendingAttachmentConfirmation,
  downloadAndSaveNativePrivateAttachment,
  getPendingAttachmentConfirmation,
  getPrivateAttachmentCopy,
  promoteTempAttachmentToPrivate,
  saveBlobToDeviceStorage,
  savePendingAttachmentConfirmation,
  savePrivateAttachmentCopy,
  type AttachmentLocalStoreDeps,
  type LocalAttachmentRecord,
  type SaveToDeviceResult,
} from './attachmentLocalStore';
import { WaylineAttachment, type WaylineAttachmentPlugin } from './waylineAttachmentPlugin';

export interface AttachmentNativeBridgeDeps extends AttachmentLocalStoreDeps {
  nativePlugin?: WaylineAttachmentPlugin;
  isAndroidNative?: boolean;
  supabaseUrl?: string | null;
  supabaseAnonKey?: string | null;
}

export interface UploadAndSendAttachmentParams extends AttachmentNativeBridgeDeps {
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
  localRecord?: LocalAttachmentRecord;
}

export interface DownloadReceiptRecord {
  receiptToken: string;
  messageId: string;
  expiresAt: string;
}

export type ConfirmDownloadOutcome =
  | {
      ok: true;
      downloadedAt: string | null;
      cloudExpiresAt: string | null;
      cloudDeletedAt: string | null;
    }
  | {
      ok: false;
      permanent: boolean;
      message: string;
    };

export class AttachmentUploadError extends Error {
  readonly mediaPath: string;

  constructor(message: string, mediaPath: string) {
    super(message);
    this.name = 'AttachmentUploadError';
    this.mediaPath = mediaPath;
  }
}

function resolveIsAndroidNative(deps?: { isAndroidNative?: boolean }): boolean {
  if (deps?.isAndroidNative !== undefined) return deps.isAndroidNative;
  try {
    return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
  } catch {
    return false;
  }
}

export function toUserFacingAttachmentError(error: unknown): string {
  if (error instanceof AttachmentUploadError) return error.message;
  const msg =
    error instanceof Error
      ? error.message
      : error && typeof error === 'object' && 'message' in error && typeof (error as { message?: unknown }).message === 'string'
        ? (error as { message: string }).message
        : '';
  if (/payload too large|entity too large|size limit|exceeds/i.test(msg)) {
    return 'Attachment exceeds the 25 MB limit.';
  }
  if (/blocked|executable|not permitted|mime/i.test(msg)) {
    return 'This file type is blocked for security reasons.';
  }
  if (/no longer available|expired|deleted/i.test(msg)) {
    return 'This file is no longer available in cloud storage.';
  }
  if (/only the attachment receiver|not allowed/i.test(msg)) {
    return msg;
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

function isPermanentReceiptFailureMessage(message: string): boolean {
  return /expired|already been used|invalid|does not match|does not belong|no longer available|not found|not allowed|missing/i.test(
    message
  );
}

function isExpiredReceiptFailureMessage(message: string): boolean {
  return /expired/i.test(message);
}

function isCloudMissingOrUnavailableMessage(message: string): boolean {
  return /no longer available|not found|unavailable/i.test(message);
}

async function fetchServerAttachmentState(
  client: SupabaseClient<Database>,
  messageId: string
): Promise<
  | {
      status: 'loaded';
      downloadedAt: string | null;
      cloudExpiresAt: string | null;
      cloudDeletedAt: string | null;
    }
  | { status: 'unavailable' }
> {
  if (typeof client.from !== 'function') {
    return { status: 'unavailable' };
  }
  try {
    const { data, error } = await client
      .from('messages')
      .select('downloaded_at, cloud_expires_at, cloud_deleted_at')
      .eq('id', messageId)
      .maybeSingle();
    if (error || !data) {
      return { status: 'unavailable' };
    }
    return {
      status: 'loaded',
      downloadedAt: data.downloaded_at ?? null,
      cloudExpiresAt: data.cloud_expires_at ?? null,
      cloudDeletedAt: data.cloud_deleted_at ?? null,
    };
  } catch {
    return { status: 'unavailable' };
  }
}

async function recoverExpiredPendingConfirmation(params: {
  client: SupabaseClient<Database>;
  message: ChatMessage;
}): Promise<{ downloadedAt: string | null; cloudExpiresAt: string | null }> {
  const { client, message } = params;

  if (message.downloadedAt) {
    await deletePendingAttachmentConfirmation(message.id).catch(() => undefined);
    return {
      downloadedAt: message.downloadedAt,
      cloudExpiresAt: message.cloudExpiresAt ?? null,
    };
  }

  const serverState = await fetchServerAttachmentState(client, message.id);
  if (serverState.status === 'unavailable') {
    // Keep pending confirmation until server downloaded_at can be checked cleanly.
    return {
      downloadedAt: message.downloadedAt ?? null,
      cloudExpiresAt: message.cloudExpiresAt ?? null,
    };
  }

  if (serverState.downloadedAt !== null) {
    await deletePendingAttachmentConfirmation(message.id).catch(() => undefined);
    return {
      downloadedAt: serverState.downloadedAt,
      cloudExpiresAt: serverState.cloudExpiresAt,
    };
  }

  const cloudUnavailable =
    Boolean(serverState.cloudDeletedAt) ||
    (serverState.cloudExpiresAt !== null && Date.parse(serverState.cloudExpiresAt) <= Date.now());
  if (cloudUnavailable) {
    await deletePendingAttachmentConfirmation(message.id).catch(() => undefined);
    return {
      downloadedAt: null,
      cloudExpiresAt: serverState.cloudExpiresAt,
    };
  }

  let freshReceipt: DownloadReceiptRecord;
  try {
    freshReceipt = await createAttachmentDownloadReceipt(client, message.id);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : '';
    if (isCloudMissingOrUnavailableMessage(errMsg)) {
      await deletePendingAttachmentConfirmation(message.id).catch(() => undefined);
    }
    return {
      downloadedAt: null,
      cloudExpiresAt: serverState.cloudExpiresAt,
    };
  }

  await savePendingAttachmentConfirmation({
    messageId: message.id,
    receiptToken: freshReceipt.receiptToken,
    expiresAt: freshReceipt.expiresAt,
    createdAt: new Date().toISOString(),
  });

  const retried = await confirmAttachmentDownload(client, message.id, freshReceipt.receiptToken);
  if (retried.ok) {
    await deletePendingAttachmentConfirmation(message.id).catch(() => undefined);
    return {
      downloadedAt: retried.downloadedAt,
      cloudExpiresAt: retried.cloudExpiresAt,
    };
  }

  if (retried.permanent) {
    await deletePendingAttachmentConfirmation(message.id).catch(() => undefined);
  }

  return {
    downloadedAt: null,
    cloudExpiresAt: serverState.cloudExpiresAt,
  };
}

export async function uploadAndSendAttachmentMessage({
  client,
  conversationId,
  senderId,
  attachment,
  existingMediaPath = null,
  replyToMessageId = null,
  onProgress,
  nativePlugin = WaylineAttachment,
  isAndroidNative,
  supabaseUrl = supabaseConfiguration?.url ?? null,
  supabaseAnonKey = supabaseConfiguration?.publishableKey ?? null,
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

  const useAndroidTempUpload =
    resolveIsAndroidNative({ isAndroidNative }) && Boolean(attachment.nativeTempFileId);

  if (!useAndroidTempUpload && !attachment.file) {
    throw new AttachmentUploadError('Attachment file payload is missing.', mediaPath);
  }

  onProgress?.(12);

  if (useAndroidTempUpload && attachment.nativeTempFileId) {
    const { data: sessionData } = await client.auth.getSession();
    const accessToken = sessionData.session?.access_token ?? '';
    if (!accessToken || !supabaseUrl || !supabaseAnonKey) {
      throw new AttachmentUploadError(
        'Please sign in again to send attachments.',
        mediaPath
      );
    }

    const uploadId = createAttachmentUuid();
    let progressHandle: PluginListenerHandle | null = null;
    try {
      progressHandle = await nativePlugin.addListener('attachmentUploadProgress', (event) => {
        if (event.uploadId !== uploadId) return;
        const pct = Math.min(86, Math.max(12, Math.round(12 + (event.percent * 74) / 100)));
        onProgress?.(pct);
      });

      await nativePlugin.uploadTempAttachment({
        uploadId,
        tempFileId: attachment.nativeTempFileId,
        supabaseUrl,
        anonKey: supabaseAnonKey,
        accessToken,
        bucket: ATTACHMENT_STORAGE_BUCKET,
        mediaPath,
        contentType: attachment.mimeType || 'application/octet-stream',
      });
    } catch (err) {
      throw new AttachmentUploadError(toUserFacingAttachmentError(err), mediaPath);
    } finally {
      if (progressHandle) {
        await progressHandle.remove().catch(() => undefined);
      }
    }
  } else {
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
        .upload(mediaPath, attachment.file!, {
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

  let localRecord: LocalAttachmentRecord | undefined;
  if (useAndroidTempUpload && attachment.nativeTempFileId) {
    localRecord = await promoteTempAttachmentToPrivate(
      {
        tempFileId: attachment.nativeTempFileId,
        messageId: row.id,
        mediaPath: row.media_path ?? mediaPath,
        fileName: row.file_name ?? safeName,
        mimeType: row.media_mime_type ?? attachment.mimeType,
        sizeBytes: row.file_size_bytes ?? attachment.sizeBytes,
      },
      {
        nativePlugin,
        isAndroidNative: true,
      }
    ).catch(() => undefined);
  } else if (attachment.file) {
    localRecord = await savePrivateAttachmentCopy({
      messageId: row.id,
      mediaPath: row.media_path ?? mediaPath,
      fileName: row.file_name ?? safeName,
      mimeType: row.media_mime_type ?? attachment.mimeType,
      blob: attachment.file,
    }).catch(() => undefined);
  }

  onProgress?.(100);

  return {
    mediaPath,
    localRecord,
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

export async function createAttachmentDownloadReceipt(
  client: SupabaseClient<Database>,
  messageId: string
): Promise<DownloadReceiptRecord> {
  const { data, error } = await client.rpc('create_attachment_download_receipt', {
    p_message_id: messageId,
  });
  if (error) {
    throw new Error(toUserFacingAttachmentError(error));
  }
  const row = Array.isArray(data) ? data[0] : null;
  if (!row || !row.receipt_token || !row.expires_at) {
    throw new Error('Could not authorize attachment download.');
  }
  return {
    receiptToken: row.receipt_token,
    messageId: row.message_id,
    expiresAt: row.expires_at,
  };
}

export async function confirmAttachmentDownload(
  client: SupabaseClient<Database>,
  messageId: string,
  receiptToken: string
): Promise<ConfirmDownloadOutcome> {
  if (!messageId || !receiptToken) {
    return {
      ok: false,
      permanent: true,
      message: 'Download receipt token is missing.',
    };
  }
  try {
    const { data, error } = await client.rpc('confirm_attachment_download', {
      p_message_id: messageId,
      p_receipt_token: receiptToken,
    });
    if (error) {
      const msg = error.message ?? 'Download confirmation failed.';
      return {
        ok: false,
        permanent: isPermanentReceiptFailureMessage(msg),
        message: msg,
      };
    }
    const row = Array.isArray(data) ? data[0] : null;
    if (!row) {
      return {
        ok: false,
        permanent: false,
        message: 'Download confirmation returned no data.',
      };
    }
    return {
      ok: true,
      downloadedAt: row.downloaded_at ?? null,
      cloudExpiresAt: row.cloud_expires_at ?? null,
      cloudDeletedAt: row.cloud_deleted_at ?? null,
    };
  } catch (err) {
    return {
      ok: false,
      permanent: false,
      message: err instanceof Error ? err.message : 'Download confirmation failed.',
    };
  }
}

export async function ensureAttachmentLocalCopy(params: {
  client: SupabaseClient<Database>;
  message: ChatMessage;
  currentUserId: string | null;
  cache?: AttachmentSignedUrlCache;
  fetcher?: typeof fetch;
  nativePlugin?: WaylineAttachmentPlugin;
  isAndroidNative?: boolean;
}): Promise<EnsureLocalAttachmentResult> {
  const {
    client,
    message,
    currentUserId,
    cache,
    fetcher = fetch,
    nativePlugin = WaylineAttachment,
    isAndroidNative,
  } = params;

  const useAndroidNative = resolveIsAndroidNative({ isAndroidNative });
  const storeDeps: AttachmentLocalStoreDeps = {
    nativePlugin,
    isAndroidNative: useAndroidNative,
  };
  const isReceiver = Boolean(currentUserId && message.senderId !== currentUserId);

  const existing = await getPrivateAttachmentCopy(message.id, message.fileName, storeDeps);
  if (existing) {
    let downloadedAt = message.downloadedAt ?? null;
    let cloudExpiresAt = message.cloudExpiresAt ?? null;

    if (isReceiver) {
      const pending = await getPendingAttachmentConfirmation(message.id).catch(() => null);
      if (pending) {
        if (downloadedAt) {
          await deletePendingAttachmentConfirmation(message.id).catch(() => undefined);
        } else {
          const confirmed = await confirmAttachmentDownload(client, message.id, pending.receiptToken);
          if (confirmed.ok) {
            await deletePendingAttachmentConfirmation(message.id).catch(() => undefined);
            downloadedAt = confirmed.downloadedAt;
            cloudExpiresAt = confirmed.cloudExpiresAt;
          } else if (confirmed.permanent) {
            if (isExpiredReceiptFailureMessage(confirmed.message)) {
              const recovered = await recoverExpiredPendingConfirmation({ client, message });
              downloadedAt = recovered.downloadedAt;
              cloudExpiresAt = recovered.cloudExpiresAt;
            } else {
              await deletePendingAttachmentConfirmation(message.id).catch(() => undefined);
            }
          }
        }
      }
    }

    return {
      record: existing,
      fromCache: true,
      downloadedAt,
      cloudExpiresAt,
    };
  }

  if (isAttachmentCloudExpired(message)) {
    throw new Error('This file is no longer available in cloud storage.');
  }

  if (!message.mediaPath) {
    throw new Error('Attachment path is unavailable.');
  }

  // Request and durably persist a short-lived receipt BEFORE beginning the download.
  const receipt = isReceiver
    ? await createAttachmentDownloadReceipt(client, message.id)
    : null;

  if (isReceiver && receipt) {
    await savePendingAttachmentConfirmation({
      messageId: message.id,
      receiptToken: receipt.receiptToken,
      expiresAt: receipt.expiresAt,
      createdAt: new Date().toISOString(),
    });
  }

  const fileName = message.fileName || message.body || 'attachment.bin';
  const expectedSizeBytes = message.fileSizeBytes ?? message.mediaSizeBytes ?? null;

  let record: LocalAttachmentRecord;
  try {
    const signedUrl = await resolveAttachmentSignedUrl({
      client,
      mediaPath: message.mediaPath,
      cache,
    });

    if (useAndroidNative) {
      try {
        record = await downloadAndSaveNativePrivateAttachment(
          {
            messageId: message.id,
            mediaPath: message.mediaPath,
            signedUrl,
            fileName,
            mimeType: message.mediaMimeType || 'application/octet-stream',
            expectedSizeBytes,
          },
          storeDeps
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : '';
        if (/HTTP 404|HTTP 400|no longer available/i.test(msg)) {
          throw new Error('This file is no longer available in cloud storage.');
        }
        throw new Error(msg || 'Could not download attachment. Please try again.');
      }
    } else {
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
      if (expectedSizeBytes && expectedSizeBytes > 0 && blob.size !== expectedSizeBytes) {
        throw new Error('Downloaded attachment was incomplete. Please try again.');
      }

      const mimeType = message.mediaMimeType || blob.type || 'application/octet-stream';
      record = await savePrivateAttachmentCopy({
        messageId: message.id,
        mediaPath: message.mediaPath,
        fileName,
        mimeType,
        blob,
      });
    }
  } catch (err) {
    if (isReceiver && receipt) {
      await deletePendingAttachmentConfirmation(message.id).catch(() => undefined);
    }
    throw err;
  }

  let downloadedAt = message.downloadedAt ?? null;
  let cloudExpiresAt = message.cloudExpiresAt ?? null;

  if (isReceiver && receipt) {
    const confirmed = await confirmAttachmentDownload(client, message.id, receipt.receiptToken);
    if (confirmed.ok) {
      await deletePendingAttachmentConfirmation(message.id).catch(() => undefined);
      downloadedAt = confirmed.downloadedAt;
      cloudExpiresAt = confirmed.cloudExpiresAt;
    } else if (confirmed.permanent) {
      if (isExpiredReceiptFailureMessage(confirmed.message)) {
        const recovered = await recoverExpiredPendingConfirmation({ client, message });
        downloadedAt = recovered.downloadedAt;
        cloudExpiresAt = recovered.cloudExpiresAt;
      } else {
        await deletePendingAttachmentConfirmation(message.id).catch(() => undefined);
      }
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
  nativePlugin?: WaylineAttachmentPlugin;
  isAndroidNative?: boolean;
}): Promise<SaveToDeviceResult & { downloadedAt?: string | null; cloudExpiresAt?: string | null }> {
  const ensured = await ensureAttachmentLocalCopy(params);
  const saved = await saveBlobToDeviceStorage(
    {
      messageId: params.message.id,
      fileName: ensured.record.fileName,
      mimeType: ensured.record.mimeType,
      blob: ensured.record.blob,
    },
    {
      nativePlugin: params.nativePlugin,
      isAndroidNative: params.isAndroidNative,
    }
  );
  return {
    ...saved,
    downloadedAt: ensured.downloadedAt,
    cloudExpiresAt: ensured.cloudExpiresAt,
  };
}
