import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../supabase/database.types';
import { toUserFacingChatError, UserFacingChatError, type ChatMessage } from './chatService';
import {
  buildVoiceMediaPath,
  parseWaveformArray,
  validateCapturedVoiceRecording,
  VOICE_BUCKET_NAME,
  VOICE_SIGNED_URL_TTL_SECONDS,
  VoiceSignedUrlCache,
  type CapturedVoiceRecording,
} from './voiceAudioLogic';

export interface UploadVoiceMessageParams {
  client: SupabaseClient<Database>;
  conversationId: string;
  senderId: string;
  recording: CapturedVoiceRecording;
  existingMediaPath?: string | null;
  replyToMessageId?: string | null;
  onProgress?: (percent: number) => void;
}

export interface UploadVoiceMessageResult {
  message: ChatMessage;
  mediaPath: string;
}

function isDuplicateStorageError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as Record<string, unknown>;
  const statusCode = String(record.statusCode ?? record.status ?? '');
  const message = String(record.message ?? '');
  return statusCode === '409' || /already exists|duplicate/i.test(message);
}

export function toUserFacingVoiceError(error: unknown): string {
  if (error instanceof UserFacingChatError) {
    return error.message;
  }
  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>;
    const msg = typeof record.message === 'string' ? record.message : '';
    const status = Number(record.statusCode ?? record.status ?? 0);
    if (status === 413 || /payload too large|file size|exceeds/i.test(msg)) {
      return 'Voice message exceeds the 10 MB upload limit.';
    }
    if (status === 403 || /row-level security|not allowed|permission/i.test(msg)) {
      return 'You can only send voice messages in active friend or Family conversations.';
    }
    if (/mime|audio/i.test(msg) && status >= 400 && status < 500) {
      return 'Unsupported audio format for voice messages.';
    }
  }
  return toUserFacingChatError(error);
}

export async function uploadAndSendVoiceMessage(
  params: UploadVoiceMessageParams
): Promise<UploadVoiceMessageResult> {
  const {
    client,
    conversationId,
    senderId,
    recording,
    existingMediaPath,
    replyToMessageId = null,
    onProgress,
  } = params;

  if (!conversationId.trim() || conversationId.startsWith('pending:')) {
    throw new UserFacingChatError('Wait for the conversation to finish opening, then try again.');
  }
  if (!senderId.trim()) {
    throw new UserFacingChatError('Sign in to send a voice message.');
  }

  onProgress?.(8);

  const headerBuffer = await recording.blob.slice(0, 16).arrayBuffer();
  const validation = validateCapturedVoiceRecording({
    mimeType: recording.mimeType,
    durationMs: recording.durationMs,
    sizeBytes: recording.sizeBytes,
    headerBytes: new Uint8Array(headerBuffer),
  });
  if (!validation.valid) {
    throw new UserFacingChatError(validation.error ?? 'Voice recording is invalid.');
  }

  const mediaPath =
    existingMediaPath?.trim() ||
    buildVoiceMediaPath(conversationId, senderId, recording.recordingId, recording.extension);

  onProgress?.(22);

  let uploadProgress = 22;
  const ticker =
    typeof setInterval === 'function'
      ? setInterval(() => {
          uploadProgress = Math.min(82, uploadProgress + 10);
          onProgress?.(uploadProgress);
        }, 160)
      : null;

  try {
    const { error: uploadError } = await client.storage
      .from(VOICE_BUCKET_NAME)
      .upload(mediaPath, recording.blob, {
        contentType: recording.mimeType,
        upsert: false,
        cacheControl: '3600',
      });

    if (uploadError && !isDuplicateStorageError(uploadError)) {
      throw uploadError;
    }
  } finally {
    if (ticker !== null) {
      clearInterval(ticker);
    }
  }

  onProgress?.(88);

  const { data, error, status } = await client.rpc('send_voice_message', {
    p_conversation_id: conversationId,
    p_media_path: mediaPath,
    p_media_mime_type: recording.mimeType,
    p_media_duration_ms: Math.max(1, Math.round(recording.durationMs)),
    p_media_size_bytes: Math.max(1, Math.round(recording.sizeBytes)),
    p_media_waveform: recording.waveform.length > 0 ? recording.waveform : null,
    p_reply_to_message_id: replyToMessageId,
  });

  if (error) {
    if (error.code?.toUpperCase() === '42501') {
      throw Object.assign(new UserFacingChatError('Voice messages can only be sent to active friends or Family members.'), {
        mediaPath,
      });
    }
    throw Object.assign(new Error(error.message ?? 'Voice commit failed'), {
      code: error.code,
      details: error.details,
      status,
      mediaPath,
    });
  }

  const row = Array.isArray(data) ? data[0] : null;
  if (!row) {
    throw Object.assign(new UserFacingChatError('Voice message confirmation was incomplete. Retry sending.'), {
      mediaPath,
    });
  }

  onProgress?.(100);

  const message: ChatMessage = {
    id: row.id,
    conversationId: row.conversation_id,
    senderId: row.sender_id,
    body: row.body,
    createdAt: row.created_at,
    replyToMessageId: row.reply_to_message_id ?? null,
    replyBody: row.reply_body ?? null,
    replySenderId: row.reply_sender_id ?? null,
    deliveryState: 'sent',
    messageType: 'voice',
    mediaPath: row.media_path,
    mediaMimeType: row.media_mime_type,
    mediaDurationMs: row.media_duration_ms,
    mediaSizeBytes: row.media_size_bytes,
    mediaWaveform: parseWaveformArray(row.media_waveform),
  };

  return { message, mediaPath };
}

export async function resolveVoicePlaybackUrl(params: {
  client: SupabaseClient<Database>;
  mediaPath: string;
  cache?: VoiceSignedUrlCache;
  forceRefresh?: boolean;
}): Promise<string> {
  const { client, mediaPath, cache, forceRefresh = false } = params;
  if (!mediaPath.trim()) {
    throw new UserFacingChatError('Audio file path is missing.');
  }

  if (forceRefresh) {
    cache?.invalidate(mediaPath);
  } else if (cache) {
    const cached = cache.getValid(mediaPath);
    if (cached) return cached;
  }

  const { data, error } = await client.storage
    .from(VOICE_BUCKET_NAME)
    .createSignedUrl(mediaPath, VOICE_SIGNED_URL_TTL_SECONDS);

  if (error || !data?.signedUrl) {
    throw new UserFacingChatError('Could not load this voice message. Tap retry to try again.');
  }

  cache?.set(mediaPath, data.signedUrl, VOICE_SIGNED_URL_TTL_SECONDS);
  return data.signedUrl;
}

export async function deleteVoiceMediaObject(
  client: SupabaseClient<Database>,
  mediaPath: string
): Promise<void> {
  if (!mediaPath.trim()) return;
  await client.storage.from(VOICE_BUCKET_NAME).remove([mediaPath]).catch(() => undefined);
}
