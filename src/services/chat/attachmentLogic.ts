export const ATTACHMENT_STORAGE_BUCKET = 'chat-attachments';
export const ATTACHMENT_MAX_SIZE_BYTES = 26_214_400; // 25 MB
export const ATTACHMENT_MAX_FILES_PER_BATCH = 10;

export type AttachmentCategory = 'image' | 'video' | 'audio' | 'document';
export type AttachmentMessageType = 'image' | 'file';

export const ALLOWED_IMAGE_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/heic',
  'image/heif',
  'image/bmp',
  'image/avif',
] as const;

export const ALLOWED_IMAGE_EXTENSIONS = [
  'jpg',
  'jpeg',
  'png',
  'webp',
  'gif',
  'heic',
  'heif',
  'bmp',
  'avif',
] as const;

export const BLOCKED_ATTACHMENT_EXTENSIONS = new Set<string>([
  'apk', 'aab', 'apks', 'xapk',
  'exe', 'dll', 'sys', 'drv', 'ocx', 'cpl', 'scr', 'com', 'pif', 'msi', 'msp', 'mst',
  'bat', 'cmd', 'ps1', 'psm1', 'psd1', 'vbs', 'vbe', 'vba', 'wsf', 'wsh', 'hta',
  'sh', 'bash', 'zsh', 'csh', 'ksh', 'fish', 'run', 'bin', 'elf', 'appimage',
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'jse',
  'jar', 'jad', 'class', 'war', 'ear',
  'deb', 'rpm', 'dmg', 'pkg', 'ipa', 'iso', 'img',
  'reg', 'inf', 'lnk', 'url', 'scf',
  'py', 'pyc', 'pyo', 'rb', 'pl', 'php', 'phtml', 'asp', 'aspx', 'jsp', 'wasm',
]);

export const BLOCKED_ATTACHMENT_MIME_TYPES = new Set<string>([
  'application/vnd.android.package-archive',
  'application/x-msdownload',
  'application/x-msdos-program',
  'application/x-executable',
  'application/x-dosexec',
  'application/x-msi',
  'application/x-bat',
  'application/x-csh',
  'application/x-sh',
  'application/x-shellscript',
  'text/x-shellscript',
  'text/x-sh',
  'application/javascript',
  'application/x-javascript',
  'text/javascript',
  'text/ecmascript',
  'application/ecmascript',
  'application/java-archive',
  'application/x-java-archive',
  'application/x-apple-diskimage',
  'application/x-debian-package',
  'application/x-redhat-package-manager',
  'text/x-python',
  'application/x-httpd-php',
  'application/wasm',
]);

const EXTENSION_TO_MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  heic: 'image/heic',
  heif: 'image/heif',
  bmp: 'image/bmp',
  avif: 'image/avif',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  avi: 'video/x-msvideo',
  '3gp': 'video/3gpp',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  flac: 'audio/flac',
  pdf: 'application/pdf',
  txt: 'text/plain',
  csv: 'text/csv',
  json: 'application/json',
  xml: 'application/xml',
  md: 'text/markdown',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  rtf: 'application/rtf',
  zip: 'application/zip',
  rar: 'application/vnd.rar',
  '7z': 'application/x-7z-compressed',
  tar: 'application/x-tar',
  gz: 'application/gzip',
  gpx: 'application/gpx+xml',
  kml: 'application/vnd.google-earth.kml+xml',
};

export interface AttachmentCandidate {
  id: string;
  file?: Blob | null;
  nativeTempFileId?: string | null;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  category: AttachmentCategory;
  messageType: AttachmentMessageType;
  extension: string;
  previewUrl?: string | null;
  durationMs?: number | null;
}

export interface AttachmentValidationResult {
  valid: boolean;
  error?: string;
}

export function sanitizeFileName(rawName: string): string {
  const cleaned = rawName
    .replace(/[\x00-\x1f\x7f/\\]+/g, '_')
    .trim()
    .slice(0, 255);
  return cleaned || 'attachment.bin';
}

export function getFileExtension(fileName: string): string {
  const base = sanitizeFileName(fileName);
  const dotIdx = base.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === base.length - 1) return '';
  const ext = base.slice(dotIdx + 1).toLowerCase().replace(/[^a-z0-9]/g, '');
  return ext.slice(0, 16);
}

export function normalizeAttachmentMimeType(rawMime?: string | null): string {
  if (!rawMime) return '';
  return rawMime.trim().split(';')[0].trim().toLowerCase();
}

export function inferMimeTypeFromFileName(fileName: string, rawMime?: string | null): string {
  const normalized = normalizeAttachmentMimeType(rawMime);
  const ext = getFileExtension(fileName);
  if (normalized && normalized !== 'application/octet-stream') {
    return normalized;
  }
  if (ext && EXTENSION_TO_MIME[ext]) {
    return EXTENSION_TO_MIME[ext];
  }
  return normalized || 'application/octet-stream';
}

export function inferExtensionForAttachment(fileName: string, mimeType: string): string {
  const ext = getFileExtension(fileName);
  if (ext) return ext;
  const normalized = normalizeAttachmentMimeType(mimeType);
  for (const [candidateExt, candidateMime] of Object.entries(EXTENSION_TO_MIME)) {
    if (candidateMime === normalized) return candidateExt;
  }
  return 'bin';
}

export function classifyAttachmentKind(mimeType: string, fileName: string): AttachmentCategory {
  const mime = inferMimeTypeFromFileName(fileName, mimeType);
  const ext = getFileExtension(fileName);
  if (
    (ALLOWED_IMAGE_MIME_TYPES as readonly string[]).includes(mime) ||
    (ALLOWED_IMAGE_EXTENSIONS as readonly string[]).includes(ext)
  ) {
    return 'image';
  }
  if (mime.startsWith('video/') || ['mp4', 'mov', 'webm', 'mkv', 'avi', '3gp', 'm4v'].includes(ext)) {
    return 'video';
  }
  if (mime.startsWith('audio/') || ['mp3', 'm4a', 'aac', 'wav', 'ogg', 'flac'].includes(ext)) {
    return 'audio';
  }
  return 'document';
}

export function toMessageTypeForAttachment(category: AttachmentCategory): AttachmentMessageType {
  return category === 'image' ? 'image' : 'file';
}

export function validateAttachmentCandidate(input: {
  fileName: string;
  mimeType: string;
  sizeBytes: number;
}): AttachmentValidationResult {
  const fileName = sanitizeFileName(input.fileName);
  const ext = getFileExtension(fileName);
  const mime = inferMimeTypeFromFileName(fileName, input.mimeType);

  if (!ext) {
    return {
      valid: false,
      error: `"${fileName}" must include a valid file extension.`,
    };
  }

  if (BLOCKED_ATTACHMENT_EXTENSIONS.has(ext) || BLOCKED_ATTACHMENT_MIME_TYPES.has(mime)) {
    return {
      valid: false,
      error: `".${ext}" files are blocked for security reasons.`,
    };
  }

  if (!Number.isFinite(input.sizeBytes) || input.sizeBytes <= 0) {
    return {
      valid: false,
      error: `"${fileName}" is empty and cannot be sent.`,
    };
  }

  if (input.sizeBytes > ATTACHMENT_MAX_SIZE_BYTES) {
    return {
      valid: false,
      error: `"${fileName}" exceeds the 25 MB size limit (${formatFileSize(input.sizeBytes)}).`,
    };
  }

  return { valid: true };
}

export function buildAttachmentMediaPath(
  conversationId: string,
  senderId: string,
  attachmentId: string,
  extension: string
): string {
  const cleanExt = extension.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 16) || 'bin';
  return `${conversationId}/${senderId}/${attachmentId}.${cleanExt}`;
}

export function createAttachmentUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().toLowerCase();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace(/\.0$/, '')} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, '')} MB`;
}

export function formatAttachmentBadgeLabel(fileName: string | null | undefined, mimeType?: string | null): string {
  const ext = fileName ? getFileExtension(fileName) : '';
  if (ext) return ext.toUpperCase();
  const mime = normalizeAttachmentMimeType(mimeType);
  if (mime.includes('/')) return mime.split('/')[1].toUpperCase().slice(0, 8);
  return 'FILE';
}

export function isAttachmentCloudExpired(
  message: { cloudDeletedAt?: string | null; cloudExpiresAt?: string | null },
  nowMs = Date.now()
): boolean {
  if (message.cloudDeletedAt) return true;
  if (!message.cloudExpiresAt) return false;
  const expiresMs = Date.parse(message.cloudExpiresAt);
  if (!Number.isFinite(expiresMs)) return false;
  return expiresMs <= nowMs;
}

export function resolveMediaStoreSubdir(
  category: AttachmentCategory
): 'Pictures/Wayline' | 'Movies/Wayline' | 'Download/Wayline' {
  if (category === 'image') return 'Pictures/Wayline';
  if (category === 'video') return 'Movies/Wayline';
  return 'Download/Wayline';
}

export function deduplicateFileName(fileName: string, existingNames: ReadonlySet<string>): string {
  const safe = sanitizeFileName(fileName);
  if (!existingNames.has(safe.toLowerCase())) return safe;
  const dotIdx = safe.lastIndexOf('.');
  const stem = dotIdx > 0 ? safe.slice(0, dotIdx) : safe;
  const ext = dotIdx > 0 ? safe.slice(dotIdx) : '';
  let counter = 1;
  while (counter < 1000) {
    const candidate = `${stem} (${counter})${ext}`;
    if (!existingNames.has(candidate.toLowerCase())) return candidate;
    counter += 1;
  }
  return `${stem} (${Date.now()})${ext}`;
}

export function getAttachmentPreviewLabel(
  messageType: 'image' | 'file',
  fileName?: string | null,
  mimeType?: string | null
): string {
  if (messageType === 'image') return 'Photo';
  const mime = normalizeAttachmentMimeType(mimeType);
  if (mime.startsWith('video/')) return 'Video';
  if (mime.startsWith('audio/')) return fileName ? `Audio · ${fileName}` : 'Audio file';
  return fileName?.trim() || 'File attachment';
}

export interface AttachmentSignedUrlEntry {
  url: string;
  expiresAtMs: number;
}

export class AttachmentSignedUrlCache {
  private readonly entries = new Map<string, AttachmentSignedUrlEntry>();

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
