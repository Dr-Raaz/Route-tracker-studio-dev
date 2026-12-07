import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../supabase/database.types';
import { toUserFacingChatError, type ChatMessage } from './chatService';
import {
  buildVideoMediaPath,
  normalizeVideoMimeType,
  validateVideoHeaderBytes,
  validateVideoRecordingPayload,
  VIDEO_STORAGE_BUCKET,
  VideoSignedUrlCache,
  type CapturedVideoRecording,
} from './videoMediaLogic';

export interface UploadAndSendVideoParams {
  client: SupabaseClient<Database>;
  conversationId: string;
  senderId: string;
  recording: CapturedVideoRecording;
  existingMediaPath?: string | null;
  replyToMessageId?: string | null;
  onProgress?: (percent: number) => void;
}

export interface UploadAndSendVideoResult {
  message: ChatMessage;
  mediaPath: string;
}

export class VideoUploadError extends Error {
  readonly mediaPath: string;

  constructor(message: string, mediaPath: string) {
    super(message);
    this.name = 'VideoUploadError';
    this.mediaPath = mediaPath;
  }
}

export function toUserFacingVideoError(error: unknown): string {
  if (error instanceof VideoUploadError) return error.message;
  const msg = error instanceof Error ? error.message : '';
  if (/payload too large|entity too large|size limit|exceeds/i.test(msg)) {
    return 'Video message exceeds the 25 MB limit.';
  }
  if (/mime|unsupported.*video|content-type/i.test(msg)) {
    return 'Unsupported video format. Try recording again.';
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

export async function uploadAndSendVideoMessage({
  client,
  conversationId,
  senderId,
  recording,
  existingMediaPath = null,
  replyToMessageId = null,
  onProgress,
}: UploadAndSendVideoParams): Promise<UploadAndSendVideoResult> {
  const mimeType = normalizeVideoMimeType(recording.mimeType);
  const validation = validateVideoRecordingPayload({
    mimeType: recording.mimeType,
    durationMs: recording.durationMs,
    sizeBytes: recording.sizeBytes,
  });
  if (!mimeType || !validation.valid) {
    throw new VideoUploadError(
      validation.error ?? 'Video clip is invalid.',
      existingMediaPath ?? ''
    );
  }

  if (typeof recording.blob.slice === 'function') {
    const headerBuf = await recording.blob.slice(0, 64).arrayBuffer();
    if (!validateVideoHeaderBytes(new Uint8Array(headerBuf), mimeType)) {
      throw new VideoUploadError(
        'Recorded video file failed container verification.',
        existingMediaPath ?? ''
      );
    }
  }

  const mediaPath =
    existingMediaPath && existingMediaPath.trim().length > 0
      ? existingMediaPath
      : buildVideoMediaPath(
          conversationId,
          senderId,
          recording.recordingId,
          recording.extension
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
    uploadRes = await client.storage.from(VIDEO_STORAGE_BUCKET).upload(mediaPath, recording.blob, {
      contentType: mimeType,
      cacheControl: '3600',
      upsert: false,
    });
  } finally {
    if (ticker !== null) {
      clearInterval(ticker);
    }
  }

  if (uploadRes.error && !isStorageDuplicateError(uploadRes.error)) {
    throw new VideoUploadError(toUserFacingVideoError(uploadRes.error), mediaPath);
  }

  onProgress?.(88);

  const { data, error } = await client.rpc('send_video_message', {
    p_conversation_id: conversationId,
    p_media_path: mediaPath,
    p_media_mime_type: mimeType,
    p_media_duration_ms: Math.round(recording.durationMs),
    p_media_size_bytes: Math.round(recording.sizeBytes),
    p_reply_to_message_id: replyToMessageId,
  });

  if (error) {
    throw new VideoUploadError(toUserFacingVideoError(error), mediaPath);
  }

  const row = Array.isArray(data) ? data[0] : null;
  if (!row) {
    throw new VideoUploadError(
      'Video message could not be confirmed by the server. Retry sending.',
      mediaPath
    );
  }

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
      messageType: 'video',
      mediaPath: row.media_path,
      mediaMimeType: row.media_mime_type,
      mediaDurationMs: row.media_duration_ms,
      mediaSizeBytes: row.media_size_bytes,
      mediaWaveform: null,
    },
  };
}

export async function deleteVideoMediaObject(
  client: SupabaseClient<Database>,
  mediaPath: string
): Promise<void> {
  if (!mediaPath.trim()) return;
  try {
    await client.storage.from(VIDEO_STORAGE_BUCKET).remove([mediaPath]);
  } catch {
    // Non-fatal cleanup for orphaned/deleted storage objects
  }
}

export async function resolveVideoPlaybackUrl(params: {
  client: SupabaseClient<Database>;
  mediaPath: string;
  cache?: VideoSignedUrlCache;
  ttlSeconds?: number;
  forceRefresh?: boolean;
}): Promise<string> {
  const { client, mediaPath, cache, ttlSeconds = 120, forceRefresh = false } = params;
  if (!mediaPath.trim()) {
    throw new Error('Video media path is missing.');
  }

  if (!forceRefresh && cache) {
    const cached = cache.get(mediaPath);
    if (cached) return cached;
  } else if (forceRefresh && cache) {
    cache.invalidate(mediaPath);
  }

  const { data, error } = await client.storage
    .from(VIDEO_STORAGE_BUCKET)
    .createSignedUrl(mediaPath, ttlSeconds);

  if (error || !data?.signedUrl) {
    throw new Error('Video playback URL could not be created.');
  }

  cache?.set(mediaPath, data.signedUrl, ttlSeconds);
  return data.signedUrl;
}
