import { registerPlugin } from '@capacitor/core';
import type { AttachmentCategory } from './attachmentLogic';

export interface PickedNativeItem {
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  base64Data: string;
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
  savePrivateAttachment(options: {
    messageId: string;
    fileName: string;
    mimeType: string;
    base64Data: string;
  }): Promise<{ saved: boolean; filePath: string; sizeBytes: number }>;
  hasPrivateAttachment(options: {
    messageId: string;
    fileName?: string;
  }): Promise<{ exists: boolean; filePath?: string; fileName?: string; mimeType?: string; sizeBytes?: number }>;
  readPrivateAttachment(options: {
    messageId: string;
    fileName?: string;
  }): Promise<{
    exists: boolean;
    filePath?: string;
    fileName?: string;
    mimeType?: string;
    sizeBytes?: number;
    base64Data?: string;
  }>;
  deletePrivateAttachment(options: {
    messageId: string;
  }): Promise<{ deleted: boolean }>;
  saveToMediaStore(options: {
    messageId?: string;
    fileName: string;
    mimeType: string;
    category: AttachmentCategory;
    base64Data?: string;
  }): Promise<{ saved: boolean; fileName: string; relativePath: string }>;
}

export const WaylineAttachment = registerPlugin<WaylineAttachmentPlugin>('WaylineAttachment');
