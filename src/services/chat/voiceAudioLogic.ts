export const VOICE_BUCKET_NAME = 'chat-voice-messages';
export const VOICE_MIN_DURATION_MS = 400;
export const VOICE_MAX_DURATION_MS = 300_000;
export const VOICE_MAX_SIZE_BYTES = 10 * 1024 * 1024;
export const VOICE_SIGNED_URL_TTL_SECONDS = 120;
export const VOICE_WAVEFORM_BARS = 28;

export const VOICE_CANCEL_DRAG_PX = 68;
export const VOICE_LOCK_DRAG_PX = 56;
export const VOICE_TAP_MAX_MS = 260;
export const VOICE_TAP_MAX_MOVE_PX = 14;

export const VOICE_ALLOWED_MIME_TYPES = [
  'audio/mp4',
  'audio/m4a',
  'audio/x-m4a',
  'audio/aac',
  'audio/webm',
  'audio/ogg',
] as const;

export type VoiceAllowedMimeType = (typeof VOICE_ALLOWED_MIME_TYPES)[number];
export type VoiceFileExtension = 'm4a' | 'mp4' | 'aac' | 'webm' | 'ogg';
export type ComposerActionMode = 'mic' | 'send';
export type VoicePlaybackRate = 1 | 1.5 | 2;

export interface CapturedVoiceRecording {
  recordingId: string;
  blob: Blob;
  mimeType: VoiceAllowedMimeType;
  extension: VoiceFileExtension;
  durationMs: number;
  sizeBytes: number;
  waveform: number[];
}

export type VoiceComposerPhase =
  | 'idle'
  | 'requesting_permission'
  | 'permission_denied'
  | 'recording_hold'
  | 'recording_locked'
  | 'preview'
  | 'uploading'
  | 'upload_failed';

export function getComposerActionMode(draft: string): ComposerActionMode {
  const trimmed = draft.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '');
  return trimmed.length > 0 ? 'send' : 'mic';
}

export function normalizeMimeType(rawMime: string | null | undefined): string {
  if (typeof rawMime !== 'string') return '';
  return rawMime.split(';')[0].trim().toLowerCase();
}

export function isAllowedAudioMimeType(rawMime: string | null | undefined): rawMime is VoiceAllowedMimeType {
  const normalized = normalizeMimeType(rawMime);
  return (VOICE_ALLOWED_MIME_TYPES as readonly string[]).includes(normalized);
}

export function normalizeAllowedAudioMimeType(rawMime: string | null | undefined): VoiceAllowedMimeType | null {
  const normalized = normalizeMimeType(rawMime);
  if ((VOICE_ALLOWED_MIME_TYPES as readonly string[]).includes(normalized)) {
    return normalized as VoiceAllowedMimeType;
  }
  return null;
}

export function extensionFromAudioMimeType(rawMime: string | null | undefined): VoiceFileExtension | null {
  const normalized = normalizeMimeType(rawMime);
  switch (normalized) {
    case 'audio/mp4':
    case 'audio/m4a':
    case 'audio/x-m4a':
      return 'm4a';
    case 'audio/aac':
      return 'aac';
    case 'audio/webm':
      return 'webm';
    case 'audio/ogg':
      return 'ogg';
    default:
      return null;
  }
}

export function validateAudioBinaryHeader(bytes: Uint8Array, rawMime: string): boolean {
  if (!(bytes instanceof Uint8Array) || bytes.length < 4) return false;
  const normalized = normalizeMimeType(rawMime);

  if (normalized === 'audio/mp4' || normalized === 'audio/m4a' || normalized === 'audio/x-m4a') {
    if (bytes.length < 12) return false;
    // ISO Base Media File Format: bytes[4..7] == "ftyp"
    return (
      bytes[4] === 0x66 &&
      bytes[5] === 0x74 &&
      bytes[6] === 0x79 &&
      bytes[7] === 0x70
    );
  }

  if (normalized === 'audio/webm') {
    // EBML header magic: 1A 45 DF A3
    return (
      bytes[0] === 0x1a &&
      bytes[1] === 0x45 &&
      bytes[2] === 0xdf &&
      bytes[3] === 0xa3
    );
  }

  if (normalized === 'audio/ogg') {
    // "OggS"
    return (
      bytes[0] === 0x4f &&
      bytes[1] === 0x67 &&
      bytes[2] === 0x67 &&
      bytes[3] === 0x53
    );
  }

  if (normalized === 'audio/aac') {
    // ADTS frame sync (0xFFF0 mask 0xFFF6) or ID3 tag header ("ID3")
    const isAdts = bytes[0] === 0xff && (bytes[1] & 0xf6) === 0xf0;
    const isId3 = bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33;
    return isAdts || isId3;
  }

  return false;
}

export function validateCapturedVoiceRecording(params: {
  mimeType: string;
  durationMs: number;
  sizeBytes: number;
  headerBytes?: Uint8Array;
}): { valid: boolean; error?: string } {
  if (!isAllowedAudioMimeType(params.mimeType)) {
    return { valid: false, error: 'Unsupported voice recording audio format.' };
  }
  if (!Number.isFinite(params.durationMs) || params.durationMs < VOICE_MIN_DURATION_MS) {
    return { valid: false, error: 'Recording is too short. Hold or record a little longer.' };
  }
  if (params.durationMs > VOICE_MAX_DURATION_MS) {
    return { valid: false, error: 'Voice message cannot exceed 5 minutes.' };
  }
  if (!Number.isFinite(params.sizeBytes) || params.sizeBytes <= 0) {
    return { valid: false, error: 'Recorded audio was empty. Please try again.' };
  }
  if (params.sizeBytes > VOICE_MAX_SIZE_BYTES) {
    return { valid: false, error: 'Voice message exceeds the 10 MB size limit.' };
  }
  if (params.headerBytes && !validateAudioBinaryHeader(params.headerBytes, params.mimeType)) {
    return { valid: false, error: 'Recorded audio data did not match a valid audio container.' };
  }
  return { valid: true };
}

export function buildVoiceMediaPath(
  conversationId: string,
  senderId: string,
  clientMessageId: string,
  extension: VoiceFileExtension
): string {
  return `${conversationId}/${senderId}/${clientMessageId}.${extension}`;
}

export function formatVoiceDuration(durationMs: number | null | undefined): string {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs <= 0) {
    return '0:00';
  }
  const totalSeconds = Math.max(0, Math.round(durationMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}

export function downsampleWaveform(
  samples: readonly number[],
  targetBars = VOICE_WAVEFORM_BARS
): number[] {
  const safeCount = Math.max(4, Math.min(64, Math.floor(targetBars)));
  if (samples.length === 0) {
    return Array.from({ length: safeCount }, (_, index) =>
      Math.round((0.2 + ((index % 5) * 0.08)) * 100) / 100
    );
  }
  const result: number[] = [];
  for (let i = 0; i < safeCount; i += 1) {
    const start = Math.floor((i * samples.length) / safeCount);
    const end = Math.max(start + 1, Math.floor(((i + 1) * samples.length) / safeCount));
    let peak = 0;
    for (let j = start; j < Math.min(samples.length, end); j += 1) {
      const value = Number.isFinite(samples[j]) ? samples[j] : 0;
      if (value > peak) peak = value;
    }
    const clamped = Math.max(0.12, Math.min(1, peak));
    result.push(Math.round(clamped * 100) / 100);
  }
  return result;
}

export function parseWaveformArray(raw: unknown): number[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const cleaned: number[] = [];
  for (const entry of raw.slice(0, 64)) {
    if (typeof entry !== 'number' || !Number.isFinite(entry)) continue;
    cleaned.push(Math.round(Math.max(0.12, Math.min(1, entry)) * 100) / 100);
  }
  return cleaned.length > 0 ? cleaned : null;
}

export function classifyHoldDragGesture(
  dx: number,
  dy: number
): 'none' | 'cancel' | 'lock' {
  if (dx <= -VOICE_CANCEL_DRAG_PX) {
    return 'cancel';
  }
  if (dy <= -VOICE_LOCK_DRAG_PX) {
    return 'lock';
  }
  return 'none';
}

export function shouldConvertHoldReleaseToLockedTap(
  elapsedMs: number,
  maxTravelPx: number
): boolean {
  return elapsedMs <= VOICE_TAP_MAX_MS && maxTravelPx <= VOICE_TAP_MAX_MOVE_PX;
}

export function getNextPlaybackRate(current: VoicePlaybackRate): VoicePlaybackRate {
  if (current === 1) return 1.5;
  if (current === 1.5) return 2;
  return 1;
}

export interface SignedUrlCacheEntry {
  url: string;
  expiresAtMs: number;
}

export class VoiceSignedUrlCache {
  private readonly entries = new Map<string, SignedUrlCacheEntry>();

  getValid(mediaPath: string, nowMs = Date.now()): string | null {
    const entry = this.entries.get(mediaPath);
    if (!entry) return null;
    if (nowMs >= entry.expiresAtMs - 15_000) {
      this.entries.delete(mediaPath);
      return null;
    }
    return entry.url;
  }

  set(mediaPath: string, url: string, ttlSeconds = VOICE_SIGNED_URL_TTL_SECONDS, nowMs = Date.now()): void {
    this.entries.set(mediaPath, {
      url,
      expiresAtMs: nowMs + ttlSeconds * 1000,
    });
  }

  invalidate(mediaPath: string): void {
    this.entries.delete(mediaPath);
  }

  clear(): void {
    this.entries.clear();
  }
}

export class VoicePlaybackCoordinator {
  private activeId: string | null = null;
  private stopActiveCallback: (() => void) | null = null;

  getActiveId(): string | null {
    return this.activeId;
  }

  activate(id: string, stopCallback: () => void): void {
    if (this.activeId && this.activeId !== id) {
      const previousStop = this.stopActiveCallback;
      this.activeId = null;
      this.stopActiveCallback = null;
      previousStop?.();
    }
    this.activeId = id;
    this.stopActiveCallback = stopCallback;
  }

  deactivate(id: string): void {
    if (this.activeId === id) {
      this.activeId = null;
      this.stopActiveCallback = null;
    }
  }

  stopAll(): void {
    const previousStop = this.stopActiveCallback;
    this.activeId = null;
    this.stopActiveCallback = null;
    previousStop?.();
  }
}

export function generateVoiceClientId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const hex = () => Math.floor(Math.random() * 0x10000).toString(16).padStart(4, '0');
  const y = (8 + Math.floor(Math.random() * 4)).toString(16);
  return `${hex()}${hex()}-${hex()}-4${hex().slice(1)}-${y}${hex().slice(1)}-${hex()}${hex()}${hex()}`;
}
