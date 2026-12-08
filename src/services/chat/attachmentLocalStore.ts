import { Capacitor } from '@capacitor/core';
import {
  classifyAttachmentKind,
  deduplicateFileName,
  resolveMediaStoreSubdir,
  sanitizeFileName,
  type AttachmentCategory,
} from './attachmentLogic';
import { WaylineAttachment as WaylineAttachmentNative } from './waylineAttachmentPlugin';

const ATTACHMENTS_DB_NAME = 'wayline-attachments-db';
const ATTACHMENTS_DB_VERSION = 1;
const STORE_FILES = 'files';

export interface LocalAttachmentRecord {
  messageId: string;
  mediaPath: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  blob: Blob;
  savedAt: string;
}

export interface SaveToDeviceResult {
  saved: boolean;
  fileName: string;
  locationLabel: string;
}

function isAndroidNative(): boolean {
  try {
    return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
  } catch {
    return false;
  }
}

async function blobToBase64(blob: Blob): Promise<string> {
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function base64ToBlob(base64: string, mimeType: string): Blob {
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType || 'application/octet-stream' });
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
      const store = tx.objectStore(STORE_FILES);
      store.put(record);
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
      const store = tx.objectStore(STORE_FILES);
      const req = store.get(messageId);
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

export async function hasPrivateAttachmentCopy(
  messageId: string,
  fileName?: string | null
): Promise<boolean> {
  if (!messageId) return false;
  if (isAndroidNative()) {
    try {
      const res = await WaylineAttachmentNative.hasPrivateAttachment({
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
  fileName?: string | null
): Promise<LocalAttachmentRecord | null> {
  if (!messageId) return null;
  if (isAndroidNative()) {
    try {
      const res = await WaylineAttachmentNative.readPrivateAttachment({
        messageId,
        fileName: fileName ?? undefined,
      });
      if (!res.exists || !res.base64Data) return null;
      const mimeType = res.mimeType || 'application/octet-stream';
      const blob = base64ToBlob(res.base64Data, mimeType);
      return {
        messageId,
        mediaPath: res.filePath ?? messageId,
        fileName: res.fileName ?? sanitizeFileName(fileName ?? 'attachment'),
        mimeType,
        sizeBytes: res.sizeBytes ?? blob.size,
        blob,
        savedAt: new Date().toISOString(),
      };
    } catch {
      return null;
    }
  }
  return getWebLocalAttachment(messageId).catch(() => null);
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
    savedAt: new Date().toISOString(),
  };

  if (isAndroidNative()) {
    const base64Data = await blobToBase64(params.blob);
    await WaylineAttachmentNative.savePrivateAttachment({
      messageId: params.messageId,
      fileName: safeName,
      mimeType: record.mimeType,
      base64Data,
    });
    return record;
  }

  await putWebLocalAttachment(record);
  return record;
}

export async function deletePrivateAttachmentCopy(messageId: string): Promise<void> {
  if (!messageId) return;
  if (isAndroidNative()) {
    await WaylineAttachmentNative.deletePrivateAttachment({ messageId }).catch(() => undefined);
    return;
  }
  await deleteWebLocalAttachment(messageId).catch(() => undefined);
}

const webSavedFilenames = new Set<string>();

export async function saveBlobToDeviceStorage(params: {
  messageId?: string;
  fileName: string;
  mimeType: string;
  blob: Blob;
}): Promise<SaveToDeviceResult> {
  const safeName = sanitizeFileName(params.fileName);
  const category = classifyAttachmentKind(params.mimeType, safeName);
  const targetDir = resolveMediaStoreSubdir(category);

  if (isAndroidNative()) {
    const base64Data = await blobToBase64(params.blob);
    const res = await WaylineAttachmentNative.saveToMediaStore({
      messageId: params.messageId,
      fileName: safeName,
      mimeType: params.mimeType || 'application/octet-stream',
      category,
      base64Data,
    });
    return {
      saved: Boolean(res.saved),
      fileName: res.fileName || safeName,
      locationLabel: res.relativePath || targetDir,
    };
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
