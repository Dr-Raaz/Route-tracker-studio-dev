import { Capacitor } from '@capacitor/core';
import {
  ATTACHMENT_MAX_FILES_PER_BATCH,
  classifyAttachmentKind,
  createAttachmentUuid,
  inferExtensionForAttachment,
  inferMimeTypeFromFileName,
  sanitizeFileName,
  toMessageTypeForAttachment,
  validateAttachmentCandidate,
  type AttachmentCandidate,
} from './attachmentLogic';
import { WaylineAttachment, type PickedNativeItem } from './waylineAttachmentPlugin';

export type { PickedNativeItem };

export interface AttachmentPickBatchResult {
  candidates: AttachmentCandidate[];
  rejectedReasons: string[];
  canceled: boolean;
}

export function isAndroidNativePlatform(): boolean {
  try {
    return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
  } catch {
    return false;
  }
}

function base64ToBlob(base64: string, mimeType: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}

export function buildCandidatesFromBlobs(
  items: ReadonlyArray<{ file: Blob; fileName: string; mimeType?: string; sizeBytes?: number }>
): { candidates: AttachmentCandidate[]; rejectedReasons: string[] } {
  const candidates: AttachmentCandidate[] = [];
  const rejectedReasons: string[] = [];

  for (const item of items.slice(0, ATTACHMENT_MAX_FILES_PER_BATCH)) {
    const fileName = sanitizeFileName(item.fileName);
    const mimeType = inferMimeTypeFromFileName(fileName, item.mimeType || item.file.type);
    const sizeBytes = typeof item.sizeBytes === 'number' ? item.sizeBytes : item.file.size;

    const validation = validateAttachmentCandidate({ fileName, mimeType, sizeBytes });
    if (!validation.valid) {
      rejectedReasons.push(validation.error ?? `"${fileName}" cannot be attached.`);
      continue;
    }

    const category = classifyAttachmentKind(mimeType, fileName);
    const extension = inferExtensionForAttachment(fileName, mimeType);
    const previewUrl =
      (category === 'image' || category === 'video') &&
      typeof URL !== 'undefined' &&
      typeof URL.createObjectURL === 'function'
        ? URL.createObjectURL(item.file)
        : null;

    candidates.push({
      id: createAttachmentUuid(),
      file: item.file,
      fileName,
      mimeType,
      sizeBytes,
      category,
      messageType: toMessageTypeForAttachment(category),
      extension,
      previewUrl,
      durationMs: null,
    });
  }

  if (items.length > ATTACHMENT_MAX_FILES_PER_BATCH) {
    rejectedReasons.push(`Only ${ATTACHMENT_MAX_FILES_PER_BATCH} files can be attached at once.`);
  }

  return { candidates, rejectedReasons };
}

export function buildCandidatesFromFileList(fileList: FileList | File[]): {
  candidates: AttachmentCandidate[];
  rejectedReasons: string[];
} {
  const files = Array.from(fileList);
  return buildCandidatesFromBlobs(
    files.map((file) => ({
      file,
      fileName: file.name || 'attachment.bin',
      mimeType: file.type,
      sizeBytes: file.size,
    }))
  );
}

export async function pickNativeGalleryAttachments(): Promise<AttachmentPickBatchResult | null> {
  if (!isAndroidNativePlatform()) return null;
  const res = await WaylineAttachment.pickVisualMedia({ maxItems: ATTACHMENT_MAX_FILES_PER_BATCH });
  if (res.canceled) {
    return { candidates: [], rejectedReasons: [], canceled: true };
  }
  const rawItems = res.items ?? [];
  const blobs = rawItems.map((item) => {
    const mime = inferMimeTypeFromFileName(item.fileName, item.mimeType);
    return {
      file: base64ToBlob(item.base64Data, mime),
      fileName: item.fileName,
      mimeType: mime,
      sizeBytes: item.sizeBytes,
    };
  });
  const built = buildCandidatesFromBlobs(blobs);
  if ((res.rejectedCount ?? 0) > 0 && built.rejectedReasons.length === 0) {
    built.rejectedReasons.push('Some selected files exceeded the 25 MB limit or could not be read.');
  }
  return { ...built, canceled: false };
}

export async function captureNativeCameraAttachment(): Promise<AttachmentPickBatchResult | null> {
  if (!isAndroidNativePlatform()) return null;
  const res = await WaylineAttachment.capturePhoto();
  if (res.canceled || !res.item) {
    return { candidates: [], rejectedReasons: [], canceled: true };
  }
  const mime = inferMimeTypeFromFileName(res.item.fileName, res.item.mimeType || 'image/jpeg');
  const built = buildCandidatesFromBlobs([
    {
      file: base64ToBlob(res.item.base64Data, mime),
      fileName: res.item.fileName,
      mimeType: mime,
      sizeBytes: res.item.sizeBytes,
    },
  ]);
  return { ...built, canceled: false };
}

export async function pickNativeDocumentAttachments(): Promise<AttachmentPickBatchResult | null> {
  if (!isAndroidNativePlatform()) return null;
  const res = await WaylineAttachment.pickDocuments({ maxItems: ATTACHMENT_MAX_FILES_PER_BATCH });
  if (res.canceled) {
    return { candidates: [], rejectedReasons: [], canceled: true };
  }
  const rawItems = res.items ?? [];
  const blobs = rawItems.map((item) => {
    const mime = inferMimeTypeFromFileName(item.fileName, item.mimeType);
    return {
      file: base64ToBlob(item.base64Data, mime),
      fileName: item.fileName,
      mimeType: mime,
      sizeBytes: item.sizeBytes,
    };
  });
  const built = buildCandidatesFromBlobs(blobs);
  if ((res.rejectedCount ?? 0) > 0 && built.rejectedReasons.length === 0) {
    built.rejectedReasons.push('Some selected files exceeded the 25 MB limit or are blocked.');
  }
  return { ...built, canceled: false };
}
