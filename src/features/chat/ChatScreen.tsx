import React, { useLayoutEffect, useRef } from 'react';
import { Image as ImageIcon, Loader2, MapPin, MessageCircle, Mic, Paperclip, ShieldCheck, UsersRound, Video, X } from 'lucide-react';
import type { AuthState } from '../../services/auth/authState';
import type { ChatMessage, ConversationListItem } from '../../services/chat/chatService';
import type { CapturedVoiceRecording } from '../../services/chat/voiceAudioLogic';
import type { CapturedVideoRecording } from '../../services/chat/videoMediaLogic';
import type { AttachmentCandidate } from '../../services/chat/attachmentLogic';
import type { LocalAttachmentRecord, SaveToDeviceResult } from '../../services/chat/attachmentLocalStore';
import type { FriendListItem } from '../../services/friends/friendsService';
import type { LocationShareSession } from '../../services/locationSharing/locationSharingService';
import type { FamilyPeerRelationship } from '../../services/family/familyLogic';
import type { ThemeMode } from '../../types/settings';
import type { SharedLocationState } from '../../hooks/useSharedLocation';
import { formatDateShort } from '../../utils/format';
import { ConversationScreen } from './ConversationScreen';
import type { VoiceSendResult } from './VoiceComposerBar';
import type { VideoSendResult } from './VideoComposerBar';
import {
  getActiveLocationShareSessionByPeer,
  getChatAccessState,
  getStartableFriends,
  selectConversationLocationShareSession,
  sortConversationsForList,
} from './chatViewModel';

export interface ChatScreenProps {
  auth: AuthState;
  theme?: ThemeMode;
  sharedLocation?: SharedLocationState;
  conversations: readonly ConversationListItem[];
  friends: readonly FriendListItem[];
  familyPeerLookup?: Record<string, FamilyPeerRelationship>;
  selectedConversationId: string | null;
  selectedConversation: ConversationListItem | null;
  messages: readonly ChatMessage[];
  hasMoreMessages: boolean;
  isLoadingConversations: boolean;
  isLoadingMessages: boolean;
  isLoadingOlder: boolean;
  isSending: boolean;
  isOpeningConversation: boolean;
  presenceByUserId?: Record<string, { lastSeenAt: string; isOnline: boolean }>;
  error: string | null;
  locationShareSessions?: readonly LocationShareSession[];
  selectedLocationShareSession?: LocationShareSession | null;
  isSubmittingLocationShare?: boolean;
  locationShareError?: string | null;
  onSelectConversation: (conversationId: string) => Promise<void>;
  onOpenConversationWithFriend: (friendUserId: string) => Promise<string | null>;
  onOpenConversationWithPeer?: (
    peerUserId: string,
    peerMeta?: { username?: string | null; displayName?: string | null; isFriend?: boolean }
  ) => Promise<string | null>;
  onLoadOlderMessages: () => Promise<void>;
  onSendMessage: (body: string, replyToMessageId?: string | null) => Promise<boolean>;
  onSendVoiceMessage?: (
    recording: CapturedVoiceRecording,
    options?: {
      mediaPath?: string | null;
      replyToMessageId?: string | null;
      onProgress?: (percent: number) => void;
    }
  ) => Promise<VoiceSendResult>;
  onResolveVoiceUrl?: (mediaPath: string, forceRefresh?: boolean) => Promise<string>;
  onSendVideoMessage?: (
    recording: CapturedVideoRecording,
    options?: {
      mediaPath?: string | null;
      replyToMessageId?: string | null;
      onProgress?: (percent: number) => void;
    }
  ) => Promise<VideoSendResult>;
  onResolveVideoUrl?: (mediaPath: string, forceRefresh?: boolean) => Promise<string>;
  onSendAttachmentMessages?: (
    attachments: readonly AttachmentCandidate[],
    options?: { replyToMessageId?: string | null }
  ) => Promise<{ ok: boolean; localIds: string[]; error?: string }>;
  onResolveAttachmentUrl?: (mediaPath: string, forceRefresh?: boolean) => Promise<string>;
  onOpenAttachmentLocalCopy?: (
    message: ChatMessage
  ) => Promise<{ record: LocalAttachmentRecord; objectUrl: string }>;
  onSaveAttachmentToDevice?: (message: ChatMessage) => Promise<SaveToDeviceResult>;
  onRetryMediaMessage?: (messageId: string) => Promise<void> | void;
  onDiscardFailedMediaMessage?: (messageId: string) => void;
  onToggleReaction?: (messageId: string, emoji: string) => Promise<void> | void;
  onDeleteMessage: (messageId: string, forBoth: boolean) => Promise<boolean>;
  onDeleteConversation: (forBoth: boolean) => Promise<boolean>;
  onSetConversationMute: (mutedUntil: string | null) => Promise<boolean>;
  onRemoveFriend: (friendUserId: string, username: string) => Promise<boolean>;
  onRequestLocationShare?: () => Promise<unknown>;
  onAcceptLocationShare?: (sessionId: string) => Promise<unknown>;
  onDeclineLocationShare?: (sessionId: string) => Promise<unknown>;
  onEndLocationShare?: (sessionId: string) => Promise<unknown>;
  onOpenFamilyMap?: (peerUserId: string) => void;
  onClearError?: () => void;
  onClearLocationShareError?: () => void;
  onOpenConversation: () => void;
  scrollPosition?: { pageScrollTop: number; conversationsScrollTop: number };
  onScrollPositionChange?: (position: { pageScrollTop: number; conversationsScrollTop: number }) => void;
  onOpenProfile?: () => void;
  onOpenFriends?: () => void;
  onSharedMapOpenChange?: (open: boolean) => void;
}

function formatLastSeen(isoTimestamp: string): string {
  const parsed = Date.parse(isoTimestamp);
  if (!Number.isFinite(parsed)) return '';
  const target = new Date(parsed);
  const now = new Date();
  const sameDay = now.getFullYear() === target.getFullYear()
    && now.getMonth() === target.getMonth()
    && now.getDate() === target.getDate();
  const value = sameDay
    ? new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' }).format(target)
    : formatDateShort(parsed);
  return `Last seen ${value}`;
}

function formatConversationTimestamp(isoTimestamp: string | null): string {
  if (!isoTimestamp) return '';
  const parsed = Date.parse(isoTimestamp);
  if (!Number.isFinite(parsed)) return '';

  const now = new Date();
  const target = new Date(parsed);
  const sameDay =
    now.getFullYear() === target.getFullYear() &&
    now.getMonth() === target.getMonth() &&
    now.getDate() === target.getDate();

  if (sameDay) {
    return new Intl.DateTimeFormat(undefined, {
      hour: '2-digit',
      minute: '2-digit',
    }).format(target);
  }
  return formatDateShort(parsed);
}

function isDesktopLayout(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(min-width: 1024px)').matches;
}

export const ChatScreen: React.FC<ChatScreenProps> = ({
  auth,
  theme = 'light',
  sharedLocation,
  conversations,
  friends,
  familyPeerLookup = {},
  selectedConversationId,
  selectedConversation,
  messages,
  hasMoreMessages,
  isLoadingConversations,
  isLoadingMessages,
  isLoadingOlder,
  isSending,
  isOpeningConversation,
  presenceByUserId = {},
  error,
  locationShareSessions = [],
  selectedLocationShareSession,
  isSubmittingLocationShare = false,
  locationShareError = null,
  onSelectConversation,
  onOpenConversationWithFriend,
  onOpenConversationWithPeer,
  onLoadOlderMessages,
  onSendMessage,
  onSendVoiceMessage,
  onResolveVoiceUrl,
  onSendVideoMessage,
  onResolveVideoUrl,
  onSendAttachmentMessages,
  onResolveAttachmentUrl,
  onOpenAttachmentLocalCopy,
  onSaveAttachmentToDevice,
  onRetryMediaMessage,
  onDiscardFailedMediaMessage,
  onToggleReaction,
  onDeleteMessage,
  onDeleteConversation,
  onSetConversationMute,
  onRemoveFriend,
  onRequestLocationShare,
  onAcceptLocationShare,
  onDeclineLocationShare,
  onEndLocationShare,
  onOpenFamilyMap,
  onClearError,
  onClearLocationShareError,
  onOpenConversation,
  scrollPosition = { pageScrollTop: 0, conversationsScrollTop: 0 },
  onScrollPositionChange,
  onOpenProfile,
  onOpenFriends,
  onSharedMapOpenChange,
}) => {
  const pageScrollRef = useRef<HTMLDivElement>(null);
  const conversationsScrollRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (pageScrollRef.current) pageScrollRef.current.scrollTop = scrollPosition.pageScrollTop;
    if (conversationsScrollRef.current) {
      conversationsScrollRef.current.scrollTop = scrollPosition.conversationsScrollTop;
    }
  }, []);

  const saveScrollPosition = () => {
    onScrollPositionChange?.({
      pageScrollTop: pageScrollRef.current?.scrollTop ?? 0,
      conversationsScrollTop: conversationsScrollRef.current?.scrollTop ?? 0,
    });
  };

  const access = getChatAccessState(auth);
  const canUse = access.kind === 'ready';
  const currentUserId = auth.userId ?? null;
  const familyPeerIds = React.useMemo(
    () => new Set(Object.keys(familyPeerLookup)),
    [familyPeerLookup]
  );
  const incomingLocationRequests = canUse && currentUserId
    ? locationShareSessions
        .filter((session) => session.status === 'pending' && session.recipientId === currentUserId && session.canAccept && session.canDecline)
        .filter((session, index, sessions) =>
          sessions.findIndex((candidate) => candidate.peerUserId === session.peerUserId) === index
        )
    : [];
  const activeShareByPeer = getActiveLocationShareSessionByPeer(
    locationShareSessions,
    Date.now(),
    familyPeerIds
  );
  const orderedConversations = sortConversationsForList(conversations, {
    activeSessionsByPeer: activeShareByPeer,
    familyPeerIds,
  }).slice().sort((a, b) => {
    const aHasRequest = incomingLocationRequests.some((session) => session.peerUserId === a.peerUserId);
    const bHasRequest = incomingLocationRequests.some((session) => session.peerUserId === b.peerUserId);
    return Number(bHasRequest) - Number(aHasRequest);
  });
  const locationRequestsWithoutConversation = incomingLocationRequests.filter(
    (session) => !orderedConversations.some((conversation) => conversation.peerUserId === session.peerUserId)
  );
  const startableFriends = canUse ? getStartableFriends(friends, orderedConversations) : [];
  const resolvedSelectedShareSession =
    selectedLocationShareSession !== undefined
      ? selectedLocationShareSession
      : selectConversationLocationShareSession(
          locationShareSessions,
          selectedConversation?.peerUserId ?? null,
          Date.now(),
          familyPeerIds
        );

  const handleRowSelect = (conversationId: string) => {
    // Change the visible route synchronously; message fetching/read receipts run in the hook.
    if (!isDesktopLayout()) onOpenConversation();
    void onSelectConversation(conversationId);
  };

  const handleStartFriendChat = (friendUserId: string) => {
    // Open the conversation shell immediately while the conversation RPC resolves.
    if (!isDesktopLayout()) onOpenConversation();
    void onOpenConversationWithFriend(friendUserId);
  };

  return (
    <div
      ref={pageScrollRef}
      onScroll={saveScrollPosition}
      className="w3d-screen h-full w-full overflow-y-auto bg-slate-50 dark:bg-slate-950"
      data-testid="chat-screen"
    >
      <div className="max-w-6xl mx-auto px-3 sm:px-6 pt-[10mm] pb-4 md:py-7 space-y-4 h-full flex flex-col">
        <div className="shrink-0">
          <h1 className="text-xl sm:text-3xl font-bold tracking-tight text-slate-900 dark:text-white">
            Chat
          </h1>
          <p className="w3d-canvas-muted mt-0.5 text-xs sm:text-sm text-slate-600 dark:text-slate-400">
            Private conversations with your connected friends.
          </p>
        </div>

        {access.kind === 'loading' && (
          <div
            role="status"
            className="w3d-card px-3 py-2.5 rounded-2xl bg-white/75 dark:bg-slate-950/70 backdrop-blur-xl border border-white/70 dark:border-white/10 shadow-sm text-sm text-slate-700 dark:text-slate-200 flex items-center gap-3 shrink-0"
            data-testid="chat-auth-loading"
          >
            <Loader2 className="w3d-accent-icon w-5 h-5 shrink-0 text-blue-600 dark:text-blue-400 animate-spin" />
            <div>
              <p className="font-semibold">{access.title}</p>
              <p className="w3d-muted mt-0.5 text-xs text-slate-500 dark:text-slate-400">{access.description}</p>
            </div>
          </div>
        )}

        {(access.kind === 'signed-out' || access.kind === 'profile-incomplete') && (
          <div
            role="status"
            className="w3d-status-info px-3 py-2.5 rounded-2xl bg-blue-50/75 dark:bg-blue-950/55 backdrop-blur-xl border border-blue-200/70 dark:border-blue-800/60 text-sm text-blue-950 dark:text-blue-100 flex flex-col sm:flex-row sm:items-center justify-between gap-4 shrink-0"
            data-testid="chat-auth-gate"
          >
            <div className="flex items-start gap-3">
              <ShieldCheck className="w-5 h-5 shrink-0 text-blue-600 dark:text-blue-400 mt-0.5" />
              <div>
                <p className="font-semibold">{access.title}</p>
                <p className="mt-1 text-xs leading-relaxed text-blue-900/80 dark:text-blue-100/80">
                  {access.description}
                </p>
              </div>
            </div>
            {onOpenProfile && (
              <button
                type="button"
                onClick={onOpenProfile}
                className="w3d-btn-primary min-h-[40px] px-4 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold transition-colors whitespace-nowrap shrink-0 self-start sm:self-center"
              >
                {access.kind === 'profile-incomplete' ? 'Finish Profile' : 'Go to My Profile'}
              </button>
            )}
          </div>
        )}

        {access.kind === 'configuration-error' && (
          <div
            role="alert"
            className="w3d-status-danger px-3 py-2.5 rounded-2xl bg-rose-50/75 dark:bg-rose-950/60 backdrop-blur-xl border border-rose-200/70 dark:border-rose-800/60 text-sm text-rose-900 dark:text-rose-100 shrink-0"
            data-testid="chat-config-error"
          >
            <p className="font-semibold">{access.title}</p>
            <p className="mt-1 text-xs">{access.description}</p>
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="w3d-status-danger px-3 py-2 rounded-2xl bg-rose-50/75 dark:bg-rose-950/60 backdrop-blur-xl border border-rose-200/70 dark:border-rose-800/60 text-xs text-rose-900 dark:text-rose-100 flex items-center justify-between gap-3 shrink-0"
            data-testid="chat-error-banner"
          >
            <span>{error}</span>
            {onClearError && (
              <button
                type="button"
                onClick={onClearError}
                aria-label="Dismiss chat error"
                className="w3d-btn-ghost p-1 rounded-lg hover:bg-black/5 dark:hover:bg-white/10 transition-colors shrink-0"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-[minmax(280px,360px)_minmax(0,1fr)] gap-3 flex-1 min-h-[420px]">
          <section
            aria-label="Conversations"
            className="w3d-card-desktop rounded-3xl bg-transparent border-0 shadow-none overflow-hidden flex flex-col md:bg-white/75 md:dark:bg-slate-950/70 md:backdrop-blur-2xl md:border md:border-white/70 md:dark:border-white/10 md:shadow-lg"
          >
            <div className="w3d-divider-bottom px-3.5 py-2.5 border-b border-white/60 dark:border-white/10 flex items-center justify-between gap-3 shrink-0">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white">Conversations</h2>
              <span className="w3d-muted w3d-canvas-muted-mobile text-xs text-slate-500 dark:text-slate-400">
                {canUse
                  ? `${conversations.length} ${conversations.length === 1 ? 'chat' : 'chats'}`
                  : 'Account required'}
              </span>
            </div>

            {!canUse ? (
              <div className="flex-1 flex items-center justify-center p-6 text-center">
                <div className="max-w-xs">
                  <div className="w3d-icon-badge w-10 h-10 rounded-2xl bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400 flex items-center justify-center mx-auto">
                    <MessageCircle className="w-5 h-5" />
                  </div>
                  <p className="mt-3 text-sm font-medium text-slate-800 dark:text-slate-100">
                    Your conversations will appear here
                  </p>
                  <p className="w3d-muted w3d-canvas-muted-mobile mt-1 text-xs text-slate-500 dark:text-slate-400">
                    Sign in and create your profile to exchange private messages with friends.
                  </p>
                </div>
              </div>
            ) : isLoadingConversations && conversations.length === 0 ? (
              <div
                className="w3d-muted w3d-canvas-muted-mobile flex-1 flex items-center justify-center gap-2 p-6 text-xs text-slate-500 dark:text-slate-400"
                data-testid="chat-conversations-loading"
              >
                <Loader2 className="w3d-accent-icon w-4 h-4 animate-spin text-blue-600 dark:text-blue-400" />
                <span>Loading conversations…</span>
              </div>
            ) : (
              <div
                ref={conversationsScrollRef}
                onScroll={saveScrollPosition}
                className="w3d-divide-y flex-1 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800"
              >
                {conversations.length === 0 && startableFriends.length === 0 && incomingLocationRequests.length === 0 ? (
                  <div className="h-full flex items-center justify-center p-6 text-center" data-testid="chat-empty-state">
                    <div className="max-w-xs">
                      <div className="w3d-icon-badge w-10 h-10 rounded-2xl bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400 flex items-center justify-center mx-auto">
                        <UsersRound className="w-5 h-5" />
                      </div>
                      <p className="mt-3 text-sm font-medium text-slate-800 dark:text-slate-100">
                        No conversations yet
                      </p>
                      <p className="w3d-muted w3d-canvas-muted-mobile mt-1 text-xs text-slate-500 dark:text-slate-400">
                        Connect with a friend first, then start a private conversation.
                      </p>
                      {onOpenFriends && (
                        <button
                          type="button"
                          onClick={onOpenFriends}
                          className="w3d-btn-primary mt-3 min-h-[40px] px-4 rounded-2xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold transition-colors"
                        >
                          Go to Connect Friends
                        </button>
                      )}
                    </div>
                  </div>
                ) : (
                  <>
{(locationRequestsWithoutConversation.length > 0 || orderedConversations.length > 0) && (
                      <ul className="p-2.5 space-y-2" data-testid="conversations-list">
                        {locationRequestsWithoutConversation.map((session) => {
                          const requesterName = session.peerDisplayName || `@${session.peerUsername}`;
                          return (
                            <li key={session.sessionId}>
                              <button
                                type="button"
                                onClick={() => {
                                  if (!isDesktopLayout()) onOpenConversation();
                                  if (onOpenConversationWithPeer) {
                                    void onOpenConversationWithPeer(session.peerUserId, {
                                      username: session.peerUsername,
                                      displayName: session.peerDisplayName,
                                      isFriend: session.isFriend,
                                    });
                                  } else {
                                    void onOpenConversationWithFriend(session.peerUserId);
                                  }
                                }}
                                className="w3d-status-info w-full text-left p-2.5 rounded-2xl border border-blue-200/90 dark:border-blue-800/70 bg-blue-50/85 dark:bg-blue-950/40 shadow-sm flex items-center justify-between gap-3 disabled:opacity-50"
                                data-testid={`incoming-location-request-${session.sessionId}`}
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="flex items-center gap-2 min-w-0">
                                    <span className="text-sm font-semibold text-slate-900 dark:text-white truncate">{requesterName}</span>
                                    <span className="w3d-badge-danger inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-rose-600 text-white text-[9px] font-bold shrink-0" aria-label="Incoming location request" title="Incoming location request">
                                      <MapPin className="w-3 h-3" />Request
                                    </span>
                                  </div>
                                  <p className="w3d-muted text-[11px] text-slate-500 dark:text-slate-400 truncate">@{session.peerUsername} · Wants to share live location</p>
                                </div>
                                <span className="w3d-accent-link text-[11px] font-semibold text-blue-700 dark:text-blue-300 shrink-0">Open chat</span>
                              </button>
                            </li>
                          );
                        })}
                        {orderedConversations.map((conv) => {
                          const isSelected = conv.conversationId === selectedConversationId;
                          const isFamilyMember = Boolean(familyPeerLookup[conv.peerUserId]?.isFamilyMember);
                          const isAuthorizedConnection = conv.isFriend || isFamilyMember;
                          const hasActiveLocationShare =
                            isAuthorizedConnection && activeShareByPeer.has(conv.peerUserId);
                          const pendingLocationRequest = incomingLocationRequests.find((session) => session.peerUserId === conv.peerUserId);
                          const timestampLabel = formatConversationTimestamp(
                            conv.lastMessageCreatedAt ?? conv.createdAt
                          );
                          const peerPresence = isAuthorizedConnection ? presenceByUserId[conv.peerUserId] : undefined;
                          const isVoicePreview =
                            conv.lastMessageType === 'voice' || conv.lastMessageBody === 'Voice message';
                          const isVideoPreview =
                            conv.lastMessageType === 'video' || conv.lastMessageBody === 'Video message';
                          const isImagePreview = conv.lastMessageType === 'image';
                          const isFilePreview = conv.lastMessageType === 'file';
                          const fallbackMediaLabel = isVideoPreview
                            ? 'Video message'
                            : isVoicePreview
                              ? 'Voice message'
                              : isImagePreview
                                ? '📷 Photo'
                                : isFilePreview
                                  ? '📎 File'
                                  : null;
                          const preview = conv.lastMessageBody
                            ? conv.lastMessageSenderId === currentUserId
                              ? `You: ${conv.lastMessageBody}`
                              : conv.lastMessageBody
                            : fallbackMediaLabel
                              ? conv.lastMessageSenderId === currentUserId
                                ? `You: ${fallbackMediaLabel}`
                                : fallbackMediaLabel
                              : pendingLocationRequest
                                ? 'Wants to share live location with you'
                                : 'No messages yet';

                          return (
                            <li key={conv.conversationId}>
                              <button
                                type="button"
                                onClick={() => void handleRowSelect(conv.conversationId)}
                                className={`w-full text-left p-2.5 rounded-2xl border transition-colors flex items-start justify-between gap-3 ${
                                  isSelected
                                    ? 'w3d-row-selected bg-blue-50/90 dark:bg-blue-950/40 border-blue-200 dark:border-blue-800'
                                    : hasActiveLocationShare
                                      ? 'w3d-status-success bg-emerald-50/60 dark:bg-emerald-950/25 border-emerald-200/80 dark:border-emerald-800/60 hover:border-emerald-300 dark:hover:border-emerald-700'
                                      : 'w3d-row-card bg-white/80 dark:bg-slate-900/65 backdrop-blur-xl border-slate-200/80 dark:border-white/10 shadow-sm hover:bg-white dark:hover:bg-slate-900 hover:border-slate-300 dark:hover:border-white/20'
                                }`}
                                data-testid={`conversation-row-${conv.conversationId}`}
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="flex items-center gap-2 min-w-0">
                                    <span className="text-sm font-semibold text-slate-900 dark:text-white truncate">
                                      {conv.peerDisplayName || `@${conv.peerUsername}`}
                                    </span>
                                    {peerPresence?.isOnline && <span className="w-2 h-2 rounded-full bg-emerald-500 shrink-0" aria-label="Active now" title="Active now" data-testid="friend-online-indicator" />}
                                    {pendingLocationRequest && (
                                      <span className="w3d-badge-danger inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-rose-600 text-white text-[9px] font-bold shrink-0" aria-label="Incoming location request" title="Incoming location request">
                                        <MapPin className="w-3 h-3" />Request
                                      </span>
                                    )}
                                    {hasActiveLocationShare && (
                                      <span
                                        className="w3d-badge-success ml-auto inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-emerald-100 dark:bg-emerald-950/80 text-emerald-700 dark:text-emerald-300 text-[10px] font-semibold shrink-0"
                                        aria-label="Live location sharing active"
                                        title="Live location sharing active"
                                        data-testid="conversation-active-location-indicator"
                                      >
                                        <MapPin className="w-3 h-3 animate-pulse" />
                                        <span>Sharing</span>
                                      </span>
                                    )}
                                    {isFamilyMember && !conv.isFriend && (
                                      <span className="w3d-badge-accent px-1.5 py-0.5 rounded bg-blue-100 dark:bg-blue-950/80 text-[10px] font-medium text-blue-700 dark:text-blue-300 shrink-0">
                                        Family
                                      </span>
                                    )}
                                    {!isAuthorizedConnection && (
                                      <span className="w3d-badge-neutral px-1.5 py-0.5 rounded bg-slate-200 dark:bg-slate-800 text-[10px] font-medium text-slate-600 dark:text-slate-300 shrink-0">
                                        Read-only
                                      </span>
                                    )}
                                  </div>
                                  <p className="w3d-muted text-[11px] text-slate-500 dark:text-slate-400 truncate">
                                    @{conv.peerUsername}{peerPresence ? ` · ${peerPresence.isOnline ? 'Active now' : formatLastSeen(peerPresence.lastSeenAt)}` : ''}
                                  </p>
                                  <p className="w3d-muted mt-0.5 text-xs text-slate-600 dark:text-slate-300 truncate flex items-center gap-1">
                                    {isVoicePreview && <Mic className="w-3 h-3 shrink-0" aria-hidden="true" />}
                                    {isVideoPreview && <Video className="w-3 h-3 shrink-0" aria-hidden="true" />}
                                    {isImagePreview && <ImageIcon className="w-3 h-3 shrink-0" aria-hidden="true" />}
                                    {isFilePreview && <Paperclip className="w-3 h-3 shrink-0" aria-hidden="true" />}
                                    <span className="truncate">{preview}</span>
                                  </p>
                                </div>
                                <div className="flex flex-col items-end gap-1.5 shrink-0">
                                  {timestampLabel && (
                                    <span className="w3d-muted text-[11px] text-slate-400 dark:text-slate-500">
                                      {timestampLabel}
                                    </span>
                                  )}
                                  {conv.unreadCount > 0 && (
                                    <span
                                      className="w3d-badge-accent min-w-[20px] h-5 px-1.5 rounded-full bg-blue-600 text-white text-[11px] font-semibold inline-flex items-center justify-center"
                                      aria-label={`${conv.unreadCount} unread messages`}
                                      data-testid="conversation-unread-badge"
                                    >
                                      {conv.unreadCount}
                                    </span>
                                  )}
                                </div>
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    )}

                    {startableFriends.length > 0 && (
                      <div className="p-3 space-y-2" data-testid="startable-friends-section">
                        <h3 className="w3d-muted w3d-canvas-muted-mobile text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                          Start a conversation
                        </h3>
                        <ul className="space-y-1.5">
                          {startableFriends.map((friend) => (
                            <li key={friend.friendshipId}>
                              <button
                                type="button"
                                onClick={() => void handleStartFriendChat(friend.friendUserId)}
                                className="w3d-row-card w-full text-left p-2.5 rounded-2xl bg-white/55 dark:bg-slate-900/60 backdrop-blur-lg border border-white/60 dark:border-white/10 hover:border-blue-300 dark:hover:border-blue-800 disabled:opacity-50 transition-colors flex items-center justify-between gap-3"
                              >
                                <div className="min-w-0">
                                  <p className="text-xs font-semibold text-slate-900 dark:text-white truncate">
                                    {friend.displayName || `@${friend.username}`}
                                  </p>
                                  <p className="w3d-muted text-[11px] text-slate-500 dark:text-slate-400 truncate">
                                    @{friend.username}
                                  </p>
                                </div>
                                <span className="w3d-accent-link text-xs font-medium text-blue-600 dark:text-blue-400 shrink-0">
                                  Message
                                </span>
                              </button>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
          </section>

          <div className="hidden lg:block min-h-0 h-full">
            <ConversationScreen
              conversation={canUse ? selectedConversation : null}
              familyRelationship={
                canUse && selectedConversation
                  ? familyPeerLookup[selectedConversation.peerUserId] ?? null
                  : null
              }
              peerPresence={
                selectedConversation &&
                (selectedConversation.isFriend ||
                  Boolean(familyPeerLookup[selectedConversation.peerUserId]?.isFamilyMember))
                  ? presenceByUserId[selectedConversation.peerUserId] ?? null
                  : null
              }
              isOpeningConversation={isOpeningConversation}
              currentUserId={currentUserId}
              theme={theme}
              sharedLocation={sharedLocation}
              messages={canUse ? messages : []}
              isLoadingMessages={isLoadingMessages}
              isLoadingOlder={isLoadingOlder}
              hasMoreMessages={hasMoreMessages}
              isSending={isSending}
              error={null}
              locationShareSession={canUse ? resolvedSelectedShareSession : null}
              isSubmittingLocationShare={isSubmittingLocationShare}
              locationShareError={locationShareError}
              onLoadOlder={onLoadOlderMessages}
              onSendMessage={onSendMessage}
              onSendVoiceMessage={onSendVoiceMessage}
              onResolveVoiceUrl={onResolveVoiceUrl}
              onSendVideoMessage={onSendVideoMessage}
              onResolveVideoUrl={onResolveVideoUrl}
              onSendAttachmentMessages={onSendAttachmentMessages}
              onResolveAttachmentUrl={onResolveAttachmentUrl}
              onOpenAttachmentLocalCopy={onOpenAttachmentLocalCopy}
              onSaveAttachmentToDevice={onSaveAttachmentToDevice}
              onRetryMediaMessage={onRetryMediaMessage}
              onDiscardFailedMediaMessage={onDiscardFailedMediaMessage}
              onToggleReaction={onToggleReaction}
              onDeleteMessage={onDeleteMessage}
              onDeleteConversation={onDeleteConversation}
              onSetConversationMute={onSetConversationMute}
              onRemoveFriend={onRemoveFriend}
              onRequestLocationShare={onRequestLocationShare}
              onAcceptLocationShare={onAcceptLocationShare}
              onDeclineLocationShare={onDeclineLocationShare}
              onEndLocationShare={onEndLocationShare}
              onOpenFamilyMap={onOpenFamilyMap}
              onClearLocationShareError={onClearLocationShareError}
              onSharedMapOpenChange={onSharedMapOpenChange}
            />
          </div>
        </div>
      </div>
    </div>
  );
};
