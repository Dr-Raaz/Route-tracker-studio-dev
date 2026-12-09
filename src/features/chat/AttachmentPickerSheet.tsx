import React, { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { Camera, FileUp, Image as ImageIcon, X } from 'lucide-react';
import { useAndroidBackHandler } from '../../utils/androidBackNavigation';

export interface AttachmentPickerSheetProps {
  open: boolean;
  busy?: boolean;
  onClose: () => void;
  onSelectGallery: () => void;
  onSelectCamera: () => void;
  onSelectFiles: () => void;
}

export const AttachmentPickerSheet: React.FC<AttachmentPickerSheetProps> = ({
  open,
  busy = false,
  onClose,
  onSelectGallery,
  onSelectCamera,
  onSelectFiles,
}) => {
  useAndroidBackHandler(() => {
    if (!open) return false;
    if (!busy) onClose();
    return true;
  }, open, 250);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) {
        onClose();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [open, busy, onClose]);

  if (!open) return null;

  const sheetContent = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Send attachment"
      data-testid="attachment-picker-sheet"
      onClick={(event) => {
        if (event.target === event.currentTarget && !busy) {
          onClose();
        }
      }}
      className="w3d-modal-backdrop fixed inset-0 z-[150] bg-slate-950/45 backdrop-blur-sm flex items-end sm:items-center justify-center p-2 sm:p-4"
    >
      <div className="w3d-card w-full max-w-md rounded-3xl bg-white/94 dark:bg-slate-900/95 backdrop-blur-2xl border border-white/80 dark:border-white/10 shadow-2xl p-4 pb-[calc(16px+env(safe-area-inset-bottom,0px))] sm:pb-4 space-y-3">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
              Attach media or files
            </h3>
            <p className="w3d-muted text-[11px] text-slate-500 dark:text-slate-400">
              Original quality · Up to 25 MB per file
            </p>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            aria-label="Close attachment options"
            data-testid="attachment-picker-close-btn"
            className="w3d-btn-ghost w-8 h-8 rounded-full flex items-center justify-center text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="space-y-2">
          <button
            type="button"
            disabled={busy}
            onClick={onSelectGallery}
            data-testid="attachment-option-gallery"
            className="w3d-row-card w-full p-3 rounded-2xl bg-slate-50/90 dark:bg-slate-800/75 hover:bg-blue-50/80 dark:hover:bg-slate-800 border border-slate-200/80 dark:border-white/10 flex items-center gap-3 text-left transition-colors disabled:opacity-50"
          >
            <div className="w3d-icon-badge w-10 h-10 rounded-xl bg-blue-100 dark:bg-blue-950/70 text-blue-600 dark:text-blue-300 flex items-center justify-center shrink-0">
              <ImageIcon className="w-5 h-5" />
            </div>
            <div className="min-w-0 flex-1">
              <p className="text-sm font-semibold text-slate-900 dark:text-white">Gallery</p>
              <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400">
                Select photos and videos in original quality
              </p>
            </div>
          </button>

          <button
            type="button"
            disabled={busy}
            onClick={onSelectCamera}
            data-testid="attachment-option-camera"
            className="w3d-row-card w-full p-3 rounded-2xl bg-slate-50/90 dark:bg-slate-800/75 hover:bg-emerald-50/80 dark:hover:bg-slate-800 border border-slate-200/80 dark:border-white/10 flex items-center gap-3 text-left transition-colors disabled:opacity-50"
          >
            <div className="w3d-icon-badge w-10 h-10 rounded-xl bg-emerald-100 dark:bg-emerald-950/70 text-emerald-600 dark:text-emerald-300 flex items-center justify-center shrink-0">
              <Camera className="w-5 h-5" />
            </div>
            <div className="min-w-0 flex-1">
              <p className="text-sm font-semibold text-slate-900 dark:text-white">Camera</p>
              <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400">
                Take a photo and review before sending
              </p>
            </div>
          </button>

          <button
            type="button"
            disabled={busy}
            onClick={onSelectFiles}
            data-testid="attachment-option-files"
            className="w3d-row-card w-full p-3 rounded-2xl bg-slate-50/90 dark:bg-slate-800/75 hover:bg-indigo-50/80 dark:hover:bg-slate-800 border border-slate-200/80 dark:border-white/10 flex items-center gap-3 text-left transition-colors disabled:opacity-50"
          >
            <div className="w3d-icon-badge w-10 h-10 rounded-xl bg-indigo-100 dark:bg-indigo-950/70 text-indigo-600 dark:text-indigo-300 flex items-center justify-center shrink-0">
              <FileUp className="w-5 h-5" />
            </div>
            <div className="min-w-0 flex-1">
              <p className="text-sm font-semibold text-slate-900 dark:text-white">
                Upload files from device
              </p>
              <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400">
                PDFs, documents, audio, spreadsheets, and archives
              </p>
            </div>
          </button>
        </div>
      </div>
    </div>
  );

  if (typeof document !== 'undefined') {
    return createPortal(sheetContent, document.body);
  }
  return sheetContent;
};
