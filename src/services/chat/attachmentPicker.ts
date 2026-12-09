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
import { WaylineAttachment, type PickedNativeItem, type WaylineAttachmentPlugin } from './waylineAttachmentPlugin';

export type { PickedNativeItem };

export interface AttachmentPickBatchResult {
  candidates: AttachmentCandidate[];
  rejectedReasons: string[];
  canceled: boolean;
}

export interface AttachmentPickerDeps {
  nativePlugin?: Pick<
    WaylineAttachmentPlugin,
    'pickVisualMedia' | 'capturePhoto' | 'pickDocuments' | 'deleteTempAttachment' | 'cleanupStaleTempFiles'
  >;
  isAndroidNative?: boolean;
}

export function isAndroidNativePlatform(): boolean {
  try {
    return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
  } catch {
    return false;
  }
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
      nativeTempFileId: null,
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

export function buildCandidatesFromNativeItems(
  items: ReadonlyArray<PickedNativeItem>,
  deps: AttachmentPickerDeps = {}
): { candidates: AttachmentCandidate[]; rejectedReasons: string[] } {
  const plugin = deps.nativePlugin ?? WaylineAttachment;
  const candidates: AttachmentCandidate[] = [];
  const rejectedReasons: string[] = [];
  const rejectedTempIds: string[] = [];

  for (const item of items.slice(0, ATTACHMENT_MAX_FILES_PER_BATCH)) {
    const fileName = sanitizeFileName(item.fileName);
    const mimeType = inferMimeTypeFromFileName(fileName, item.mimeType);
    const sizeBytes = item.sizeBytes;

    const validation = validateAttachmentCandidate({ fileName, mimeType, sizeBytes });
    if (!validation.valid || !item.tempFileId) {
      rejectedReasons.push(validation.error ?? `"${fileName}" cannot be attached.`);
      if (item.tempFileId) rejectedTempIds.push(item.tempFileId);
      continue;
    }

    const category = classifyAttachmentKind(mimeType, fileName);
    const extension = inferExtensionForAttachment(fileName, mimeType);
    const previewUrl = category === 'image' || category === 'video' ? (item.previewUrl ?? null) : null;

    candidates.push({
      id: createAttachmentUuid(),
      file: null,
      nativeTempFileId: item.tempFileId,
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
    for (const overflow of items.slice(ATTACHMENT_MAX_FILES_PER_BATCH)) {
      if (overflow.tempFileId) rejectedTempIds.push(overflow.tempFileId);
    }
  }

  for (const tempFileId of rejectedTempIds) {
    void plugin.deleteTempAttachment({ tempFileId }).catch(() => undefined);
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

export async function pickNativeGalleryAttachments(
  deps: AttachmentPickerDeps = {}
): Promise<AttachmentPickBatchResult | null> {
  const isNative = deps.isAndroidNative ?? isAndroidNativePlatform();
  if (!isNative) return null;
  const plugin = deps.nativePlugin ?? WaylineAttachment;
  const res = await plugin.pickVisualMedia({ maxItems: ATTACHMENT_MAX_FILES_PER_BATCH });
  if (res.canceled) {
    return { candidates: [], rejectedReasons: [], canceled: true };
  }
  const built = buildCandidatesFromNativeItems(res.items ?? [], deps);
  if ((res.rejectedCount ?? 0) > 0 && built.rejectedReasons.length === 0) {
    built.rejectedReasons.push('Some selected files exceeded the 25 MB limit or could not be read.');
  }
  return { ...built, canceled: false };
}

export async function captureNativeCameraAttachment(
  deps: AttachmentPickerDeps = {}
): Promise<AttachmentPickBatchResult | null> {
  const isNative = deps.isAndroidNative ?? isAndroidNativePlatform();
  if (!isNative) return null;
  const plugin = deps.nativePlugin ?? WaylineAttachment;
  const res = await plugin.capturePhoto();
  if (res.canceled || !res.item) {
    return { candidates: [], rejectedReasons: [], canceled: true };
  }
  const built = buildCandidatesFromNativeItems([res.item], deps);
  return { ...built, canceled: false };
}

export async function pickNativeDocumentAttachments(
  deps: AttachmentPickerDeps = {}
): Promise<AttachmentPickBatchResult | null> {
  const isNative = deps.isAndroidNative ?? isAndroidNativePlatform();
  if (!isNative) return null;
  const plugin = deps.nativePlugin ?? WaylineAttachment;
  const res = await plugin.pickDocuments({ maxItems: ATTACHMENT_MAX_FILES_PER_BATCH });
  if (res.canceled) {
    return { candidates: [], rejectedReasons: [], canceled: true };
  }
  const built = buildCandidatesFromNativeItems(res.items ?? [], deps);
  if ((res.rejectedCount ?? 0) > 0 && built.rejectedReasons.length === 0) {
    built.rejectedReasons.push('Some selected files exceeded the 25 MB limit or are blocked.');
  }
  return { ...built, canceled: false };
}

export async function deleteNativeTempAttachments(
  candidates: ReadonlyArray<Pick<AttachmentCandidate, 'nativeTempFileId'>>,
  deps: AttachmentPickerDeps = {}
): Promise<void> {
  const tempIds = [...new Set(candidates.map((item) => item.nativeTempFileId).filter((id): id is string => Boolean(id)))];
  if (tempIds.length === 0) return;
  const isNative = deps.isAndroidNative ?? isAndroidNativePlatform();
  if (!isNative) return;
  const plugin = deps.nativePlugin ?? WaylineAttachment;
  await Promise.allSettled(
    tempIds.map((tempFileId) => plugin.deleteTempAttachment({ tempFileId }))
  );
}

export async function cleanupStaleNativeTempFiles(
  maxAgeMs?: number,
  deps: AttachmentPickerDeps = {}
): Promise<number> {
  const isNative = deps.isAndroidNative ?? isAndroidNativePlatform();
  if (!isNative) return 0;
  const plugin = deps.nativePlugin ?? WaylineAttachment;
  try {
    const res = await plugin.cleanupStaleTempFiles(maxAgeMs !== undefined ? { maxAgeMs } : undefined);
    return res.removedCount ?? 0;
  } catch {
    return 0;
  }
}
