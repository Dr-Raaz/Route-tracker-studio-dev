import { Capacitor } from '@capacitor/core';
import {
  classifyAttachmentKind,
  deduplicateFileName,
  resolveMediaStoreSubdir,
  sanitizeFileName,
} from './attachmentLogic';
import { WaylineAttachment as WaylineAttachmentNative, type WaylineAttachmentPlugin } from './waylineAttachmentPlugin';

const ATTACHMENTS_DB_NAME = 'wayline-attachments-db';
const ATTACHMENTS_DB_VERSION = 2;
const STORE_FILES = 'files';
const STORE_PENDING_CONFIRMATIONS = 'pending_confirmations';

export interface LocalAttachmentRecord {
  messageId: string;
  mediaPath: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  blob: Blob | null;
  localUri?: string | null;
  savedAt: string;
}

export interface PendingAttachmentConfirmation {
  messageId: string;
  receiptToken: string;
  expiresAt: string;
  createdAt: string;
}

export interface SaveToDeviceResult {
  saved: boolean;
  fileName: string;
  locationLabel: string;
}

export interface AttachmentLocalStoreDeps {
  nativePlugin?: Pick<
    WaylineAttachmentPlugin,
    | 'hasPrivateAttachment'
    | 'getPrivateAttachmentInfo'
    | 'promoteTempToPrivateAttachment'
    | 'downloadPrivateAttachment'
    | 'deletePrivateAttachment'
    | 'saveToMediaStore'
  >;
  isAndroidNative?: boolean;
}

function isAndroidNative(deps?: AttachmentLocalStoreDeps): boolean {
  if (deps?.isAndroidNative !== undefined) return deps.isAndroidNative;
  try {
    return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
  } catch {
    return false;
  }
}

function getNativePlugin(deps?: AttachmentLocalStoreDeps) {
  return deps?.nativePlugin ?? WaylineAttachmentNative;
}

function openAttachmentsDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is unavailable in this environment.'));
      return;
    }
    const request = indexedDB.open(ATTACHMENTS_DB_NAME, ATTACHMENTS_DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_FILES)) {
        const store = db.createObjectStore(STORE_FILES, { keyPath: 'messageId' });
        store.createIndex('mediaPath', 'mediaPath', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_PENDING_CONFIRMATIONS)) {
        db.createObjectStore(STORE_PENDING_CONFIRMATIONS, { keyPath: 'messageId' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Could not open local attachment database.'));
  });
}

async function putWebLocalAttachment(record: LocalAttachmentRecord): Promise<void> {
  const db = await openAttachmentsDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_FILES, 'readwrite');
      tx.objectStore(STORE_FILES).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Failed to store attachment locally.'));
      tx.onabort = () => reject(tx.error ?? new Error('Aborted storing attachment locally.'));
    });
  } finally {
    db.close();
  }
}

async function getWebLocalAttachment(messageId: string): Promise<LocalAttachmentRecord | null> {
  if (typeof indexedDB === 'undefined') return null;
  const db = await openAttachmentsDb();
  try {
    return await new Promise<LocalAttachmentRecord | null>((resolve, reject) => {
      const tx = db.transaction(STORE_FILES, 'readonly');
      const req = tx.objectStore(STORE_FILES).get(messageId);
      req.onsuccess = () => resolve((req.result as LocalAttachmentRecord | undefined) ?? null);
      req.onerror = () => reject(req.error ?? new Error('Failed to read local attachment.'));
    });
  } finally {
    db.close();
  }
}

async function deleteWebLocalAttachment(messageId: string): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const db = await openAttachmentsDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_FILES, 'readwrite');
      tx.objectStore(STORE_FILES).delete(messageId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Failed to remove local attachment.'));
    });
  } finally {
    db.close();
  }
}

export async function savePendingAttachmentConfirmation(
  record: PendingAttachmentConfirmation
): Promise<void> {
  if (!record.messageId || !record.receiptToken) {
    throw new Error('Pending attachment confirmation details are missing.');
  }
  const db = await openAttachmentsDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_PENDING_CONFIRMATIONS, 'readwrite');
      tx.objectStore(STORE_PENDING_CONFIRMATIONS).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Failed to persist pending confirmation.'));
      tx.onabort = () => reject(tx.error ?? new Error('Aborted persisting pending confirmation.'));
    });
  } finally {
    db.close();
  }
}

export async function getPendingAttachmentConfirmation(
  messageId: string
): Promise<PendingAttachmentConfirmation | null> {
  if (typeof indexedDB === 'undefined' || !messageId) return null;
  const db = await openAttachmentsDb();
  try {
    return await new Promise<PendingAttachmentConfirmation | null>((resolve, reject) => {
      const tx = db.transaction(STORE_PENDING_CONFIRMATIONS, 'readonly');
      const req = tx.objectStore(STORE_PENDING_CONFIRMATIONS).get(messageId);
      req.onsuccess = () => resolve((req.result as PendingAttachmentConfirmation | undefined) ?? null);
      req.onerror = () => reject(req.error ?? new Error('Failed to read pending confirmation.'));
    });
  } finally {
    db.close();
  }
}

export async function deletePendingAttachmentConfirmation(messageId: string): Promise<void> {
  if (!messageId) return;
  const db = await openAttachmentsDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_PENDING_CONFIRMATIONS, 'readwrite');
      tx.objectStore(STORE_PENDING_CONFIRMATIONS).delete(messageId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Failed to delete pending confirmation.'));
      tx.onabort = () => reject(tx.error ?? new Error('Aborted deleting pending confirmation.'));
    });
  } finally {
    db.close();
  }
}

export async function hasPrivateAttachmentCopy(
  messageId: string,
  fileName?: string | null,
  deps?: AttachmentLocalStoreDeps
): Promise<boolean> {
  if (!messageId) return false;
  if (isAndroidNative(deps)) {
    try {
      const res = await getNativePlugin(deps).hasPrivateAttachment({
        messageId,
        fileName: fileName ?? undefined,
      });
      return Boolean(res.exists);
    } catch {
      return false;
    }
  }
  const existing = await getWebLocalAttachment(messageId).catch(() => null);
  return Boolean(existing);
}

export async function getPrivateAttachmentCopy(
  messageId: string,
  fileName?: string | null,
  deps?: AttachmentLocalStoreDeps
): Promise<LocalAttachmentRecord | null> {
  if (!messageId) return null;
  if (isAndroidNative(deps)) {
    try {
      const res = await getNativePlugin(deps).getPrivateAttachmentInfo({
        messageId,
        fileName: fileName ?? undefined,
      });
      if (!res.exists || !res.localUri) return null;
      return {
        messageId,
        mediaPath: messageId,
        fileName: res.fileName ?? sanitizeFileName(fileName ?? 'attachment'),
        mimeType: res.mimeType || 'application/octet-stream',
        sizeBytes: res.sizeBytes ?? 0,
        blob: null,
        localUri: res.localUri,
        savedAt: new Date().toISOString(),
      };
    } catch {
      return null;
    }
  }
  return getWebLocalAttachment(messageId).catch(() => null);
}

export async function promoteTempAttachmentToPrivate(
  params: {
    tempFileId: string;
    messageId: string;
    mediaPath: string;
    fileName: string;
    mimeType: string;
    sizeBytes?: number;
  },
  deps?: AttachmentLocalStoreDeps
): Promise<LocalAttachmentRecord> {
  const safeName = sanitizeFileName(params.fileName);
  const res = await getNativePlugin(deps).promoteTempToPrivateAttachment({
    tempFileId: params.tempFileId,
    messageId: params.messageId,
    fileName: safeName,
    mimeType: params.mimeType || 'application/octet-stream',
  });
  return {
    messageId: params.messageId,
    mediaPath: params.mediaPath,
    fileName: res.fileName || safeName,
    mimeType: res.mimeType || params.mimeType || 'application/octet-stream',
    sizeBytes: res.sizeBytes ?? params.sizeBytes ?? 0,
    blob: null,
    localUri: res.localUri,
    savedAt: new Date().toISOString(),
  };
}

export async function downloadAndSaveNativePrivateAttachment(
  params: {
    messageId: string;
    mediaPath: string;
    signedUrl: string;
    fileName: string;
    mimeType: string;
    expectedSizeBytes?: number | null;
  },
  deps?: AttachmentLocalStoreDeps
): Promise<LocalAttachmentRecord> {
  const safeName = sanitizeFileName(params.fileName);
  const res = await getNativePlugin(deps).downloadPrivateAttachment({
    messageId: params.messageId,
    signedUrl: params.signedUrl,
    fileName: safeName,
    mimeType: params.mimeType || 'application/octet-stream',
    expectedSizeBytes: params.expectedSizeBytes ?? null,
  });
  return {
    messageId: params.messageId,
    mediaPath: params.mediaPath,
    fileName: res.fileName || safeName,
    mimeType: res.mimeType || params.mimeType || 'application/octet-stream',
    sizeBytes: res.sizeBytes ?? params.expectedSizeBytes ?? 0,
    blob: null,
    localUri: res.localUri,
    savedAt: new Date().toISOString(),
  };
}

export async function savePrivateAttachmentCopy(params: {
  messageId: string;
  mediaPath: string;
  fileName: string;
  mimeType: string;
  blob: Blob;
}): Promise<LocalAttachmentRecord> {
  const safeName = sanitizeFileName(params.fileName);
  const record: LocalAttachmentRecord = {
    messageId: params.messageId,
    mediaPath: params.mediaPath,
    fileName: safeName,
    mimeType: params.mimeType || params.blob.type || 'application/octet-stream',
    sizeBytes: params.blob.size,
    blob: params.blob,
    localUri: null,
    savedAt: new Date().toISOString(),
  };

  await putWebLocalAttachment(record);
  return record;
}

export async function deletePrivateAttachmentCopy(
  messageId: string,
  deps?: AttachmentLocalStoreDeps
): Promise<void> {
  if (!messageId) return;
  await deletePendingAttachmentConfirmation(messageId).catch(() => undefined);
  if (isAndroidNative(deps)) {
    await getNativePlugin(deps).deletePrivateAttachment({ messageId }).catch(() => undefined);
    return;
  }
  await deleteWebLocalAttachment(messageId).catch(() => undefined);
}

const webSavedFilenames = new Set<string>();

export async function saveBlobToDeviceStorage(
  params: {
    messageId?: string;
    fileName: string;
    mimeType: string;
    blob?: Blob | null;
  },
  deps?: AttachmentLocalStoreDeps
): Promise<SaveToDeviceResult> {
  const safeName = sanitizeFileName(params.fileName);
  const category = classifyAttachmentKind(params.mimeType, safeName);
  const targetDir = resolveMediaStoreSubdir(category);

  if (isAndroidNative(deps)) {
    if (!params.messageId) {
      throw new Error('Local attachment reference is missing.');
    }
    const res = await getNativePlugin(deps).saveToMediaStore({
      messageId: params.messageId,
      fileName: safeName,
      mimeType: params.mimeType || 'application/octet-stream',
      category,
    });
    return {
      saved: Boolean(res.saved),
      fileName: res.fileName || safeName,
      locationLabel: res.relativePath || targetDir,
    };
  }

  if (!params.blob) {
    throw new Error('Attachment data is unavailable for download.');
  }

  const downloadName = deduplicateFileName(safeName, webSavedFilenames);
  webSavedFilenames.add(downloadName.toLowerCase());

  if (typeof document !== 'undefined' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
    const url = URL.createObjectURL(params.blob);
    try {
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = downloadName;
      anchor.style.display = 'none';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
    } finally {
      setTimeout(() => {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // ignore
        }
      }, 1_000);
    }
  }

  return {
    saved: true,
    fileName: downloadName,
    locationLabel: 'Downloads',
  };
}
