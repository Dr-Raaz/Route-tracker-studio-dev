import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Copy, Plus, Reply, Search, Trash2, X } from 'lucide-react';
import type { ChatMessage } from '../../services/chat/chatService';
import {
  computeReactionOverlayPosition,
  QUICK_REACTION_EMOJIS,
  searchEmojiCatalog,
  type OverlayClampingOutput,
} from '../../services/chat/messageReactionsLogic';

export interface MessageReactionOverlayProps {
  message: ChatMessage;
  isOwn: boolean;
  isOpen: boolean;
  canCopy: boolean;
  bubbleElement: HTMLElement | null;
  rowElement?: HTMLElement | null;
  containerElement: HTMLElement | null;
  safeTopElement?: HTMLElement | null;
  safeBannerElement?: HTMLElement | null;
  onSelectEmoji: (messageId: string, emoji: string) => void;
  onReply: (message: ChatMessage) => void;
  onCopy: (message: ChatMessage) => void;
  onDelete: (messageId: string, forBoth: boolean) => void;
  onClose: () => void;
}

export const MessageReactionOverlay: React.FC<MessageReactionOverlayProps> = ({
  message,
  isOwn,
  isOpen,
  canCopy,
  bubbleElement,
  rowElement = null,
  containerElement,
  safeTopElement = null,
  safeBannerElement = null,
  onSelectEmoji,
  onReply,
  onCopy,
  onDelete,
  onClose,
}) => {
  const [isFullPickerOpen, setIsFullPickerOpen] = useState(false);
  const [emojiSearch, setEmojiSearch] = useState('');
  const [coords, setCoords] = useState<OverlayClampingOutput | null>(null);
  const overlayRef = useRef<HTMLDivElement | null>(null);

  const selectedEmojiSet = useMemo(() => {
    const set = new Set<string>();
    for (const item of message.reactions ?? []) {
      if (item.reactedByMe) set.add(item.emoji);
    }
    return set;
  }, [message.reactions]);

  const filteredCatalog = useMemo(() => searchEmojiCatalog(emojiSearch), [emojiSearch]);

  useLayoutEffect(() => {
    if (!isOpen) {
      setIsFullPickerOpen(false);
      setEmojiSearch('');
      setCoords(null);
      return;
    }

    const updatePosition = () => {
      if (!bubbleElement || typeof window === 'undefined') return;
      const rawBubbleRect = bubbleElement.getBoundingClientRect();
      const rowBottom = rowElement?.getBoundingClientRect().bottom ?? rawBubbleRect.bottom;
      const bubbleRect = {
        top: rawBubbleRect.top,
        bottom: Math.max(rawBubbleRect.bottom, rowBottom),
        left: rawBubbleRect.left,
        right: rawBubbleRect.right,
      };
      const rawBounds = containerElement
        ? containerElement.getBoundingClientRect()
        : { top: 0, bottom: window.innerHeight, left: 0, right: window.innerWidth };

      const boundsRect = {
        top: Math.max(0, rawBounds.top),
        bottom: Math.min(window.innerHeight, rawBounds.bottom),
        left: Math.max(0, rawBounds.left),
        right: Math.min(window.innerWidth, rawBounds.right),
      };

      const headerBottom = safeTopElement?.getBoundingClientRect().bottom ?? boundsRect.top;
      const bannerBottom = safeBannerElement?.getBoundingClientRect().bottom ?? boundsRect.top;
      const safeTopY = Math.max(boundsRect.top, headerBottom, bannerBottom);
      const safeTopOffsetPx = Math.max(0, safeTopY - boundsRect.top);

      const measuredRect = overlayRef.current?.getBoundingClientRect();
      const overlayWidth = measuredRect && measuredRect.width > 0 ? measuredRect.width : isFullPickerOpen ? 312 : 284;
      const overlayHeight = measuredRect && measuredRect.height > 0 ? measuredRect.height : isFullPickerOpen ? 320 : 94;

      setCoords(
        computeReactionOverlayPosition({
          bubbleRect,
          boundsRect,
          safeTopOffsetPx,
          overlayWidth,
          overlayHeight,
          align: isOwn ? 'right' : 'left',
          edgePadding: 8,
          bubbleGap: 8,
        })
      );
    };

    updatePosition();
    const raf = requestAnimationFrame(updatePosition);
    const scroller = containerElement;
    window.addEventListener('resize', updatePosition);
    scroller?.addEventListener('scroll', updatePosition, { passive: true });
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('resize', updatePosition);
      scroller?.removeEventListener('scroll', updatePosition);
    };
  }, [
    isOpen,
    isFullPickerOpen,
    emojiSearch,
    isOwn,
    bubbleElement,
    rowElement,
    containerElement,
    safeTopElement,
    safeBannerElement,
  ]);

  const actionMenuContent = (
    <div
      className="w3d-popover flex flex-wrap items-center gap-1 p-1 rounded-xl bg-white/95 dark:bg-slate-900/95 backdrop-blur-2xl border border-slate-200/85 dark:border-slate-700/85 shadow-lg"
      data-testid="message-actions"
    >
      <button
        type="button"
        tabIndex={isOpen ? 0 : -1}
        onClick={() => onReply(message)}
        className="w3d-menu-item px-2.5 py-1.5 rounded-lg text-[11px] flex items-center gap-1 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap"
      >
        <Reply className="w-3.5 h-3.5" />
        Reply
      </button>
      {canCopy && (
        <button
          type="button"
          tabIndex={isOpen ? 0 : -1}
          onClick={() => onCopy(message)}
          className="w3d-menu-item px-2.5 py-1.5 rounded-lg text-[11px] flex items-center gap-1 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap"
          data-testid={`copy-message-${message.id}`}
        >
          <Copy className="w-3.5 h-3.5" />
          Copy
        </button>
      )}
      <button
        type="button"
        tabIndex={isOpen ? 0 : -1}
        onClick={() => {
          onClose();
          onDelete(message.id, false);
        }}
        className="w3d-menu-item px-2.5 py-1.5 rounded-lg text-[11px] flex items-center gap-1 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap"
      >
        <Trash2 className="w-3.5 h-3.5" />
        For me
      </button>
      <button
        type="button"
        tabIndex={isOpen ? 0 : -1}
        onClick={() => {
          onClose();
          onDelete(message.id, true);
        }}
        className="w3d-menu-item w3d-menu-item-danger px-2.5 py-1.5 rounded-lg text-[11px] flex items-center gap-1 text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40 whitespace-nowrap"
      >
        <Trash2 className="w-3.5 h-3.5" />
        For both
      </button>
    </div>
  );

  // In SSR (`typeof document === 'undefined'`), keep a zero-footprint hidden action node so static
  // markup tests remain intact. In the live browser, mount nothing while closed for zero DOM overhead.
  if (!isOpen) {
    if (typeof document === 'undefined') {
      return (
        <div
          aria-hidden="true"
          className="fixed left-0 top-0 -z-10 invisible opacity-0 pointer-events-none"
        >
          {actionMenuContent}
        </div>
      );
    }
    return null;
  }

  return createPortal(
    <div
      ref={overlayRef}
      role="dialog"
      aria-label="Message reactions and actions"
      data-testid="message-overlay"
      onPointerDown={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.preventDefault()}
      style={{
        position: 'fixed',
        left: `${coords?.left ?? 8}px`,
        top: `${coords?.top ?? 80}px`,
        visibility: coords ? 'visible' : 'hidden',
      }}
      className={`z-[180] flex flex-col gap-1.5 max-w-[calc(100vw-16px)] ${
        isOwn ? 'items-end' : 'items-start'
      }`}
    >
      {/* Compact quick emoji reaction bar positioned above action menu and bubble */}
      <div
        data-testid="reaction-quick-bar"
        className="w3d-popover flex items-center gap-0.5 sm:gap-1 px-1.5 py-1 rounded-2xl bg-white/95 dark:bg-slate-900/95 backdrop-blur-2xl border border-slate-200/85 dark:border-slate-700/85 shadow-xl"
      >
        {QUICK_REACTION_EMOJIS.map((emoji) => {
          const isSelected = selectedEmojiSet.has(emoji);
          return (
            <button
              key={emoji}
              type="button"
              aria-label={`React with ${emoji}`}
              aria-pressed={isSelected}
              data-testid={`quick-reaction-${emoji}`}
              onClick={() => {
                onSelectEmoji(message.id, emoji);
                onClose();
              }}
              className={`w-9 h-9 rounded-xl flex items-center justify-center text-lg leading-none transition-transform hover:scale-110 active:scale-95 ${
                isSelected
                  ? 'w3d-reaction-chip-active bg-blue-600/15 dark:bg-blue-400/20 ring-1 ring-blue-500/60'
                  : 'hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              {emoji}
            </button>
          );
        })}

        <button
          type="button"
          aria-label={isFullPickerOpen ? 'Close emoji picker' : 'More emoji reactions'}
          aria-expanded={isFullPickerOpen}
          data-testid="reaction-more-btn"
          onClick={() => setIsFullPickerOpen((open) => !open)}
          className="w3d-menu-item w-9 h-9 rounded-xl flex items-center justify-center text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
        >
          {isFullPickerOpen ? <X className="w-4 h-4" /> : <Plus className="w-4 h-4" />}
        </button>
      </div>

      {isFullPickerOpen ? (
        <div
          data-testid="reaction-full-emoji-picker"
          className="w3d-popover w-[min(312px,calc(100vw-16px))] rounded-2xl bg-white/95 dark:bg-slate-900/95 backdrop-blur-2xl border border-slate-200/85 dark:border-slate-700/85 shadow-2xl p-2 space-y-2"
        >
          <div className="relative">
            <Search
              className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
              aria-hidden="true"
            />
            <input
              type="search"
              value={emojiSearch}
              onChange={(event) => setEmojiSearch(event.target.value)}
              placeholder="Search emoji..."
              aria-label="Search emojis"
              data-testid="reaction-emoji-search"
              className="w3d-input w-full pl-8 pr-2.5 py-1.5 rounded-xl bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500/40"
            />
          </div>

          {filteredCatalog.length === 0 ? (
            <p className="w3d-muted py-5 text-center text-xs text-slate-500 dark:text-slate-400">
              No matching emojis
            </p>
          ) : (
            <div
              className="grid grid-cols-7 gap-1 overflow-y-auto pr-0.5"
              style={{ maxHeight: `${Math.min(220, coords?.maxPickerHeight ?? 200)}px` }}
            >
              {filteredCatalog.map((entry) => {
                const isSelected = selectedEmojiSet.has(entry.emoji);
                return (
                  <button
                    key={entry.emoji}
                    type="button"
                    aria-label={`React with ${entry.label} ${entry.emoji}`}
                    aria-pressed={isSelected}
                    data-testid={`picker-reaction-${entry.emoji}`}
                    onClick={() => {
                      onSelectEmoji(message.id, entry.emoji);
                      onClose();
                    }}
                    className={`h-9 rounded-lg flex items-center justify-center text-lg leading-none transition-transform hover:scale-110 active:scale-95 ${
                      isSelected
                        ? 'w3d-reaction-chip-active bg-blue-600/15 dark:bg-blue-400/20 ring-1 ring-blue-500/60'
                        : 'hover:bg-slate-100 dark:hover:bg-slate-800'
                    }`}
                  >
                    {entry.emoji}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        actionMenuContent
      )}
    </div>,
    document.body
  );
};
