import { registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import type { AttachmentCategory } from './attachmentLogic';

export interface PickedNativeItem {
  tempFileId: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  previewUrl?: string | null;
}

export interface AttachmentUploadProgressEvent {
  uploadId: string;
  loadedBytes: number;
  totalBytes: number;
  percent: number;
}

export interface WaylineAttachmentPlugin {
  pickVisualMedia(options: { maxItems?: number }): Promise<{
    canceled?: boolean;
    items?: PickedNativeItem[];
    rejectedCount?: number;
  }>;
  capturePhoto(): Promise<{
    canceled?: boolean;
    item?: PickedNativeItem;
  }>;
  pickDocuments(options: { maxItems?: number }): Promise<{
    canceled?: boolean;
    items?: PickedNativeItem[];
    rejectedCount?: number;
  }>;
  uploadTempAttachment(options: {
    uploadId: string;
    tempFileId: string;
    supabaseUrl: string;
    anonKey: string;
    accessToken: string;
    bucket: string;
    mediaPath: string;
    contentType: string;
  }): Promise<{ uploaded: boolean; duplicate?: boolean; sizeBytes: number }>;
  promoteTempToPrivateAttachment(options: {
    tempFileId: string;
    messageId: string;
    fileName?: string;
    mimeType?: string;
  }): Promise<{
    saved: boolean;
    messageId: string;
    fileName: string;
    mimeType: string;
    sizeBytes: number;
    localUri: string;
  }>;
  downloadPrivateAttachment(options: {
    messageId: string;
    signedUrl: string;
    fileName: string;
    mimeType: string;
    expectedSizeBytes?: number | null;
  }): Promise<{
    saved: boolean;
    messageId: string;
    fileName: string;
    mimeType: string;
    sizeBytes: number;
    localUri: string;
  }>;
  hasPrivateAttachment(options: {
    messageId: string;
    fileName?: string;
  }): Promise<{
    exists: boolean;
    fileName?: string;
    mimeType?: string;
    sizeBytes?: number;
    localUri?: string;
  }>;
  getPrivateAttachmentInfo(options: {
    messageId: string;
    fileName?: string;
  }): Promise<{
    exists: boolean;
    messageId?: string;
    fileName?: string;
    mimeType?: string;
    sizeBytes?: number;
    localUri?: string;
  }>;
  deletePrivateAttachment(options: {
    messageId: string;
  }): Promise<{ deleted: boolean }>;
  saveToMediaStore(options: {
    messageId: string;
    fileName: string;
    mimeType: string;
    category: AttachmentCategory;
  }): Promise<{ saved: boolean; fileName: string; relativePath: string }>;
  deleteTempAttachment(options: {
    tempFileId: string;
  }): Promise<{ deleted: boolean }>;
  cleanupStaleTempFiles(options?: {
    maxAgeMs?: number;
  }): Promise<{ removedCount: number }>;
  addListener(
    eventName: 'attachmentUploadProgress',
    listenerFunc: (event: AttachmentUploadProgressEvent) => void
  ): Promise<PluginListenerHandle>;
}

export const WaylineAttachment = registerPlugin<WaylineAttachmentPlugin>('WaylineAttachment');
