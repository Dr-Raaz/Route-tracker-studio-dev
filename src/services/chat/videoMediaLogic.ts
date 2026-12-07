export const VIDEO_STORAGE_BUCKET = 'chat-video-messages';
export const VIDEO_MAX_DURATION_MS = 120_000;
export const VIDEO_MIN_DURATION_MS = 400;
export const VIDEO_MAX_SIZE_BYTES = 26_214_400; // 25 MB
export const VIDEO_TAP_MAX_MS = 220;
export const VIDEO_TAP_MAX_MOVE_PX = 12;
export const VIDEO_HOLD_START_DELAY_MS = 180;
export const VIDEO_SWIPE_CANCEL_THRESHOLD_PX = -72;
export const VIDEO_SWIPE_LOCK_THRESHOLD_PX = -64;

export type ComposerMediaMode = 'voice' | 'video';
export type VideoFacingMode = 'user' | 'environment';

export const ALLOWED_VIDEO_MIME_TYPES = [
  'video/mp4',
  'video/webm',
  'video/quicktime',
] as const;

export type AllowedVideoMimeType = (typeof ALLOWED_VIDEO_MIME_TYPES)[number];
export type AllowedVideoExtension = 'mp4' | 'webm' | 'mov';

export interface CapturedVideoRecording {
  recordingId: string;
  blob: Blob;
  mimeType: AllowedVideoMimeType;
  extension: AllowedVideoExtension;
  durationMs: number;
  sizeBytes: number;
  facingMode: VideoFacingMode;
}

export interface VideoValidationResult {
  valid: boolean;
  error?: string;
}

export function normalizeVideoMimeType(rawMime: string): AllowedVideoMimeType | null {
  const base = rawMime.trim().split(';')[0].trim().toLowerCase();
  if ((ALLOWED_VIDEO_MIME_TYPES as readonly string[]).includes(base)) {
    return base as AllowedVideoMimeType;
  }
  return null;
}

export function inferExtensionFromVideoMime(mimeType: AllowedVideoMimeType): AllowedVideoExtension {
  switch (mimeType) {
    case 'video/webm':
      return 'webm';
    case 'video/quicktime':
      return 'mov';
    case 'video/mp4':
    default:
      return 'mp4';
  }
}

export function formatVideoDuration(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return '0:00';
  const totalSeconds = Math.max(0, Math.round(durationMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}

export function buildVideoMediaPath(
  conversationId: string,
  senderId: string,
  recordingId: string,
  extension: AllowedVideoExtension
): string {
  return `${conversationId}/${senderId}/${recordingId}.${extension}`;
}

export function validateVideoHeaderBytes(
  bytes: Uint8Array,
  mimeType: AllowedVideoMimeType
): boolean {
  if (bytes.byteLength < 8) return false;

  if (mimeType === 'video/webm') {
    // EBML header: 1A 45 DF A3
    return (
      bytes[0] === 0x1a &&
      bytes[1] === 0x45 &&
      bytes[2] === 0xdf &&
      bytes[3] === 0xa3
    );
  }

  // ISO BMFF / QuickTime ('ftyp' at byte offset 4)
  if (bytes.byteLength >= 8) {
    const ftyp =
      bytes[4] === 0x66 &&
      bytes[5] === 0x74 &&
      bytes[6] === 0x79 &&
      bytes[7] === 0x70;
    if (ftyp) return true;
  }

  return false;
}

export function validateVideoRecordingPayload(input: {
  mimeType: string;
  durationMs: number;
  sizeBytes: number;
}): VideoValidationResult {
  const normalizedMime = normalizeVideoMimeType(input.mimeType);
  if (!normalizedMime) {
    return { valid: false, error: 'Unsupported video recording format.' };
  }
  if (!Number.isFinite(input.durationMs) || input.durationMs < VIDEO_MIN_DURATION_MS) {
    return { valid: false, error: 'Video message is too short.' };
  }
  if (input.durationMs > VIDEO_MAX_DURATION_MS) {
    return { valid: false, error: 'Video messages cannot exceed 2 minutes.' };
  }
  if (!Number.isFinite(input.sizeBytes) || input.sizeBytes <= 0) {
    return { valid: false, error: 'Recorded video clip is empty.' };
  }
  if (input.sizeBytes > VIDEO_MAX_SIZE_BYTES) {
    return { valid: false, error: 'Video message exceeds the 25 MB limit.' };
  }
  return { valid: true };
}

export function toggleComposerMediaMode(current: ComposerMediaMode): ComposerMediaMode {
  return current === 'voice' ? 'video' : 'voice';
}

export type VideoHoldGestureAction = 'hold' | 'cancel' | 'lock';

export function classifyVideoHoldDragGesture(deltaX: number, deltaY: number): VideoHoldGestureAction {
  if (deltaX <= VIDEO_SWIPE_CANCEL_THRESHOLD_PX && Math.abs(deltaX) >= Math.abs(deltaY)) {
    return 'cancel';
  }
  if (deltaY <= VIDEO_SWIPE_LOCK_THRESHOLD_PX && Math.abs(deltaY) > Math.abs(deltaX)) {
    return 'lock';
  }
  return 'hold';
}

export function isShortModeToggleTap(elapsedMs: number, maxTravelPx: number): boolean {
  return elapsedMs <= VIDEO_TAP_MAX_MS && maxTravelPx <= VIDEO_TAP_MAX_MOVE_PX;
}

export interface VideoSignedUrlEntry {
  url: string;
  expiresAtMs: number;
}

export class VideoSignedUrlCache {
  private readonly entries = new Map<string, VideoSignedUrlEntry>();

  get(mediaPath: string, nowMs = Date.now()): string | null {
    const entry = this.entries.get(mediaPath);
    if (!entry) return null;
    if (entry.expiresAtMs <= nowMs + 5_000) {
      this.entries.delete(mediaPath);
      return null;
    }
    return entry.url;
  }

  set(mediaPath: string, url: string, ttlSeconds = 120, nowMs = Date.now()): void {
    const safeTtlMs = Math.max(15_000, ttlSeconds * 1000);
    this.entries.set(mediaPath, {
      url,
      expiresAtMs: nowMs + safeTtlMs,
    });
  }

  invalidate(mediaPath: string): void {
    this.entries.delete(mediaPath);
  }

  clear(): void {
    this.entries.clear();
  }
}
