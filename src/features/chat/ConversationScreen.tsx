import React, { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowLeft,
  Check,
  Clock,
  Loader2,
  MapPin,
  MessageCircle,
  Send,
  ShieldCheck,
  X,
} from 'lucide-react';
import {
  MESSAGE_MAX_LENGTH,
  type ChatMessage,
  type ConversationListItem,
} from '../../services/chat/chatService';
import type { LocationShareSession } from '../../services/locationSharing/locationSharingService';
import type { ThemeMode } from '../../types/settings';
import type { SharedLocationState } from '../../hooks/useSharedLocation';
import { SharedLocationMap } from './SharedLocationMap';
import { formatDateShort } from '../../utils/format';
import { getConversationLocationShareViewState } from './chatViewModel';

export interface ConversationScreenProps {
  conversation?: ConversationListItem | null;
  currentUserId?: string | null;
  theme?: ThemeMode;
  sharedLocation?: SharedLocationState;
  messages?: readonly ChatMessage[];
  isLoadingMessages?: boolean;
  isLoadingOlder?: boolean;
  hasMoreMessages?: boolean;
  isSending?: boolean;
  error?: string | null;
  locationShareSession?: LocationShareSession | null;
  isSubmittingLocationShare?: boolean;
  locationShareError?: string | null;
  onLoadOlder?: () => Promise<void>;
  onSendMessage?: (body: string) => Promise<boolean>;
  onRequestLocationShare?: () => Promise<unknown>;
  onAcceptLocationShare?: (sessionId: string) => Promise<unknown>;
  onDeclineLocationShare?: (sessionId: string) => Promise<unknown>;
  onClearError?: () => void;
  onClearLocationShareError?: () => void;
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
  theme = 'light',
  sharedLocation: sharedLocationState,
  messages = [],
  isLoadingMessages = false,
  isLoadingOlder = false,
  hasMoreMessages = false,
  isSending = false,
  error = null,
  locationShareSession = null,
  isSubmittingLocationShare = false,
  locationShareError = null,
  onLoadOlder,
  onSendMessage,
  onRequestLocationShare,
  onAcceptLocationShare,
  onDeclineLocationShare,
  onClearError,
  onClearLocationShareError,
  onBack,
}) => {
  const [draft, setDraft] = useState('');
  const [isSharePopupOpen, setIsSharePopupOpen] = useState(false);
  const [isSharedMapOpen, setIsSharedMapOpen] = useState(false);
  const [earthOrigin, setEarthOrigin] = useState({ x: 0, y: 0 });
  const inputId = useId();
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const messageInputRef = useRef<HTMLInputElement | null>(null);
  const sharePopupContainerRef = useRef<HTMLDivElement | null>(null);
  const sharePopupOverlayRef = useRef<HTMLDivElement | null>(null);
  const earthTriggerRef = useRef<HTMLButtonElement | null>(null);
  const lastConversationIdRef = useRef<string | null>(null);
  const lastTailMessageIdRef = useRef<string | null>(null);

  const conversationId = conversation?.conversationId ?? null;
  const tailMessageId = messages.length > 0 ? messages[messages.length - 1].id : null;

  useEffect(() => {
    setDraft('');
    setIsSharePopupOpen(false);
  }, [conversationId]);

  useEffect(() => {
    if (!isSharePopupOpen) return;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      const clickedTrigger = sharePopupContainerRef.current?.contains(target) ?? false;
      const clickedOverlay = sharePopupOverlayRef.current?.contains(target) ?? false;
      const clickedRequestButton =
        target instanceof Element && Boolean(target.closest('[data-testid="location-share-request-btn"]'));
      if (!clickedTrigger && (!clickedOverlay || (!clickedRequestButton && !clickedOverlay))) {
        setIsSharePopupOpen(false);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsSharePopupOpen(false);
      }
    };

    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isSharePopupOpen]);

  useEffect(() => {
    if (!isSharedMapOpen) return;
    const handleMapBack = () => setIsSharedMapOpen(false);
    window.addEventListener('popstate', handleMapBack);
    return () => window.removeEventListener('popstate', handleMapBack);
  }, [isSharedMapOpen]);

  const openSharedMap = () => {
    const existingState =
      window.history.state && typeof window.history.state === 'object'
        ? window.history.state as Record<string, unknown>
        : {};
    window.history.pushState({ ...existingState, __waylineSharedMap: true }, '');
    setIsSharedMapOpen(true);
  };

  const closeSharedMap = () => {
    if ((window.history.state as { __waylineSharedMap?: boolean } | null)?.__waylineSharedMap) {
      window.history.back();
    } else {
      setIsSharedMapOpen(false);
    }
  };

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
    Boolean(conversation) && Boolean(conversation?.isFriend) && Boolean(onSendMessage);

  const canShowLocationShareButton = Boolean(conversation) && Boolean(conversation?.isFriend);
  const activeLocationSession = locationShareSession?.isActive && locationShareSession.status === 'active' ? locationShareSession : null;
  const sharedLocation = sharedLocationState ?? { locations: [], isPublishing: false, isLoading: false, error: null };
  const shareView = getConversationLocationShareViewState(
    locationShareSession,
    currentUserId,
    Boolean(conversation?.isFriend)
  );

  const trimmedLength = draft.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '').length;
  const canSubmit = canCompose && !isSending && trimmedLength > 0 && trimmedLength <= MESSAGE_MAX_LENGTH;

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSubmit || !onSendMessage) return;

    const ok = await onSendMessage(draft);
    if (ok) {
      setDraft('');
      requestAnimationFrame(() => messageInputRef.current?.focus({ preventScroll: true }));
    }
  };

  const handleRequestLocationShare = async () => {
    if (!onRequestLocationShare || isSubmittingLocationShare || !shareView.canRequest) {
      return;
    }
    const result = await onRequestLocationShare();
    if (result) {
      setIsSharePopupOpen(false);
    }
  };

  const peerTitle = conversation
    ? conversation.peerDisplayName || `@${conversation.peerUsername}`
    : 'Conversation';

  const conversationPanel = (
    <section
      className="min-h-[360px] h-full rounded-3xl bg-transparent flex flex-col gap-2.5 overflow-hidden"
      aria-label="Conversation"
      data-testid="conversation-panel"
    >
      <div className="min-h-[64px] mx-1 px-3 sm:px-4 rounded-2xl bg-white/85 dark:bg-slate-900/80 backdrop-blur-2xl border border-white/90 dark:border-white/10 shadow-[0_6px_24px_rgba(15,23,42,0.08)] flex items-center justify-between gap-2.5 shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          {onBack && (
            <button
              type="button"
              onClick={onBack}
              aria-label="Back to chats"
              title="Back to chats"
              className="w-9 h-9 rounded-full flex items-center justify-center text-slate-600 dark:text-slate-300 hover:bg-slate-100/80 dark:hover:bg-white/10 active:scale-95 transition-all shrink-0"
              data-testid="conversation-back-btn"
            >
              <ArrowLeft className="w-5 h-5" />
            </button>
          )}
          <div className="w-9 h-9 rounded-full bg-blue-50/80 dark:bg-blue-950/60 border border-blue-100/80 dark:border-blue-900/60 text-blue-600 dark:text-blue-300 flex items-center justify-center shrink-0">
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
      </div>

      {error && (
        <div
          role="alert"
          className="mx-3 mt-2.5 px-3 py-2 rounded-2xl bg-rose-50/75 dark:bg-rose-950/60 backdrop-blur-xl border border-rose-200/70 dark:border-rose-800/60 text-xs text-rose-900 dark:text-rose-100 flex items-center justify-between gap-2 shrink-0"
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

      {locationShareError && (
        <div
          role="alert"
          className="mx-3 mt-2.5 px-3 py-2 rounded-2xl bg-rose-50/75 dark:bg-rose-950/60 backdrop-blur-xl border border-rose-200/70 dark:border-rose-800/60 text-xs text-rose-900 dark:text-rose-100 flex items-center justify-between gap-2 shrink-0"
          data-testid="location-share-error"
        >
          <span>{locationShareError}</span>
          {onClearLocationShareError && (
            <button
              type="button"
              onClick={onClearLocationShareError}
              aria-label="Dismiss location-sharing error"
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
          className="mx-3 mt-2.5 px-3 py-2 rounded-2xl bg-slate-100/75 dark:bg-slate-800/70 backdrop-blur-xl border border-slate-200/70 dark:border-slate-700/60 text-xs text-slate-700 dark:text-slate-300 shrink-0"
          data-testid="conversation-readonly-notice"
        >
          You are no longer friends with @{conversation.peerUsername}. Earlier messages remain readable, and sending new messages is disabled.
        </div>
      )}

      {conversation && shareView.kind === 'pending_incoming' && (
        <div
          role="region"
          aria-label="Incoming location-sharing request"
          className="mx-3 mt-2.5 p-3 rounded-2xl bg-blue-50/75 dark:bg-blue-950/55 backdrop-blur-xl border border-blue-200/70 dark:border-blue-800/60 space-y-2 shrink-0"
          data-testid="location-share-incoming-card"
        >
          <div className="flex items-start gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-blue-100 dark:bg-blue-900/70 text-blue-600 dark:text-blue-300 flex items-center justify-center shrink-0">
              <MapPin className="w-4 h-4" />
            </div>
            <div className="min-w-0 flex-1">
              <p className="text-xs font-semibold text-blue-950 dark:text-blue-100">
                {shareView.requesterName}
              </p>
              <p className="mt-0.5 text-xs text-blue-900/80 dark:text-blue-100/80 leading-relaxed">
                {shareView.requesterName} is requesting to share live location with you. No location is shared unless you accept.
              </p>
            </div>
          </div>
          {shareView.canAccept && shareView.canDecline && (
            <div className="flex items-center gap-2 justify-end">
              <button
                type="button"
                disabled={isSubmittingLocationShare || !onDeclineLocationShare}
                onClick={() => void onDeclineLocationShare?.(shareView.session.sessionId)}
                className="min-h-[36px] px-3.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 text-xs font-semibold text-slate-700 dark:text-slate-200 transition-colors"
                data-testid="location-share-decline-btn"
              >
                Decline
              </button>
              <button
                type="button"
                disabled={isSubmittingLocationShare || !onAcceptLocationShare}
                onClick={() => void onAcceptLocationShare?.(shareView.session.sessionId)}
                className="min-h-[36px] px-3.5 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-xs font-semibold text-white transition-colors inline-flex items-center gap-1.5"
                data-testid="location-share-accept-btn"
              >
                {isSubmittingLocationShare ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Check className="w-3.5 h-3.5" />
                )}
                <span>Accept</span>
              </button>
            </div>
          )}
        </div>
      )}

      {conversation && shareView.kind === 'pending_outgoing' && (
        <div
          role="status"
          className="mx-3 mt-2.5 px-3 py-2 rounded-2xl bg-amber-50/75 dark:bg-amber-950/50 backdrop-blur-xl border border-amber-200/70 dark:border-amber-800/60 text-xs text-amber-950 dark:text-amber-100 flex items-start gap-2.5 shrink-0"
          data-testid="location-share-pending-card"
        >
          <Clock className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
          <div>
            <p className="font-semibold">Location-sharing request pending</p>
            <p className="mt-0.5 text-amber-900/80 dark:text-amber-100/80">
              Waiting for {peerTitle} to respond. No location is shared until they accept.
            </p>
          </div>
        </div>
      )}

      {conversation && shareView.kind === 'active' && (
        <div
          role="region"
          aria-label="Active location sharing"
          className="mx-3 mt-2.5 px-3 py-2 rounded-2xl bg-emerald-50/75 dark:bg-emerald-950/50 backdrop-blur-xl border border-emerald-200/70 dark:border-emerald-800/60 text-xs text-emerald-950 dark:text-emerald-100 flex items-center gap-2.5 shrink-0"
          data-testid="location-share-active-card"
        >
          <span className="relative flex h-2.5 w-2.5 shrink-0">
            <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
            <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-emerald-500" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="font-semibold">Live location sharing active</p>
            <p className="text-emerald-900/80 dark:text-emerald-100/80">
              Location sharing is active with {peerTitle}.
            </p>
          </div>
          <button
            type="button"
            onClick={openSharedMap}
            className="shrink-0 min-h-[34px] px-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-semibold shadow-sm transition-colors"
            data-testid="open-shared-map-btn"
          >
            View map
          </button>
        </div>
      )}

      {conversation && shareView.kind === 'declined' && (
        <div
          role="status"
          className="mx-3 mt-2.5 px-3 py-2 rounded-2xl bg-slate-100/75 dark:bg-slate-800/70 backdrop-blur-xl border border-slate-200/70 dark:border-slate-700/60 text-xs text-slate-700 dark:text-slate-300 flex items-center gap-2.5 shrink-0"
          data-testid="location-share-declined-card"
        >
          <MapPin className="w-4 h-4 shrink-0 text-slate-500 dark:text-slate-400" />
          <span>
            {shareView.declinedByCurrentUser
              ? `You declined ${peerTitle}'s location-sharing request.`
              : `${peerTitle} declined the location-sharing request.`}
          </span>
        </div>
      )}

      <div
        ref={scrollContainerRef}
        className="flex-1 min-h-[200px] overflow-y-auto px-3 py-3 sm:p-4 flex flex-col gap-2.5"
        data-testid="conversation-messages-scroll"
        onPointerDown={(event) => {
          if (event.target === event.currentTarget) messageInputRef.current?.blur();
        }}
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
              <ul className="space-y-2" data-testid="conversation-messages-list">
                {messages.map((message) => {
                  const isOwn = currentUserId !== null && message.senderId === currentUserId;
                  return (
                    <li
                      key={message.id}
                      className={`flex flex-col ${isOwn ? 'items-end' : 'items-start'}`}
                      data-testid={isOwn ? 'message-bubble-own' : 'message-bubble-peer'}
                    >
                      <div
                        className={`max-w-[82%] sm:max-w-[75%] rounded-2xl px-3 py-2 text-sm whitespace-pre-wrap break-words ${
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

      <div className="mx-1 px-3 py-2.5 rounded-2xl bg-white/85 dark:bg-slate-900/80 backdrop-blur-2xl border border-white/90 dark:border-white/10 shadow-[0_-2px_20px_rgba(15,23,42,0.07)] space-y-2 shrink-0">
        <div
          role="status"
          className="flex items-start gap-2 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400"
        >
          <ShieldCheck className="w-3.5 h-3.5 shrink-0 mt-0.5 text-blue-600 dark:text-blue-400" />
          <span>Location sharing is separate from messaging and will always require explicit consent.</span>
        </div>
        <form onSubmit={(event) => void handleSubmit(event)} className="flex items-center gap-2">
          {canShowLocationShareButton && (
            <div ref={sharePopupContainerRef} className="relative shrink-0">
              {typeof document !== 'undefined' &&
                createPortal(
                  <div
                    ref={sharePopupOverlayRef}
                    role="dialog"
                    aria-label="Location sharing actions"
                    aria-hidden={!isSharePopupOpen}
                    onPointerDown={(event) => {
                      if (event.target === event.currentTarget) {
                        setIsSharePopupOpen(false);
                      }
                    }}
                    className={`fixed inset-0 z-[100] overflow-hidden transition-opacity duration-300 ${
                      isSharePopupOpen ? 'opacity-100 pointer-events-auto' : 'opacity-0 pointer-events-none'
                    }`}
                    data-testid="location-share-popup"
                  >
                    <div
                      className="absolute left-1/2 top-1/2 flex flex-col items-center"
                      style={{
                        transform: `translate(-50%, -50%) translate3d(${isSharePopupOpen ? 0 : earthOrigin.x - window.innerWidth / 2}px, ${isSharePopupOpen ? 0 : earthOrigin.y - window.innerHeight / 2}px, 0) scale(${isSharePopupOpen ? 1 : 0.08})`,
                        transformOrigin: 'center center',
                        transition: 'transform 850ms cubic-bezier(0.18, 0.82, 0.22, 1)',
                      }}
                    >
                      <div className="relative flex items-center justify-center w-[min(78vw,50dvh)] h-[min(78vw,50dvh)]">
                        <div className="absolute inset-[8%] rounded-full bg-sky-400/25 dark:bg-sky-500/25 blur-3xl" />
                        <span
                          aria-hidden="true"
                          className="relative select-none leading-none text-[min(68vw,50dvh)] drop-shadow-[0_20px_42px_rgba(5,20,45,0.38)]"
                        >
                          🌎
                        </span>
                      </div>

                      <div
                        className={`w-[min(82vw,320px)] mt-3 rounded-2xl bg-white/75 dark:bg-slate-950/75 backdrop-blur-2xl border border-white/80 dark:border-white/10 shadow-[0_8px_30px_rgba(15,23,42,0.18)] px-3.5 py-3 space-y-2 transition-all duration-500 delay-200 ${
                          isSharePopupOpen ? 'opacity-100 translate-y-0' : 'opacity-0 translate-y-3'
                        }`}
                      >
                        <div className="flex items-center justify-center">
                          <span className="text-xs font-semibold text-slate-900 dark:text-white">
                            Location sharing
                          </span>
                        </div>

                        {shareView.kind === 'active' ? (
                          <p className="text-xs text-center text-emerald-700 dark:text-emerald-300">
                            Live location sharing is currently active with {peerTitle}.
                          </p>
                        ) : shareView.kind === 'pending_outgoing' ? (
                          <p className="text-xs text-center text-amber-700 dark:text-amber-300">
                            Your location-sharing request is already pending response.
                          </p>
                        ) : shareView.kind === 'pending_incoming' ? (
                          <p className="text-xs text-center text-blue-700 dark:text-blue-300">
                            Respond to the incoming request above to accept or decline.
                          </p>
                        ) : (
                          <>
                            <p className="text-[11px] leading-relaxed text-center text-slate-600 dark:text-slate-300">
                              Ask {peerTitle} to start an opt-in live location session.
                            </p>
                            <button
                              type="button"
                              disabled={isSubmittingLocationShare || !onRequestLocationShare}
                              onClick={() => void handleRequestLocationShare()}
                              tabIndex={isSharePopupOpen ? 0 : -1}
                              className="w-full min-h-[42px] px-3 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed text-white text-xs font-semibold flex items-center justify-center gap-2 transition-colors shadow-lg shadow-blue-600/20"
                              data-testid="location-share-request-btn"
                            >
                              {isSubmittingLocationShare ? (
                                <>
                                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                  <span>Requesting…</span>
                                </>
                              ) : (
                                <>
                                  <MapPin className="w-3.5 h-3.5" />
                                  <span>Request Location</span>
                                </>
                              )}
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  </div>,
                  document.body
                )}

              <button
                ref={earthTriggerRef}
                type="button"
                onClick={() => {
                  if (isSharePopupOpen) {
                    setIsSharePopupOpen(false);
                    return;
                  }
                  const rect = earthTriggerRef.current?.getBoundingClientRect();
                  if (rect) setEarthOrigin({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
                  setIsSharePopupOpen(true);
                }}
                aria-label="Location sharing"
                aria-expanded={isSharePopupOpen}
                title="Location sharing"
                className={`w-10 h-10 rounded-2xl border flex items-center justify-center transition-all duration-300 active:scale-90 ${
                  shareView.kind === 'active'
                    ? 'bg-emerald-50 dark:bg-emerald-950/60 border-emerald-200 dark:border-emerald-800'
                    : shareView.kind === 'pending_outgoing' || shareView.kind === 'pending_incoming'
                      ? 'bg-amber-50 dark:bg-amber-950/60 border-amber-200 dark:border-amber-800'
                      : 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
                data-testid="location-share-trigger-btn"
              >
                <span className={`text-[21px] leading-none transition-transform duration-300 ${shareView.kind === 'active' ? 'animate-pulse' : ''}`} aria-hidden="true">🌎</span>
              </button>
            </div>
          )}

          <label htmlFor={inputId} className="sr-only">
            Message
          </label>
          <input
            ref={messageInputRef}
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
            className="min-w-0 flex-1 min-h-[42px] px-3 rounded-2xl bg-white/70 dark:bg-slate-900/70 backdrop-blur-xl border border-white/70 dark:border-white/10 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500/40 disabled:opacity-60 disabled:cursor-not-allowed"
          />
          <button
            type="submit"
            onPointerDown={(event) => event.preventDefault()}
            disabled={!canSubmit}
            aria-label="Send message"
            className="w-10 h-10 rounded-2xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed text-white flex items-center justify-center transition-colors shrink-0"
          >
            {isSending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
          </button>
        </form>
      </div>
    </section>
  );

  const sharedMapOverlay = isSharedMapOpen && activeLocationSession ? (
    <SharedLocationMap
      theme={theme}
      currentUserId={currentUserId ?? ''}
      session={activeLocationSession}
      locations={sharedLocation.locations}
      isLoading={sharedLocation.isLoading}
      isPublishing={sharedLocation.isPublishing}
      error={sharedLocation.error}
      onBack={closeSharedMap}
    />
  ) : null;

  if (!onBack) return <>{conversationPanel}{sharedMapOverlay}</>;

  return (
    <>
      <div
        className="h-full w-full overflow-y-auto pb-[calc(66px+28px+env(safe-area-inset-bottom,0px))] md:pb-0 bg-slate-200 dark:bg-slate-950"
        data-testid="conversation-screen"
      >
        <div className="max-w-4xl mx-auto px-2.5 sm:px-6 pt-2.5 sm:pt-4 pb-3 h-full">
          {conversationPanel}
        </div>
      </div>
      {sharedMapOverlay}
    </>
  );
};
