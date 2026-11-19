import React, { useEffect, useId, useRef, useState } from 'react';
import { ArrowLeft, Loader2, MapPin, MessageCircle, Send, ShieldCheck, X } from 'lucide-react';
import {
  MESSAGE_MAX_LENGTH,
  type ChatMessage,
  type ConversationListItem,
} from '../../services/chat/chatService';
import { formatDateShort } from '../../utils/format';

export interface ConversationScreenProps {
  conversation?: ConversationListItem | null;
  currentUserId?: string | null;
  messages?: readonly ChatMessage[];
  isLoadingMessages?: boolean;
  isLoadingOlder?: boolean;
  hasMoreMessages?: boolean;
  isSending?: boolean;
  error?: string | null;
  onLoadOlder?: () => Promise<void>;
  onSendMessage?: (body: string) => Promise<boolean>;
  onClearError?: () => void;
  onBack?: () => void;
}

function formatMessageTime(isoTimestamp: string): string {
  const parsed = Date.parse(isoTimestamp);
  if (!Number.isFinite(parsed)) return '';
  return new Intl.DateTimeFormat(undefined, {
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(parsed));
}

function formatMessageTimestampLabel(isoTimestamp: string): string {
  const parsed = Date.parse(isoTimestamp);
  if (!Number.isFinite(parsed)) return '';
  const datePart = formatDateShort(parsed);
  const timePart = formatMessageTime(isoTimestamp);
  return `${datePart}, ${timePart}`;
}

export const ConversationScreen: React.FC<ConversationScreenProps> = ({
  conversation = null,
  currentUserId = null,
  messages = [],
  isLoadingMessages = false,
  isLoadingOlder = false,
  hasMoreMessages = false,
  isSending = false,
  error = null,
  onLoadOlder,
  onSendMessage,
  onClearError,
  onBack,
}) => {
  const [draft, setDraft] = useState('');
  const inputId = useId();
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const lastConversationIdRef = useRef<string | null>(null);
  const lastTailMessageIdRef = useRef<string | null>(null);

  const conversationId = conversation?.conversationId ?? null;
  const tailMessageId = messages.length > 0 ? messages[messages.length - 1].id : null;

  useEffect(() => {
    setDraft('');
  }, [conversationId]);

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;

    const switchedConversation = lastConversationIdRef.current !== conversationId;
    const appendedNewTail =
      tailMessageId !== null && lastTailMessageIdRef.current !== tailMessageId;

    if (switchedConversation || appendedNewTail) {
      container.scrollTop = container.scrollHeight;
    }

    lastConversationIdRef.current = conversationId;
    lastTailMessageIdRef.current = tailMessageId;
  }, [conversationId, tailMessageId, messages.length]);

  const canCompose =
    Boolean(conversation) && Boolean(conversation?.isFriend) && Boolean(onSendMessage) && !isSending;

  const trimmedLength = draft.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '').length;
  const canSubmit = canCompose && trimmedLength > 0 && trimmedLength <= MESSAGE_MAX_LENGTH;

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSubmit || !onSendMessage) return;

    const ok = await onSendMessage(draft);
    if (ok) {
      setDraft('');
    }
  };

  const peerTitle = conversation
    ? conversation.peerDisplayName || `@${conversation.peerUsername}`
    : 'Conversation';

  const conversationPanel = (
    <section
      className="min-h-[360px] h-full rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 flex flex-col overflow-hidden"
      aria-label="Conversation"
      data-testid="conversation-panel"
    >
      <div className="min-h-[68px] px-4 sm:px-5 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-10 h-10 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-300 flex items-center justify-center shrink-0">
            <MessageCircle className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 min-w-0">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white truncate">
                {peerTitle}
              </h2>
              {conversation && !conversation.isFriend && (
                <span className="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 text-[11px] font-medium text-slate-600 dark:text-slate-300 shrink-0">
                  Read-only
                </span>
              )}
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
              {conversation
                ? `@${conversation.peerUsername}${conversation.isFriend ? '' : ' · No longer friends'}`
                : 'Choose a friend or conversation to begin'}
            </p>
          </div>
        </div>
        <button
          type="button"
          disabled
          title="Location sharing requests will be available in a future update"
          className="min-h-[40px] px-3 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400 text-xs font-medium flex items-center gap-2 opacity-60 cursor-not-allowed shrink-0"
        >
          <MapPin className="w-4 h-4" />
          <span className="hidden sm:inline">Request location</span>
        </button>
      </div>

      {error && (
        <div
          role="alert"
          className="mx-4 mt-3 p-3 rounded-xl bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-800 text-xs text-rose-900 dark:text-rose-100 flex items-center justify-between gap-2 shrink-0"
          data-testid="conversation-error"
        >
          <span>{error}</span>
          {onClearError && (
            <button
              type="button"
              onClick={onClearError}
              aria-label="Dismiss error"
              className="p-1 rounded-lg hover:bg-black/5 dark:hover:bg-white/10 transition-colors shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      )}

      {conversation && !conversation.isFriend && (
        <div
          role="status"
          className="mx-4 mt-3 p-3 rounded-xl bg-slate-100 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700 text-xs text-slate-700 dark:text-slate-300 shrink-0"
          data-testid="conversation-readonly-notice"
        >
          You are no longer friends with @{conversation.peerUsername}. Earlier messages remain readable, and sending new messages is disabled.
        </div>
      )}

      <div
        ref={scrollContainerRef}
        className="flex-1 min-h-[200px] overflow-y-auto p-4 sm:p-5 flex flex-col gap-3"
        data-testid="conversation-messages-scroll"
      >
        {!conversation ? (
          <div className="flex-1 flex items-center justify-center p-6 text-center">
            <div className="max-w-xs">
              <div className="w-11 h-11 rounded-2xl bg-blue-50 dark:bg-blue-950/60 text-blue-600 dark:text-blue-400 flex items-center justify-center mx-auto">
                <MessageCircle className="w-5 h-5" />
              </div>
              <p className="mt-3 text-sm font-medium text-slate-800 dark:text-slate-100">
                No conversation selected
              </p>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                Select an existing conversation or start chatting with a friend.
              </p>
            </div>
          </div>
        ) : isLoadingMessages && messages.length === 0 ? (
          <div
            className="flex-1 flex items-center justify-center gap-2 text-xs text-slate-500 dark:text-slate-400"
            data-testid="conversation-loading"
          >
            <Loader2 className="w-4 h-4 animate-spin text-blue-600 dark:text-blue-400" />
            <span>Loading messages…</span>
          </div>
        ) : (
          <>
            {hasMoreMessages && onLoadOlder && (
              <div className="flex justify-center pb-1">
                <button
                  type="button"
                  disabled={isLoadingOlder}
                  onClick={() => void onLoadOlder()}
                  className="min-h-[36px] px-3.5 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 disabled:opacity-50 text-xs font-medium text-slate-700 dark:text-slate-200 transition-colors flex items-center gap-2"
                  data-testid="load-older-messages-btn"
                >
                  {isLoadingOlder && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>{isLoadingOlder ? 'Loading older…' : 'Load older messages'}</span>
                </button>
              </div>
            )}

            {messages.length === 0 ? (
              <div className="flex-1 flex items-center justify-center p-6 text-center" data-testid="conversation-empty-thread">
                <div className="max-w-xs">
                  <p className="text-sm font-medium text-slate-800 dark:text-slate-100">
                    No messages yet
                  </p>
                  <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                    {conversation.isFriend
                      ? `Send a message below to start chatting with @${conversation.peerUsername}.`
                      : `There are no saved messages in this conversation with @${conversation.peerUsername}.`}
                  </p>
                </div>
              </div>
            ) : (
              <ul className="space-y-2.5" data-testid="conversation-messages-list">
                {messages.map((message) => {
                  const isOwn = currentUserId !== null && message.senderId === currentUserId;
                  return (
                    <li
                      key={message.id}
                      className={`flex flex-col ${isOwn ? 'items-end' : 'items-start'}`}
                      data-testid={isOwn ? 'message-bubble-own' : 'message-bubble-peer'}
                    >
                      <div
                        className={`max-w-[82%] sm:max-w-[75%] rounded-2xl px-3.5 py-2.5 text-sm whitespace-pre-wrap break-words ${
                          isOwn
                            ? 'bg-blue-600 text-white rounded-br-md'
                            : 'bg-slate-100 dark:bg-slate-800 text-slate-900 dark:text-slate-100 rounded-bl-md'
                        }`}
                      >
                        {message.body}
                      </div>
                      <time
                        dateTime={message.createdAt}
                        title={formatMessageTimestampLabel(message.createdAt)}
                        className="mt-1 px-1 text-[11px] text-slate-400 dark:text-slate-500"
                      >
                        {formatMessageTime(message.createdAt)}
                      </time>
                    </li>
                  );
                })}
              </ul>
            )}
          </>
        )}
      </div>

      <div className="p-3 sm:p-4 border-t border-slate-100 dark:border-slate-800 space-y-3 shrink-0">
        <div
          role="status"
          className="flex items-start gap-2 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400"
        >
          <ShieldCheck className="w-3.5 h-3.5 shrink-0 mt-0.5 text-blue-600 dark:text-blue-400" />
          <span>Location sharing is separate from messaging and will always require explicit consent.</span>
        </div>
        <form onSubmit={(event) => void handleSubmit(event)} className="flex items-center gap-2">
          <label htmlFor={inputId} className="sr-only">
            Message
          </label>
          <input
            id={inputId}
            type="text"
            value={draft}
            maxLength={MESSAGE_MAX_LENGTH}
            disabled={!canCompose}
            onChange={(event) => setDraft(event.target.value)}
            placeholder={
              !conversation
                ? 'Select a conversation to send a message'
                : !conversation.isFriend
                  ? 'Sending is disabled because you are no longer friends'
                  : `Message @${conversation.peerUsername}`
            }
            autoComplete="off"
            className="min-w-0 flex-1 min-h-[44px] px-3.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500/40 disabled:opacity-60 disabled:cursor-not-allowed"
          />
          <button
            type="submit"
            disabled={!canSubmit}
            aria-label="Send message"
            className="w-11 h-11 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed text-white flex items-center justify-center transition-colors shrink-0"
          >
            {isSending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
          </button>
        </form>
      </div>
    </section>
  );

  if (!onBack) return conversationPanel;

  return (
    <div
      className="h-full w-full overflow-y-auto bg-slate-50 dark:bg-slate-950"
      data-testid="conversation-screen"
    >
      <div className="max-w-4xl mx-auto px-4 sm:px-6 py-6 sm:py-8 space-y-4 h-full flex flex-col">
        <button
          type="button"
          onClick={onBack}
          className="min-h-[40px] px-1 text-sm font-medium text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 flex items-center gap-2 transition-colors self-start"
        >
          <ArrowLeft className="w-4 h-4" />
          <span>Back to Chat</span>
        </button>
        <div className="flex-1 min-h-0">{conversationPanel}</div>
      </div>
    </div>
  );
};
