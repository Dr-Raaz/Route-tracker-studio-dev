import React from 'react';
import type { MessageReactionSummary } from '../../services/chat/messageReactionsLogic';

export interface MessageReactionCountersProps {
  messageId: string;
  reactions?: readonly MessageReactionSummary[];
  isOwn: boolean;
  disabled?: boolean;
  onToggleReaction?: (messageId: string, emoji: string) => Promise<void> | void;
}

export const MessageReactionCounters: React.FC<MessageReactionCountersProps> = ({
  messageId,
  reactions,
  isOwn,
  disabled = false,
  onToggleReaction,
}) => {
  if (!reactions || reactions.length === 0) {
    return null;
  }

  return (
    <div
      data-testid={`message-reactions-${messageId}`}
      className={`mt-1 flex flex-wrap items-center gap-1 max-w-[82%] sm:max-w-[75%] ${
        isOwn ? 'justify-end' : 'justify-start'
      }`}
    >
      {reactions.map((item) => {
        const active = item.reactedByMe;
        return (
          <button
            key={item.emoji}
            type="button"
            disabled={disabled || !onToggleReaction}
            aria-pressed={active}
            aria-label={`${item.emoji} ${item.count}${active ? ', reacted by you' : ''}`}
            data-testid={`message-reaction-chip-${messageId}-${item.emoji}`}
            data-reacted-by-me={active ? 'true' : 'false'}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              void onToggleReaction?.(messageId, item.emoji);
            }}
            className={`min-h-[26px] px-2 py-0.5 rounded-full text-xs inline-flex items-center gap-1 border transition-transform active:scale-95 tabular-nums ${
              active
                ? 'w3d-reaction-chip-active bg-blue-600/15 dark:bg-blue-400/20 border-blue-500/60 dark:border-blue-400/60 text-blue-700 dark:text-blue-200 font-semibold shadow-sm'
                : 'w3d-reaction-chip bg-white/85 dark:bg-slate-800/85 border-slate-200/85 dark:border-slate-700/85 text-slate-700 dark:text-slate-200 font-medium hover:bg-white dark:hover:bg-slate-800'
            }`}
          >
            <span aria-hidden="true" className="text-[13px] leading-none">
              {item.emoji}
            </span>
            <span className="text-[11px] leading-none tabular-nums">{item.count}</span>
          </button>
        );
      })}
    </div>
  );
};
