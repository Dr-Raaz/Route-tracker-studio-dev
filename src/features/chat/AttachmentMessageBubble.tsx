import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircle,
  Check,
  CheckCheck,
  Download,
  ExternalLink,
  FileArchive,
  FileSpreadsheet,
  FileText,
  Film,
  Image as ImageIcon,
  Loader2,
  Maximize2,
  Music,
  Play,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react';
import type { ChatMessage } from '../../services/chat/chatService';
import {
  classifyAttachmentKind,
  formatAttachmentBadgeLabel,
  formatFileSize,
  getFileExtension,
  isAttachmentCloudExpired,
} from '../../services/chat/attachmentLogic';
import { useAndroidBackHandler } from '../../utils/androidBackNavigation';
import {
  getPrivateAttachmentCopy,
  hasPrivateAttachmentCopy,
  type LocalAttachmentRecord,
  type SaveToDeviceResult,
} from '../../services/chat/attachmentLocalStore';

export interface AttachmentMessageBubbleProps {
  message: ChatMessage;
  isOwn: boolean;
  formattedTime: string;
  fullTimestampLabel: string;
  resolveAttachmentUrl?: (mediaPath: string, forceRefresh?: boolean) => Promise<string>;
  onOpenLocalCopy?: (
    message: ChatMessage
  ) => Promise<{ record: LocalAttachmentRecord; objectUrl: string }>;
  onSaveToDevice?: (message: ChatMessage) => Promise<SaveToDeviceResult>;
  onRetryUpload?: (messageId: string) => void;
  onDiscardFailedUpload?: (messageId: string) => void;
}

function renderFileCategoryIcon(fileName: string, mimeType: string) {
  const category = classifyAttachmentKind(mimeType, fileName);
  const ext = getFileExtension(fileName);
  if (category === 'video') return <Film className="w-5 h-5" />;
  if (category === 'audio') return <Music className="w-5 h-5" />;
  if (['zip', 'rar', '7z', 'tar', 'gz'].includes(ext)) return <FileArchive className="w-5 h-5" />;
  if (['xls', 'xlsx', 'csv', 'ods'].includes(ext)) return <FileSpreadsheet className="w-5 h-5" />;
  return <FileText className="w-5 h-5" />;
}

export const AttachmentMessageBubble: React.FC<AttachmentMessageBubbleProps> = ({
  message,
  isOwn,
  formattedTime,
  fullTimestampLabel,
  resolveAttachmentUrl,
  onOpenLocalCopy,
  onSaveToDevice,
  onRetryUpload,
  onDiscardFailedUpload,
}) => {
  const fileName = message.fileName || (message.messageType === 'image' ? 'photo.jpg' : message.body || 'attachment');
  const mimeType = message.mediaMimeType || 'application/octet-stream';
  const sizeBytes = message.fileSizeBytes ?? message.mediaSizeBytes ?? 0;
  const category =
    message.messageType === 'image' ? 'image' : classifyAttachmentKind(mimeType, fileName);
  const badgeLabel = formatAttachmentBadgeLabel(fileName, mimeType);
  const sizeLabel = formatFileSize(sizeBytes);

  const uploadStatus = message.localUploadStatus;
  const uploadProgressPct = Math.max(0, Math.min(100, Math.round(message.localUploadProgress ?? 0)));
  const isOptimisticUpload =
    uploadStatus === 'uploading' || uploadStatus === 'sending' || uploadStatus === 'failed';

  const [hasLocalCopy, setHasLocalCopy] = useState(false);
  const [thumbnailUrl, setThumbnailUrl] = useState<string | null>(null);
  const [viewerState, setViewerState] = useState<{
    objectUrl: string;
    mimeType: string;
    fileName: string;
    textPreview?: string | null;
  } | null>(null);
  const [isOpening, setIsOpening] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [saveFeedback, setSaveFeedback] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const thumbnailObjectUrlRef = useRef<string | null>(null);
  const viewerObjectUrlRef = useRef<string | null>(null);
  const refreshedImageAttemptRef = useRef(false);

  const revokeUrl = useCallback((url: string | null | undefined) => {
    if (!url || !url.startsWith('blob:')) return;
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // ignore
      }
    }
  }, []);

  const cloudExpired = isAttachmentCloudExpired(message);
  const isUnavailable = !isOptimisticUpload && cloudExpired && !hasLocalCopy;

  useEffect(() => {
    let active = true;
    setActionError(null);
    setSaveFeedback(null);
    refreshedImageAttemptRef.current = false;

    if (isOptimisticUpload) {
      setHasLocalCopy(false);
      setThumbnailUrl(message.localPreviewUrl ?? null);
      return () => {
        active = false;
      };
    }

    void (async () => {
      const localRecord = await getPrivateAttachmentCopy(message.id, fileName).catch(() => null);
      if (!active) return;

      if (localRecord) {
        setHasLocalCopy(true);
        if (category === 'image') {
          if (localRecord.localUri) {
            revokeUrl(thumbnailObjectUrlRef.current);
            thumbnailObjectUrlRef.current = null;
            setThumbnailUrl(localRecord.localUri);
          } else if (
            localRecord.blob &&
            typeof URL !== 'undefined' &&
            typeof URL.createObjectURL === 'function'
          ) {
            const objUrl = URL.createObjectURL(localRecord.blob);
            revokeUrl(thumbnailObjectUrlRef.current);
            thumbnailObjectUrlRef.current = objUrl;
            setThumbnailUrl(objUrl);
          }
        }
        return;
      }

      const exists = await hasPrivateAttachmentCopy(message.id, fileName).catch(() => false);
      if (!active) return;
      setHasLocalCopy(exists);

      if (category === 'image' && !cloudExpired && message.mediaPath && resolveAttachmentUrl) {
        const signed = await resolveAttachmentUrl(message.mediaPath, false).catch(() => null);
        if (active && signed) {
          setThumbnailUrl(signed);
        }
      }
    })();

    return () => {
      active = false;
      revokeUrl(thumbnailObjectUrlRef.current);
      thumbnailObjectUrlRef.current = null;
    };
  }, [
    category,
    cloudExpired,
    fileName,
    isOptimisticUpload,
    message.id,
    message.localPreviewUrl,
    message.mediaPath,
    resolveAttachmentUrl,
    revokeUrl,
  ]);

  useEffect(() => {
    return () => {
      revokeUrl(thumbnailObjectUrlRef.current);
      revokeUrl(viewerObjectUrlRef.current);
    };
  }, [revokeUrl]);

  const closeViewer = useCallback(() => {
    revokeUrl(viewerObjectUrlRef.current);
    viewerObjectUrlRef.current = null;
    setViewerState(null);
  }, [revokeUrl]);

  useAndroidBackHandler(() => {
    if (!viewerState) return false;
    closeViewer();
    return true;
  }, Boolean(viewerState), 300);

  useEffect(() => {
    if (!viewerState) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeViewer();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [closeViewer, viewerState]);

  const handleOpenAttachment = async (event?: React.MouseEvent) => {
    event?.stopPropagation();
    if (isOptimisticUpload || isOpening) return;
    if (isUnavailable) {
      setActionError('Unavailable — file expired');
      return;
    }
    if (!onOpenLocalCopy) return;

    setIsOpening(true);
    setActionError(null);
    try {
      const res = await onOpenLocalCopy(message);
      setHasLocalCopy(true);

      let objectUrl = res.objectUrl || res.record.localUri || '';
      if (
        !objectUrl &&
        res.record.blob &&
        typeof URL !== 'undefined' &&
        typeof URL.createObjectURL === 'function'
      ) {
        objectUrl = URL.createObjectURL(res.record.blob);
      }

      if (category === 'image') {
        if (res.record.localUri) {
          revokeUrl(thumbnailObjectUrlRef.current);
          thumbnailObjectUrlRef.current = null;
          setThumbnailUrl(res.record.localUri);
        } else if (
          res.record.blob &&
          typeof URL !== 'undefined' &&
          typeof URL.createObjectURL === 'function'
        ) {
          const thumbObjUrl = URL.createObjectURL(res.record.blob);
          revokeUrl(thumbnailObjectUrlRef.current);
          thumbnailObjectUrlRef.current = thumbObjUrl;
          setThumbnailUrl(thumbObjUrl);
        }
      }

      let textPreview: string | null = null;
      if (
        (res.record.mimeType.startsWith('text/') ||
          res.record.mimeType === 'application/json' ||
          res.record.mimeType === 'application/xml') &&
        res.record.sizeBytes <= 250_000
      ) {
        if (res.record.blob && typeof res.record.blob.text === 'function') {
          textPreview = await res.record.blob.text().catch(() => null);
        } else if (objectUrl && typeof fetch === 'function') {
          textPreview = await fetch(objectUrl)
            .then((response) => (response.ok ? response.text() : null))
            .catch(() => null);
        }
      }

      revokeUrl(viewerObjectUrlRef.current);
      viewerObjectUrlRef.current = objectUrl || null;
      setViewerState({
        objectUrl,
        mimeType: res.record.mimeType,
        fileName: res.record.fileName,
        textPreview,
      });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Could not open this attachment.');
    } finally {
      setIsOpening(false);
    }
  };

  const handleSaveToDevice = async (event: React.MouseEvent) => {
    event.stopPropagation();
    if (isOptimisticUpload || isSaving) return;
    if (isUnavailable) {
      setActionError('Unavailable — file expired');
      return;
    }
    if (!onSaveToDevice) return;

    setIsSaving(true);
    setActionError(null);
    setSaveFeedback(null);
    try {
      const result = await onSaveToDevice(message);
      setHasLocalCopy(true);
      setSaveFeedback(`Saved to ${result.locationLabel}`);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Could not save file to device.');
    } finally {
      setIsSaving(false);
    }
  };

  const footer = (
    <div className="mt-1.5 flex items-center justify-end gap-1 whitespace-nowrap text-[10px] leading-none">
      <time
        dateTime={message.createdAt}
        title={fullTimestampLabel}
        className={isOwn ? 'w3d-canvas-muted text-white/75' : 'w3d-muted text-slate-400 dark:text-slate-500'}
      >
        {formattedTime}
      </time>
      {isOwn && !isOptimisticUpload && message.deliveryState && (
        <span
          className={`inline-flex items-center ${message.deliveryState === 'read' ? 'w3d-accent-on-canvas text-blue-200' : 'text-white/75'}`}
          data-testid={`message-receipt-${message.id}`}
          aria-label={
            message.deliveryState === 'read'
              ? 'Read'
              : message.deliveryState === 'delivered'
                ? 'Delivered'
                : 'Sent'
          }
          title={
            message.deliveryState === 'read'
              ? 'Read'
              : message.deliveryState === 'delivered'
                ? 'Delivered'
                : 'Sent'
          }
        >
          {message.deliveryState === 'sent' ? (
            <Check className="w-3 h-3" />
          ) : (
            <CheckCheck className="w-3 h-3" />
          )}
        </span>
      )}
    </div>
  );

  if (category === 'image') {
    const previewSrc = isOptimisticUpload ? message.localPreviewUrl : thumbnailUrl;
    return (
      <div
        className="w3d-attachment-bubble min-w-[216px] max-w-[270px] sm:max-w-[300px] select-none"
        data-testid={`attachment-message-bubble-${message.id}`}
        data-attachment-kind="image"
        data-upload-status={uploadStatus ?? undefined}
      >
        <div
          onClick={isOptimisticUpload ? undefined : (event) => void handleOpenAttachment(event)}
          className={`relative rounded-xl overflow-hidden bg-slate-900/90 min-h-[156px] max-h-[280px] flex items-center justify-center ${
            isOptimisticUpload || isUnavailable ? '' : 'cursor-pointer group'
          }`}
        >
          {previewSrc && !isUnavailable ? (
            <img
              src={previewSrc}
              alt={fileName}
              data-testid={`attachment-image-preview-${message.id}`}
              onError={() => {
                if (
                  !isOptimisticUpload &&
                  !refreshedImageAttemptRef.current &&
                  message.mediaPath &&
                  resolveAttachmentUrl
                ) {
                  refreshedImageAttemptRef.current = true;
                  void resolveAttachmentUrl(message.mediaPath, true)
                    .then((url) => setThumbnailUrl(url))
                    .catch(() => setThumbnailUrl(null));
                }
              }}
              className="w-full max-h-[280px] object-cover"
            />
          ) : (
            <div className="py-10 px-4 flex flex-col items-center justify-center gap-1.5 text-center text-white/80">
              <ImageIcon className="w-6 h-6 opacity-80" />
              <span className="text-[11px] font-medium">
                {isUnavailable ? 'Unavailable — file expired' : fileName}
              </span>
            </div>
          )}

          {(uploadStatus === 'uploading' || uploadStatus === 'sending') && (
            <div
              className="absolute inset-0 bg-slate-950/60 flex flex-col justify-between p-2.5 text-white"
              data-testid="attachment-upload-overlay"
            >
              <div className="flex items-center justify-between gap-2 text-[11px] font-semibold">
                <span>{uploadStatus === 'sending' ? 'Sending…' : `${uploadProgressPct}%`}</span>
                <span>{sizeLabel}</span>
              </div>
              <div className="m-auto w-10 h-10 rounded-full bg-slate-950/75 flex items-center justify-center">
                <Loader2 className="w-5 h-5 animate-spin" />
              </div>
              <div className="h-1.5 w-full rounded-full bg-white/25 overflow-hidden">
                <div
                  className="h-full rounded-full bg-white transition-[width] duration-150"
                  style={{ width: `${Math.max(8, uploadProgressPct)}%` }}
                />
              </div>
            </div>
          )}

          {uploadStatus === 'failed' && (
            <div
              className="absolute inset-0 bg-slate-950/80 flex flex-col items-center justify-center gap-2 p-3 text-center text-white"
              data-testid="attachment-upload-failed-overlay"
            >
              <AlertCircle className="w-5 h-5 text-rose-300" />
              <p className="text-[11px] line-clamp-2" data-testid="attachment-upload-error">
                {message.localUploadError || 'Photo upload failed.'}
              </p>
              <div className="flex items-center gap-2">
                {onDiscardFailedUpload && (
                  <button
                    type="button"
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={(event) => {
                      event.stopPropagation();
                      onDiscardFailedUpload(message.id);
                    }}
                    data-testid="attachment-bubble-discard-btn"
                    className="px-2.5 py-1 rounded-lg bg-white/15 hover:bg-white/25 text-[11px] font-medium inline-flex items-center gap-1"
                  >
                    <Trash2 className="w-3 h-3" />
                    <span>Remove</span>
                  </button>
                )}
                {onRetryUpload && (
                  <button
                    type="button"
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={(event) => {
                      event.stopPropagation();
                      onRetryUpload(message.id);
                    }}
                    data-testid="attachment-bubble-retry-btn"
                    className="px-2.5 py-1 rounded-lg bg-blue-600 hover:bg-blue-700 text-[11px] font-semibold inline-flex items-center gap-1"
                  >
                    <RotateCcw className="w-3 h-3" />
                    <span>Retry</span>
                  </button>
                )}
              </div>
            </div>
          )}

          {!isOptimisticUpload && !isUnavailable && (
            <button
              type="button"
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => void handleOpenAttachment(event)}
              aria-label={`View ${fileName}`}
              data-testid={`attachment-open-btn-${message.id}`}
              className="absolute top-2 right-2 w-8 h-8 rounded-xl bg-slate-950/65 hover:bg-slate-950/85 text-white flex items-center justify-center backdrop-blur-sm transition-colors"
            >
              {isOpening ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Maximize2 className="w-3.5 h-3.5" />
              )}
            </button>
          )}
        </div>

        {!isOptimisticUpload && (
          <div className="mt-1.5 flex items-center justify-between gap-2 text-[11px]">
            <span className={isOwn ? 'text-white/80 truncate' : 'w3d-muted text-slate-500 dark:text-slate-400 truncate'}>
              {isUnavailable ? 'Unavailable — file expired' : hasLocalCopy ? `Saved offline · ${sizeLabel}` : sizeLabel}
            </span>
            {!isUnavailable && onSaveToDevice && (
              <button
                type="button"
                disabled={isSaving}
                onPointerDown={(event) => event.stopPropagation()}
                onClick={(event) => void handleSaveToDevice(event)}
                data-testid={`attachment-save-btn-${message.id}`}
                className={`px-2 py-1 rounded-lg font-medium inline-flex items-center gap-1 shrink-0 transition-colors ${
                  isOwn
                    ? 'bg-black/20 hover:bg-black/30 text-white'
                    : 'bg-slate-200/80 hover:bg-slate-300/80 dark:bg-slate-700/80 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-100'
                }`}
              >
                {isSaving ? (
                  <Loader2 className="w-3 h-3 animate-spin" />
                ) : (
                  <Download className="w-3 h-3" />
                )}
                <span>Save to device</span>
              </button>
            )}
          </div>
        )}

        {saveFeedback && (
          <p
            data-testid={`attachment-save-status-${message.id}`}
            className={`mt-1 text-[11px] font-medium ${isOwn ? 'text-white/90' : 'text-emerald-600 dark:text-emerald-400'}`}
          >
            {saveFeedback}
          </p>
        )}
        {actionError && (
          <p
            data-testid={`attachment-error-${message.id}`}
            className={`mt-1 text-[11px] font-medium ${isOwn ? 'text-rose-100' : 'text-rose-600 dark:text-rose-400'}`}
          >
            {actionError}
          </p>
        )}
        {footer}
        {renderViewerModal(viewerState, closeViewer, isSaving, onSaveToDevice ? () => {
          void handleSaveToDevice({ stopPropagation: () => undefined } as React.MouseEvent);
        } : undefined, saveFeedback)}
      </div>
    );
  }

  return (
    <div
      className="w3d-attachment-bubble w-fit max-w-[260px] select-none"
      data-testid={`attachment-message-bubble-${message.id}`}
      data-attachment-kind={category}
      data-upload-status={uploadStatus ?? undefined}
    >
      <div
        onClick={isOptimisticUpload || isUnavailable ? undefined : (event) => void handleOpenAttachment(event)}
        className={`flex items-center gap-2.5 ${
          !isOptimisticUpload && !isUnavailable ? 'cursor-pointer' : ''
        }`}
      >
        <div
          className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${
            isOwn
              ? 'text-white'
              : 'text-blue-600 dark:text-blue-300'
          }`}
        >
          {uploadStatus === 'uploading' || uploadStatus === 'sending' || isOpening ? (
            <Loader2 className="w-5 h-5 animate-spin" />
          ) : uploadStatus === 'failed' ? (
            <AlertCircle className="w-5 h-5 text-rose-300" />
          ) : category === 'video' ? (
            <Play className="w-5 h-5 fill-current translate-x-[1px]" />
          ) : (
            renderFileCategoryIcon(fileName, mimeType)
          )}
        </div>

        <div
          className={`w-fit min-w-0 max-w-[190px] rounded-xl px-2.5 py-1.5 ${
            isOwn
              ? 'bg-black/15'
              : 'bg-blue-50/90 dark:bg-blue-950/45'
          }`}
        >
          <p className="text-xs font-semibold leading-snug truncate" title={fileName}>
            {fileName}
          </p>
          <div className="mt-0.5 flex items-center gap-1.5 text-[11px] opacity-85">
            <span className="px-1.5 py-0.5 rounded bg-black/15 text-[9px] font-bold uppercase tracking-wide">
              {badgeLabel}
            </span>
            <span className="truncate">
              {uploadStatus === 'sending'
                ? 'Sending…'
                : uploadStatus === 'uploading'
                  ? `Uploading ${uploadProgressPct}%`
                  : uploadStatus === 'failed'
                    ? 'Upload failed'
                    : isUnavailable
                      ? 'Unavailable — file expired'
                      : hasLocalCopy
                        ? `${sizeLabel} · Saved offline`
                        : sizeLabel}
            </span>
          </div>
        </div>
      </div>

      {(uploadStatus === 'uploading' || uploadStatus === 'sending') && (
        <div className="mt-2 h-1.5 w-full rounded-full bg-black/20 overflow-hidden" data-testid="attachment-upload-progress">
          <div
            className="h-full rounded-full bg-white/90 transition-[width] duration-150"
            style={{ width: `${Math.max(8, uploadProgressPct)}%` }}
          />
        </div>
      )}

      {uploadStatus === 'failed' && (
        <div className="mt-2 space-y-1.5" data-testid="attachment-upload-failed-overlay">
          <p className="text-[11px] opacity-90 line-clamp-2" data-testid="attachment-upload-error">
            {message.localUploadError || 'File upload failed.'}
          </p>
          <div className="flex items-center justify-end gap-1.5">
            {onDiscardFailedUpload && (
              <button
                type="button"
                onPointerDown={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation();
                  onDiscardFailedUpload(message.id);
                }}
                data-testid="attachment-bubble-discard-btn"
                className="px-2 py-1 rounded-lg bg-black/20 hover:bg-black/30 text-[11px] font-medium inline-flex items-center gap-1"
              >
                <Trash2 className="w-3 h-3" />
                <span>Remove</span>
              </button>
            )}
            {onRetryUpload && (
              <button
                type="button"
                onPointerDown={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation();
                  onRetryUpload(message.id);
                }}
                data-testid="attachment-bubble-retry-btn"
                className="px-2.5 py-1 rounded-lg bg-black/30 hover:bg-black/45 text-[11px] font-semibold inline-flex items-center gap-1"
              >
                <RotateCcw className="w-3 h-3" />
                <span>Retry</span>
              </button>
            )}
          </div>
        </div>
      )}

      {!isOptimisticUpload && !isUnavailable && (
        <div className="mt-2 flex items-center justify-end gap-1.5 flex-wrap">
          {onOpenLocalCopy && (
            <button
              type="button"
              disabled={isOpening}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => void handleOpenAttachment(event)}
              data-testid={`attachment-open-btn-${message.id}`}
              className={`px-2 py-1 rounded-lg text-[11px] font-medium inline-flex items-center gap-1 transition-colors ${
                isOwn
                  ? 'bg-black/20 hover:bg-black/30 text-white'
                  : 'bg-slate-200/80 hover:bg-slate-300/80 dark:bg-slate-700/80 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-100'
              }`}
            >
              <ExternalLink className="w-3 h-3" />
              <span>{category === 'video' ? 'Play' : 'Open'}</span>
            </button>
          )}
          {onSaveToDevice && (
            <button
              type="button"
              disabled={isSaving}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => void handleSaveToDevice(event)}
              data-testid={`attachment-save-btn-${message.id}`}
              className={`px-2 py-1 rounded-lg text-[11px] font-medium inline-flex items-center gap-1 transition-colors ${
                isOwn
                  ? 'bg-black/20 hover:bg-black/30 text-white'
                  : 'bg-slate-200/80 hover:bg-slate-300/80 dark:bg-slate-700/80 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-100'
              }`}
            >
              {isSaving ? (
                <Loader2 className="w-3 h-3 animate-spin" />
              ) : (
                <Download className="w-3 h-3" />
              )}
              <span>Save to device</span>
            </button>
          )}
        </div>
      )}

      {saveFeedback && (
        <p
          data-testid={`attachment-save-status-${message.id}`}
          className={`mt-1 text-[11px] font-medium ${isOwn ? 'text-white/90' : 'text-emerald-600 dark:text-emerald-400'}`}
        >
          {saveFeedback}
        </p>
      )}
      {actionError && (
        <p
          data-testid={`attachment-error-${message.id}`}
          className={`mt-1 text-[11px] font-medium ${isOwn ? 'text-rose-100' : 'text-rose-600 dark:text-rose-400'}`}
        >
          {actionError}
        </p>
      )}

      {footer}
      {renderViewerModal(viewerState, closeViewer, isSaving, onSaveToDevice ? () => {
        void handleSaveToDevice({ stopPropagation: () => undefined } as React.MouseEvent);
      } : undefined, saveFeedback)}
    </div>
  );
};

function renderViewerModal(
  viewerState: {
    objectUrl: string;
    mimeType: string;
    fileName: string;
    textPreview?: string | null;
  } | null,
  onClose: () => void,
  isSaving: boolean,
  onSave?: () => void,
  saveFeedback?: string | null
) {
  if (!viewerState || typeof document === 'undefined') return null;

  const isImage = viewerState.mimeType.startsWith('image/');
  const isVideo = viewerState.mimeType.startsWith('video/');
  const isAudio = viewerState.mimeType.startsWith('audio/');
  const isPdf = viewerState.mimeType === 'application/pdf';

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={viewerState.fileName}
      data-testid="attachment-viewer-modal"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      className="w3d-modal-backdrop fixed inset-0 z-[210] bg-slate-950/92 backdrop-blur-md flex flex-col items-center justify-center p-4"
    >
      <div className="w-full max-w-3xl flex items-center justify-between gap-3 mb-3 text-white">
        <span className="text-xs font-semibold truncate">{viewerState.fileName}</span>
        <div className="flex items-center gap-2 shrink-0">
          {onSave && (
            <button
              type="button"
              disabled={isSaving}
              onClick={onSave}
              data-testid="attachment-viewer-save-btn"
              className="px-3 py-1.5 rounded-full bg-white/15 hover:bg-white/25 text-white text-xs font-semibold inline-flex items-center gap-1.5 transition-colors"
            >
              {isSaving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
              <span>{saveFeedback ? 'Saved' : 'Save to device'}</span>
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            aria-label="Close attachment viewer"
            data-testid="attachment-viewer-close-btn"
            className="w-9 h-9 rounded-full bg-white/15 hover:bg-white/25 text-white flex items-center justify-center transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>
      </div>

      <div className="w-full max-w-3xl max-h-[82dvh] min-h-[200px] rounded-2xl overflow-hidden bg-slate-900/90 border border-white/10 flex items-center justify-center">
        {isImage ? (
          <img
            src={viewerState.objectUrl}
            alt={viewerState.fileName}
            className="max-w-full max-h-[82dvh] object-contain"
          />
        ) : isVideo ? (
          <video
            src={viewerState.objectUrl}
            controls
            autoPlay
            playsInline
            className="w-full max-h-[82dvh] object-contain bg-black"
          />
        ) : isAudio ? (
          <div className="p-8 w-full max-w-md flex flex-col items-center gap-4 text-white">
            <Music className="w-10 h-10 text-blue-300" />
            <audio src={viewerState.objectUrl} controls autoPlay className="w-full" />
          </div>
        ) : viewerState.textPreview !== null && viewerState.textPreview !== undefined ? (
          <pre className="w-full max-h-[80dvh] overflow-auto p-4 text-xs text-slate-100 font-mono whitespace-pre-wrap break-words">
            {viewerState.textPreview}
          </pre>
        ) : isPdf ? (
          <iframe
            src={viewerState.objectUrl}
            title={viewerState.fileName}
            className="w-full h-[78dvh] bg-white"
          />
        ) : (
          <div className="p-8 text-center text-white space-y-3">
            <FileText className="w-10 h-10 mx-auto text-blue-300" />
            <p className="text-sm font-semibold">{viewerState.fileName}</p>
            <p className="text-xs text-white/75">
              Saved privately inside Wayline. Tap Save to device to export to your Downloads folder.
            </p>
          </div>
        )}
      </div>
    </div>,
    document.body
  );
}
