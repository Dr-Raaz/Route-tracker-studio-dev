import React, { useEffect } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  FileArchive,
  FileSpreadsheet,
  FileText,
  Film,
  Loader2,
  Music,
  Plus,
  Send,
  Trash2,
  X,
} from 'lucide-react';
import { useAndroidBackHandler } from '../../utils/androidBackNavigation';
import {
  formatAttachmentBadgeLabel,
  formatFileSize,
  type AttachmentCandidate,
} from '../../services/chat/attachmentLogic';

export interface AttachmentPreviewModalProps {
  open: boolean;
  items: readonly AttachmentCandidate[];
  rejectedReasons?: readonly string[];
  isSubmitting?: boolean;
  onRemoveItem: (id: string) => void;
  onAddMore?: () => void;
  onCancel: () => void;
  onSend: () => void;
}

function renderDocumentIcon(candidate: AttachmentCandidate) {
  if (candidate.category === 'audio') return <Music className="w-5 h-5" />;
  if (['zip', 'rar', '7z', 'tar', 'gz'].includes(candidate.extension)) {
    return <FileArchive className="w-5 h-5" />;
  }
  if (['xls', 'xlsx', 'csv', 'ods'].includes(candidate.extension)) {
    return <FileSpreadsheet className="w-5 h-5" />;
  }
  return <FileText className="w-5 h-5" />;
}

export const AttachmentPreviewModal: React.FC<AttachmentPreviewModalProps> = ({
  open,
  items,
  rejectedReasons = [],
  isSubmitting = false,
  onRemoveItem,
  onAddMore,
  onCancel,
  onSend,
}) => {
  useAndroidBackHandler(() => {
    if (!open) return false;
    if (!isSubmitting) onCancel();
    return true;
  }, open, 240);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !isSubmitting) {
        onCancel();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [open, isSubmitting, onCancel]);

  if (!open) return null;

  const totalBytes = items.reduce((sum, item) => sum + item.sizeBytes, 0);
  const count = items.length;
  const sendLabel = count <= 1 ? 'Send' : `Send (${count})`;

  const modalContent = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Preview attachments"
      data-testid="attachment-preview-modal"
      onClick={(event) => {
        if (event.target === event.currentTarget && !isSubmitting) {
          onCancel();
        }
      }}
      className="w3d-modal-backdrop fixed inset-0 z-[160] bg-slate-950/65 backdrop-blur-md flex items-end sm:items-center justify-center p-2 sm:p-4"
    >
      <div className="w3d-card w-full max-w-xl max-h-[88dvh] rounded-3xl bg-white/95 dark:bg-slate-900/95 backdrop-blur-2xl border border-white/80 dark:border-white/10 shadow-2xl flex flex-col overflow-hidden">
        <div className="w3d-divider-bottom px-4 py-3 border-b border-slate-200/80 dark:border-white/10 flex items-center justify-between gap-3 shrink-0">
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-slate-900 dark:text-white truncate">
              {count === 1 ? 'Send attachment' : `Send ${count} attachments`}
            </h3>
            <p className="w3d-muted text-[11px] text-slate-500 dark:text-slate-400">
              {count > 0 ? `Total size: ${formatFileSize(totalBytes)}` : 'No valid files selected'}
            </p>
          </div>
          <button
            type="button"
            disabled={isSubmitting}
            onClick={onCancel}
            aria-label="Close attachment preview"
            className="w3d-btn-ghost w-8 h-8 rounded-full flex items-center justify-center text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto p-3.5 space-y-3">
          {rejectedReasons.length > 0 && (
            <div
              role="alert"
              data-testid="attachment-preview-warnings"
              className="w3d-status-warning p-3 rounded-2xl bg-amber-50/90 dark:bg-amber-950/50 border border-amber-200/80 dark:border-amber-800/60 text-xs text-amber-950 dark:text-amber-100 flex items-start gap-2.5"
            >
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
              <div className="space-y-1 min-w-0">
                <p className="font-semibold">Some files were skipped</p>
                <ul className="space-y-0.5 list-disc pl-4">
                  {rejectedReasons.map((reason, idx) => (
                    <li key={idx} className="break-words">{reason}</li>
                  ))}
                </ul>
              </div>
            </div>
          )}

          {count === 0 ? (
            <div className="py-10 text-center space-y-2">
              <p className="text-sm font-medium text-slate-700 dark:text-slate-200">
                No files ready to send
              </p>
              <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400">
                Add a photo, video, or supported document under 25 MB.
              </p>
            </div>
          ) : (
            <ul className="space-y-2.5" data-testid="attachment-preview-list">
              {items.map((item) => {
                const badgeLabel = formatAttachmentBadgeLabel(item.fileName, item.mimeType);
                const sizeLabel = formatFileSize(item.sizeBytes);

                if (item.category === 'image') {
                  return (
                    <li
                      key={item.id}
                      data-testid={`preview-item-${item.id}`}
                      className="w3d-row-card rounded-2xl bg-slate-50 dark:bg-slate-800/75 border border-slate-200/80 dark:border-white/10 overflow-hidden"
                    >
                      <div className="relative bg-slate-950/90 max-h-64 flex items-center justify-center overflow-hidden">
                        {item.previewUrl ? (
                          <img
                            src={item.previewUrl}
                            alt={item.fileName}
                            data-testid={`preview-image-${item.id}`}
                            className="w-full max-h-64 object-contain"
                          />
                        ) : (
                          <div className="py-10 text-xs text-white/75">Image preview</div>
                        )}
                        <button
                          type="button"
                          disabled={isSubmitting}
                          onClick={() => onRemoveItem(item.id)}
                          aria-label={`Remove ${item.fileName}`}
                          data-testid={`preview-remove-${item.id}`}
                          className="absolute top-2 right-2 w-8 h-8 rounded-full bg-slate-950/70 hover:bg-slate-950/90 text-white flex items-center justify-center transition-colors"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                      <div className="px-3 py-2 flex items-center justify-between gap-2 text-xs">
                        <span className="font-medium text-slate-900 dark:text-white truncate">
                          {item.fileName}
                        </span>
                        <span className="w3d-muted text-slate-500 dark:text-slate-400 shrink-0">
                          {badgeLabel} · {sizeLabel}
                        </span>
                      </div>
                    </li>
                  );
                }

                if (item.category === 'video') {
                  return (
                    <li
                      key={item.id}
                      data-testid={`preview-item-${item.id}`}
                      className="w3d-row-card rounded-2xl bg-slate-50 dark:bg-slate-800/75 border border-slate-200/80 dark:border-white/10 overflow-hidden"
                    >
                      <div className="relative bg-slate-950 max-h-60 flex items-center justify-center overflow-hidden">
                        {item.previewUrl ? (
                          <video
                            src={item.previewUrl}
                            controls
                            muted
                            playsInline
                            preload="metadata"
                            data-testid={`preview-video-${item.id}`}
                            className="w-full max-h-60 object-contain"
                          />
                        ) : (
                          <div className="py-10 flex items-center gap-2 text-xs text-white/80">
                            <Film className="w-4 h-4" />
                            <span>Video file</span>
                          </div>
                        )}
                        <button
                          type="button"
                          disabled={isSubmitting}
                          onClick={() => onRemoveItem(item.id)}
                          aria-label={`Remove ${item.fileName}`}
                          data-testid={`preview-remove-${item.id}`}
                          className="absolute top-2 right-2 w-8 h-8 rounded-full bg-slate-950/70 hover:bg-slate-950/90 text-white flex items-center justify-center transition-colors"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                      <div className="px-3 py-2 flex items-center justify-between gap-2 text-xs">
                        <span className="font-medium text-slate-900 dark:text-white truncate">
                          {item.fileName}
                        </span>
                        <span className="w3d-muted text-slate-500 dark:text-slate-400 shrink-0">
                          {badgeLabel} · {sizeLabel}
                        </span>
                      </div>
                    </li>
                  );
                }

                return (
                  <li
                    key={item.id}
                    data-testid={`preview-item-${item.id}`}
                    data-attachment-kind="document"
                    className="w3d-row-card p-3 rounded-2xl bg-slate-50 dark:bg-slate-800/75 border border-slate-200/80 dark:border-white/10 flex items-center gap-3"
                  >
                    <div className="w3d-icon-badge w-10 h-10 rounded-xl bg-blue-100 dark:bg-blue-950/70 text-blue-600 dark:text-blue-300 flex items-center justify-center shrink-0">
                      {renderDocumentIcon(item)}
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="text-xs font-semibold text-slate-900 dark:text-white truncate">
                        {item.fileName}
                      </p>
                      <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
                        <span className="w3d-badge-neutral px-1.5 py-0.5 rounded bg-slate-200/80 dark:bg-slate-700 text-[10px] font-bold uppercase">
                          {badgeLabel}
                        </span>
                        <span className="w3d-muted">{sizeLabel}</span>
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={isSubmitting}
                      onClick={() => onRemoveItem(item.id)}
                      aria-label={`Remove ${item.fileName}`}
                      data-testid={`preview-remove-${item.id}`}
                      className="w3d-btn-ghost w-8 h-8 rounded-full flex items-center justify-center text-slate-500 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40 shrink-0 transition-colors"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="w3d-divider-top px-4 py-3 pb-[calc(12px+env(safe-area-inset-bottom,0px))] sm:pb-3 border-t border-slate-200/80 dark:border-white/10 flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={isSubmitting}
              onClick={onCancel}
              data-testid="attachment-preview-cancel-btn"
              className="w3d-btn-secondary min-h-[40px] px-4 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 transition-colors disabled:opacity-50"
            >
              Cancel
            </button>
            {onAddMore && (
              <button
                type="button"
                disabled={isSubmitting}
                onClick={onAddMore}
                data-testid="attachment-preview-add-btn"
                className="w3d-btn-secondary min-h-[40px] px-3 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 inline-flex items-center gap-1 transition-colors disabled:opacity-50"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add</span>
              </button>
            )}
          </div>

          <button
            type="button"
            disabled={count === 0 || isSubmitting}
            onClick={onSend}
            data-testid="attachment-preview-send-btn"
            className="w3d-btn-primary min-h-[40px] px-5 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed text-white text-xs font-semibold inline-flex items-center gap-1.5 transition-colors shadow-sm"
          >
            {isSubmitting ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Send className="w-3.5 h-3.5" />
            )}
            <span>{sendLabel}</span>
          </button>
        </div>
      </div>
    </div>
  );

  if (typeof document !== 'undefined') {
    return createPortal(modalContent, document.body);
  }
  return modalContent;
};
