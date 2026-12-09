import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AppRoute } from '../components/NavShell';
import type { AuthState } from '../services/auth/authState';
import {
  canUseChat,
  DEFAULT_MESSAGE_PAGE_SIZE,
  getMessageReactions as getMessageReactionsRpc,
  getOrCreateConversation,
  isOptimisticLocalMessage,
  listConversations,
  listMessages,
  markConversationRead,
  markMessageDelivered,
  sendMessage as sendChatMessage,
  deleteChatMessage as deleteChatMessageRpc,
  deleteChatConversation as deleteChatConversationRpc,
  setChatMute as setChatMuteRpc,
  toggleMessageReaction as toggleMessageReactionRpc,
  toUserFacingChatError,
  type ChatMessage,
  type ConversationListItem,
} from '../services/chat/chatService';
import { applyOptimisticReactionToggle } from '../services/chat/messageReactionsLogic';
import { VoiceSignedUrlCache, type CapturedVoiceRecording } from '../services/chat/voiceAudioLogic';
import {
  deleteVoiceMediaObject,
  resolveVoicePlaybackUrl,
  toUserFacingVoiceError,
  uploadAndSendVoiceMessage,
} from '../services/chat/voiceMessageService';
import { VideoSignedUrlCache, type CapturedVideoRecording } from '../services/chat/videoMediaLogic';
import {
  deleteVideoMediaObject,
  resolveVideoPlaybackUrl,
  toUserFacingVideoError,
  uploadAndSendVideoMessage,
} from '../services/chat/videoMessageService';
import {
  AttachmentSignedUrlCache,
  type AttachmentCandidate,
} from '../services/chat/attachmentLogic';
import { deleteNativeTempAttachments } from '../services/chat/attachmentPicker';
import {
  deletePrivateAttachmentCopy,
  type LocalAttachmentRecord,
  type SaveToDeviceResult,
} from '../services/chat/attachmentLocalStore';
import {
  deleteAttachmentMediaObject,
  ensureAttachmentLocalCopy,
  resolveAttachmentSignedUrl,
  saveAttachmentMessageToDevice,
  toUserFacingAttachmentError,
  uploadAndSendAttachmentMessage,
} from '../services/chat/attachmentService';
import type { FriendListItem } from '../services/friends/friendsService';
import {
  acceptLocationShare as acceptLocationShareRpc,
  declineLocationShare as declineLocationShareRpc,
  endLocationShare as endLocationShareRpc,
  getLocationShareSessions,
  requestLocationShare as requestLocationShareRpc,
  toUserFacingLocationSharingError,
  type AcceptLocationShareResult,
  type DeclineLocationShareResult,
  type EndLocationShareResult,
  type LocationShareSession,
  type RequestLocationShareResult,
} from '../services/locationSharing/locationSharingService';
import type {
  ChatInvalidationEvent,
  LocationShareInvalidationEvent,
} from '../services/realtime/userRealtimeChannel';
import { supabaseClient } from '../services/supabase/client';
import { requestPushNotification } from '../services/notifications/pushNotificationService';
import { setActiveAndroidChatConversation } from '../services/notifications/androidPushRegistration';
import {
  applyLatestMessagesPage,
  applyOlderMessagesPage,
  applySentMessageToConversations,
  applySentMessageToThread,
  EMPTY_THREAD_STATE,
  markConversationUnreadCleared,
  patchThreadMessageMetadata,
  patchThreadMessageReactions,
  reconcileOptimisticMediaMessage,
  removeOptimisticMediaMessage,
  updateOptimisticMediaMessage,
  upsertOptimisticMediaMessage,
  type ConversationThreadState,
} from '../features/chat/chatState';
import {
  getActiveLocationShareSessionByPeer,
  selectConversationLocationShareSession,
  sortConversationsForList,
} from '../features/chat/chatViewModel';

function isDesktopViewport(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(min-width: 1024px)').matches;
}

function isConversationPaneVisible(route: AppRoute): boolean {
  if (route === 'conversation') return true;
  if (route === 'chat') return isDesktopViewport();
  return false;
}

export function useChat(
  auth: AuthState,
  friends: readonly FriendListItem[],
  activeRoute: AppRoute,
  familyPeerIds: readonly string[] = []
) {
  const eligible = canUseChat(auth) && supabaseClient !== null;
  const activeUserId = eligible ? auth.userId : null;

  const [conversations, setConversations] = useState<ConversationListItem[]>([]);
  const [selectedConversationId, setSelectedConversationId] = useState<string | null>(null);
  const [openedConversationFallback, setOpenedConversationFallback] = useState<ConversationListItem | null>(null);
  const [threadsById, setThreadsById] = useState<Record<string, ConversationThreadState>>({});
  const [locationShareSessions, setLocationShareSessions] = useState<LocationShareSession[]>([]);
  const [locationSharePauseVersion, setLocationSharePauseVersion] = useState(0);
  const [presenceByUserId, setPresenceByUserId] = useState<Record<string, { lastSeenAt: string; isOnline: boolean }>>({});

  const [isLoadingConversations, setIsLoadingConversations] = useState(false);
  const [loadedConversationsForUserId, setLoadedConversationsForUserId] = useState<string | null>(null);
  const hasLoadedConversations = activeUserId !== null && loadedConversationsForUserId === activeUserId;
  const [isLoadingMessages, setIsLoadingMessages] = useState(false);
  const [isLoadingOlder, setIsLoadingOlder] = useState(false);
  const [isSending, setIsSending] = useState(false);
  const [isOpeningConversation, setIsOpeningConversation] = useState(false);
  const [isLoadingLocationShares, setIsLoadingLocationShares] = useState(false);
  const [isSubmittingLocationShare, setIsSubmittingLocationShare] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [locationShareError, setLocationShareError] = useState<string | null>(null);

  const generationRef = useRef(0);
  const selectedConversationIdRef = useRef<string | null>(null);
  const threadsByIdRef = useRef<Record<string, ConversationThreadState>>({});
  const activeRouteRef = useRef<AppRoute>(activeRoute);
  const conversationsRef = useRef<ConversationListItem[]>([]);
  const sendInFlightRef = useRef(false);
  const olderInFlightRef = useRef(false);
  const openInFlightRef = useRef(false);
  const openRequestRef = useRef(0);
  const locationShareInFlightRef = useRef(false);
  const prevFriendsSignatureRef = useRef<string | null>(null);
  const selectedConversationRef = useRef<ConversationListItem | null>(null);
  const mediaUploadSeqRef = useRef(0);
  const reactionSeqByMessageRef = useRef<Map<string, number>>(new Map());
  const pendingMediaUploadsRef = useRef<
    Map<
      string,
      | {
          localId: string;
          kind: 'voice' | 'video';
          conversationId: string;
          senderId: string;
          generation: number;
          recording: CapturedVoiceRecording | CapturedVideoRecording;
          mediaPath: string | null;
          replyToMessageId: string | null;
          previewUrl: string | null;
          inFlight: boolean;
        }
      | {
          localId: string;
          kind: 'attachment';
          conversationId: string;
          senderId: string;
          generation: number;
          attachment: AttachmentCandidate;
          mediaPath: string | null;
          replyToMessageId: string | null;
          previewUrl: string | null;
          inFlight: boolean;
        }
    >
  >(new Map());
  const voiceUrlCacheRef = useRef<VoiceSignedUrlCache | null>(null);
  if (!voiceUrlCacheRef.current) {
    voiceUrlCacheRef.current = new VoiceSignedUrlCache();
  }
  const videoUrlCacheRef = useRef<VideoSignedUrlCache | null>(null);
  if (!videoUrlCacheRef.current) {
    videoUrlCacheRef.current = new VideoSignedUrlCache();
  }
  const attachmentUrlCacheRef = useRef<AttachmentSignedUrlCache | null>(null);
  if (!attachmentUrlCacheRef.current) {
    attachmentUrlCacheRef.current = new AttachmentSignedUrlCache();
  }

  const revokeMediaUploadPreviewUrl = useCallback((previewUrl: string | null | undefined) => {
    if (!previewUrl || !previewUrl.startsWith('blob:')) return;
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      try {
        URL.revokeObjectURL(previewUrl);
      } catch {
        // ignore object URL revocation failures
      }
    }
  }, []);

  const clearAllPendingMediaUploads = useCallback(() => {
    const abandonedTempCandidates: AttachmentCandidate[] = [];
    for (const entry of pendingMediaUploadsRef.current.values()) {
      revokeMediaUploadPreviewUrl(entry.previewUrl);
      entry.previewUrl = null;
      if (entry.kind === 'attachment' && entry.attachment.nativeTempFileId) {
        abandonedTempCandidates.push(entry.attachment);
      }
    }
    if (abandonedTempCandidates.length > 0) {
      void deleteNativeTempAttachments(abandonedTempCandidates);
    }
    pendingMediaUploadsRef.current.clear();
    attachmentUrlCacheRef.current?.clear();
  }, [revokeMediaUploadPreviewUrl]);

  selectedConversationIdRef.current = selectedConversationId;
  threadsByIdRef.current = threadsById;
  activeRouteRef.current = activeRoute;
  conversationsRef.current = conversations;

  const familyPeerSignature = useMemo(
    () => [...new Set(familyPeerIds.filter(Boolean))].sort().join(','),
    [familyPeerIds]
  );
  const familyPeerIdSet = useMemo(
    () => new Set(familyPeerSignature ? familyPeerSignature.split(',') : []),
    [familyPeerSignature]
  );
  const familyPeerIdSetRef = useRef(familyPeerIdSet);
  familyPeerIdSetRef.current = familyPeerIdSet;

  // Native notification suppression follows the actually visible conversation.
  // Clear the native value on route/background changes so other chats still notify.
  useEffect(() => {
    const syncActiveConversation = () => {
      const isVisible = isConversationPaneVisible(activeRouteRef.current) &&
        (typeof document === 'undefined' || document.visibilityState === 'visible');
      void setActiveAndroidChatConversation(
        isVisible && selectedConversationIdRef.current && !selectedConversationIdRef.current.startsWith('pending:')
          ? selectedConversationIdRef.current
          : null
      );
    };
    syncActiveConversation();
    document.addEventListener('visibilitychange', syncActiveConversation);
    return () => {
      document.removeEventListener('visibilitychange', syncActiveConversation);
      void setActiveAndroidChatConversation(null);
    };
  }, [activeRoute, selectedConversationId]);

  const refreshConversations = useCallback(async () => {
    const client = supabaseClient;
    if (!eligible || !client || !activeUserId) return;

    const generation = generationRef.current;
    const rows = await listConversations(client);
    if (generation !== generationRef.current) return;
    setConversations(sortConversationsForList(rows));
    setLoadedConversationsForUserId(activeUserId);
  }, [activeUserId, eligible]);

  const refreshLocationShareSessions = useCallback(async () => {
    const client = supabaseClient;
    if (!eligible || !client || !activeUserId) return;

    const generation = generationRef.current;
    const rows = await getLocationShareSessions(client);
    if (generation !== generationRef.current) return;
    setLocationShareSessions(rows);
  }, [activeUserId, eligible]);

  const loadLatestMessagesForConversation = useCallback(
    async (
      conversationId: string,
      options: { showSpinner?: boolean; markRead?: boolean } = {}
    ) => {
      const client = supabaseClient;
      if (!eligible || !client || !activeUserId) return;

      const generation = generationRef.current;
      if (options.showSpinner && selectedConversationIdRef.current === conversationId) {
        setIsLoadingMessages(true);
      }

      try {
        const page = await listMessages(client, conversationId, null, DEFAULT_MESSAGE_PAGE_SIZE);
        if (generation !== generationRef.current) return;
        const shouldMarkRead = options.markRead && selectedConversationIdRef.current === conversationId;
        const readAt = shouldMarkRead
          ? await markConversationRead(client, conversationId).catch(() => undefined)
          : undefined;
        if (generation !== generationRef.current) return;

        setThreadsById((prev) => ({
          ...prev,
          [conversationId]: applyLatestMessagesPage(prev[conversationId], page),
        }));

        // Only advance the conversation cursor after the full visible history has been fetched.
        if (!page.hasMore) {
          const latestIncoming = [...page.messages].reverse().find((message) => message.senderId !== activeUserId);
          if (latestIncoming) {
            void markMessageDelivered(client, conversationId, latestIncoming.id).catch(() => undefined);
          }
        }
        if (shouldMarkRead) {
          setConversations((prev) => markConversationUnreadCleared(prev, conversationId, readAt));
        }
      } finally {
        if (
          options.showSpinner &&
          generation === generationRef.current &&
          selectedConversationIdRef.current === conversationId
        ) {
          setIsLoadingMessages(false);
        }
      }
    },
    [activeUserId, eligible]
  );

  useEffect(() => {
    return () => {
      clearAllPendingMediaUploads();
    };
  }, [clearAllPendingMediaUploads]);

  // Reset and load conversations & location-sharing sessions when auth user changes
  useEffect(() => {
    generationRef.current += 1;
    clearAllPendingMediaUploads();
    sendInFlightRef.current = false;
    olderInFlightRef.current = false;
    openInFlightRef.current = false;
    locationShareInFlightRef.current = false;
    selectedConversationIdRef.current = null;
    prevFriendsSignatureRef.current = null;
    reactionSeqByMessageRef.current.clear();

    setConversations([]);
    setLocationShareSessions([]);
    setLocationSharePauseVersion(0);
    setPresenceByUserId({});
    setLoadedConversationsForUserId(null);
    setSelectedConversationId(null);
    setOpenedConversationFallback(null);
    setThreadsById({});
    setIsLoadingMessages(false);
    setIsLoadingOlder(false);
    setIsSending(false);
    setIsOpeningConversation(false);
    setIsLoadingLocationShares(false);
    setIsSubmittingLocationShare(false);
    setError(null);
    setLocationShareError(null);

    if (!eligible || !supabaseClient || !activeUserId) {
      setIsLoadingConversations(false);
      return;
    }

    const generation = generationRef.current;
    setIsLoadingConversations(true);
    setIsLoadingLocationShares(true);

    void (async () => {
      try {
        await refreshConversations();
      } catch (err) {
        if (generation !== generationRef.current) return;
        setError(toUserFacingChatError(err));
      } finally {
        if (generation === generationRef.current) {
          setIsLoadingConversations(false);
        }
      }
    })();

    void (async () => {
      try {
        await refreshLocationShareSessions();
      } catch (err) {
        if (generation !== generationRef.current) return;
        setLocationShareError(toUserFacingLocationSharingError(err));
      } finally {
        if (generation === generationRef.current) {
          setIsLoadingLocationShares(false);
        }
      }
    })();
  }, [activeUserId, clearAllPendingMediaUploads, eligible, refreshConversations, refreshLocationShareSessions]);

  // Friend-only foreground presence. The server RLS policy is the access boundary;
  // the client only heartbeats while the document is visible.
  useEffect(() => {
    const client = supabaseClient;
    if (!eligible || !client || !activeUserId) {
      setPresenceByUserId({});
      return;
    }

    const friendIds = [
      ...new Set([
        ...friends.map((friend) => friend.friendUserId),
        ...familyPeerIdSet,
      ].filter(Boolean)),
    ];
    let active = true;
    const applyPresenceRow = (row: { user_id?: string; last_seen_at?: string } | null) => {
      if (!active || !row?.user_id || !row.last_seen_at) return;
      const lastSeenMs = Date.parse(row.last_seen_at);
      if (!Number.isFinite(lastSeenMs)) return;
      setPresenceByUserId((previous) => ({
        ...previous,
        [row.user_id as string]: {
          lastSeenAt: row.last_seen_at as string,
          isOnline: Date.now() - lastSeenMs < 90_000,
        },
      }));
    };
    const refreshPresence = async () => {
      if (friendIds.length === 0) {
        if (active) setPresenceByUserId({});
        return;
      }
      const { data, error: presenceError } = await client
        .from('user_presence')
        .select('user_id,last_seen_at')
        .in('user_id', friendIds);
      if (!active || presenceError) return;
      const next: Record<string, { lastSeenAt: string; isOnline: boolean }> = {};
      for (const row of data ?? []) {
        const lastSeenMs = Date.parse(row.last_seen_at);
        if (!Number.isFinite(lastSeenMs)) continue;
        next[row.user_id] = { lastSeenAt: row.last_seen_at, isOnline: Date.now() - lastSeenMs < 90_000 };
      }
      setPresenceByUserId(next);
    };
    const touchPresence = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        void client.rpc('touch_my_presence').then(({ error: touchError }) => {
          if (touchError) console.warn('[chat] Presence heartbeat failed.', touchError);
        });
      }
    };
    const channel = client
      .channel(`friend-presence:${activeUserId}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'user_presence' }, (payload) => {
        const row = (payload.new ?? payload.old) as { user_id?: string; last_seen_at?: string } | null;
        if (!row?.user_id || !friendIds.includes(row.user_id)) return;
        applyPresenceRow(row);
      })
      .subscribe();

    void refreshPresence();
    touchPresence();
    const heartbeat = window.setInterval(touchPresence, 60_000);
    const refreshTimer = window.setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') void refreshPresence();
      setPresenceByUserId((previous) => Object.fromEntries(
        Object.entries(previous).map(([userId, value]) => [
          userId,
          { ...value, isOnline: Date.now() - Date.parse(value.lastSeenAt) < 90_000 },
        ])
      ));
    }, 30_000);
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        touchPresence();
        void refreshPresence();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      active = false;
      window.clearInterval(heartbeat);
      window.clearInterval(refreshTimer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      void client.removeChannel(channel);
    };
  }, [activeUserId, eligible, friends, familyPeerIdSet]);

  // Keep conversation isFriend flags and location-share state fresh when friends or Family list changes
  const connectionSignature = useMemo(
    () =>
      [
        friends.map((item) => item.friendUserId).sort().join(','),
        familyPeerSignature,
      ].join('|'),
    [familyPeerSignature, friends]
  );

  useEffect(() => {
    if (!eligible) {
      prevFriendsSignatureRef.current = null;
      return;
    }
    if (prevFriendsSignatureRef.current === null) {
      prevFriendsSignatureRef.current = connectionSignature;
      return;
    }
    if (prevFriendsSignatureRef.current !== connectionSignature) {
      prevFriendsSignatureRef.current = connectionSignature;
      void refreshConversations().catch(() => undefined);
      void refreshLocationShareSessions().catch(() => undefined);
    }
  }, [connectionSignature, eligible, refreshConversations, refreshLocationShareSessions]);

  // Schedule a targeted refresh when the earliest open pending/active session hits expiresAt
  useEffect(() => {
    if (!eligible || locationShareSessions.length === 0) return;

    const nowMs = Date.now();
    let nextExpiryMs: number | null = null;
    for (const session of locationShareSessions) {
      if (session.status !== 'pending' && session.status !== 'active') continue;
      const parsed = Date.parse(session.expiresAt);
      if (!Number.isFinite(parsed)) continue;
      if (nextExpiryMs === null || parsed < nextExpiryMs) {
        nextExpiryMs = parsed;
      }
    }

    if (nextExpiryMs === null) return;
    const delayMs = Math.max(250, Math.min(nextExpiryMs - nowMs + 250, 60 * 60 * 1000));
    const timer = setTimeout(() => {
      void refreshLocationShareSessions().catch(() => undefined);
      void refreshConversations().catch(() => undefined);
    }, delayMs);

    return () => {
      clearTimeout(timer);
    };
  }, [eligible, locationShareSessions, refreshConversations, refreshLocationShareSessions]);

  const reconcileActiveState = useCallback(() => {
    if (!eligible || !supabaseClient || !activeUserId) return;
    const generation = generationRef.current;
    if (generation !== generationRef.current) return;
    void refreshConversations().catch(() => undefined);
    void refreshLocationShareSessions().catch(() => undefined);
    setLocationSharePauseVersion((value) => value + 1);
    const currentConversationId = selectedConversationIdRef.current;
    if (currentConversationId) {
      const shouldMarkRead = isConversationPaneVisible(activeRouteRef.current);
      void loadLatestMessagesForConversation(currentConversationId, {
        showSpinner: false,
        markRead: shouldMarkRead,
      }).catch(() => undefined);
    }
  }, [
    activeUserId,
    eligible,
    loadLatestMessagesForConversation,
    refreshConversations,
    refreshLocationShareSessions,
  ]);

  const handleChatInvalidation = useCallback(
    (event: ChatInvalidationEvent) => {
      if (!eligible || !supabaseClient || !activeUserId) return;

      if (event.kind === 'reaction_updated') {
        const targetMessageId = event.messageId;
        const targetConversationId = event.conversationId;
        if (!targetMessageId) return;
        const hasLoadedMessage = Boolean(
          threadsByIdRef.current[targetConversationId]?.messages.some(
            (item) => item.id === targetMessageId
          )
        );
        if (!hasLoadedMessage) return;

        const generation = generationRef.current;
        const seqAtDispatch = reactionSeqByMessageRef.current.get(targetMessageId) ?? 0;
        void getMessageReactionsRpc(supabaseClient, targetMessageId)
          .then((serverReactions) => {
            if (generation !== generationRef.current) return;
            if ((reactionSeqByMessageRef.current.get(targetMessageId) ?? 0) !== seqAtDispatch) {
              return;
            }
            setThreadsById((prev) => {
              const updated = patchThreadMessageReactions(
                prev[targetConversationId],
                targetMessageId,
                serverReactions
              );
              if (!updated || updated === prev[targetConversationId]) return prev;
              return { ...prev, [targetConversationId]: updated };
            });
          })
          .catch(() => undefined);
        return;
      }

      void refreshConversations().catch(() => undefined);
      if (event.kind === 'conversation_deleted' && event.conversationId === selectedConversationIdRef.current) {
        selectedConversationIdRef.current = null;
        setSelectedConversationId(null);
        setOpenedConversationFallback(null);
        setThreadsById((prev) => {
          const next = { ...prev };
          delete next[event.conversationId];
          return next;
        });
      } else if (
        event.conversationId === selectedConversationIdRef.current
      ) {
        if (event.kind === 'message_deleted' && event.messageId) {
          setThreadsById((prev) => {
            const thread = prev[event.conversationId];
            if (!thread) return prev;
            return {
              ...prev,
              [event.conversationId]: { ...thread, messages: thread.messages.filter((message) => message.id !== event.messageId) },
            };
          });
        }
        const shouldMarkRead = event.kind === 'message_created' && isConversationPaneVisible(activeRouteRef.current);
        void loadLatestMessagesForConversation(event.conversationId, {
          showSpinner: false,
          markRead: shouldMarkRead,
        }).catch(() => undefined);
      }
    },
    [activeUserId, eligible, loadLatestMessagesForConversation, refreshConversations]
  );

  const handleLocationShareInvalidation = useCallback(
    (event: LocationShareInvalidationEvent) => {
      if (!eligible || !supabaseClient || !activeUserId) return;
      if (event.kind === 'location_share_pause_changed') {
        setLocationSharePauseVersion((value) => value + 1);
        return;
      }
      void refreshLocationShareSessions().catch(() => undefined);
      void refreshConversations().catch(() => undefined);
    },
    [activeUserId, eligible, refreshConversations, refreshLocationShareSessions]
  );

  const selectConversation = useCallback(
    async (conversationId: string): Promise<void> => {
      const client = supabaseClient;
      if (!eligible || !client || !conversationId) return;

      openRequestRef.current += 1;
      openInFlightRef.current = false;
      setIsOpeningConversation(false);
      setError(null);
      setLocationShareError(null);
      setSelectedConversationId(conversationId);
      selectedConversationIdRef.current = conversationId;

      const existingThread = threadsByIdRef.current[conversationId];
      const generation = generationRef.current;

      try {
        await loadLatestMessagesForConversation(conversationId, {
          showSpinner: !existingThread?.loaded,
          markRead: true,
        });
      } catch (err) {
        if (generation !== generationRef.current || selectedConversationIdRef.current !== conversationId) return;
        setError(toUserFacingChatError(err));
      }
    },
    [eligible, loadLatestMessagesForConversation]
  );

  const openConversationWithPeer = useCallback(
    async (
      peerUserId: string,
      peerMeta?: { username?: string | null; displayName?: string | null; isFriend?: boolean }
    ): Promise<string | null> => {
      const client = supabaseClient;
      const friend = friends.find((item) => item.friendUserId === peerUserId);
      const isAuthorizedPeer = Boolean(friend) || familyPeerIdSetRef.current.has(peerUserId);
      if (!eligible || !client || !peerUserId || !isAuthorizedPeer) return null;

      const existingConversation = conversationsRef.current.find(
        (item) => item.peerUserId === peerUserId
      );
      if (existingConversation) {
        await selectConversation(existingConversation.conversationId);
        return existingConversation.conversationId;
      }

      openInFlightRef.current = true;
      const requestId = ++openRequestRef.current;
      const generation = generationRef.current;
      const pendingId = `pending:${peerUserId}`;

      setError(null);
      setLocationShareError(null);
      setIsOpeningConversation(true);
      const pendingConversation: ConversationListItem = {
        conversationId: pendingId,
        peerUserId,
        peerUsername: friend?.username ?? peerMeta?.username ?? 'family',
        peerDisplayName: friend?.displayName ?? peerMeta?.displayName ?? null,
        isFriend: friend ? true : Boolean(peerMeta?.isFriend),
        lastMessageId: null,
        lastMessageSenderId: null,
        lastMessageBody: null,
        lastMessageCreatedAt: null,
        lastReadAt: null,
        unreadCount: 0,
        createdAt: new Date().toISOString(),
        mutedUntil: null,
      };

      // Render a real conversation header immediately; the RPC only supplies its durable ID.
      setOpenedConversationFallback(pendingConversation);
      setSelectedConversationId(pendingId);
      selectedConversationIdRef.current = pendingId;
      setIsLoadingMessages(false);

      try {
        const summary = await getOrCreateConversation(client, peerUserId);
        if (
          generation !== generationRef.current ||
          requestId !== openRequestRef.current ||
          selectedConversationIdRef.current !== pendingId
        ) return null;

        const resolvedConversation: ConversationListItem = {
          ...pendingConversation,
          conversationId: summary.conversationId,
          peerUserId: summary.peerUserId,
          peerUsername: summary.peerUsername,
          peerDisplayName: summary.peerDisplayName,
          isFriend: summary.isFriend,
          createdAt: summary.createdAt,
        };
        setOpenedConversationFallback(resolvedConversation);
        setSelectedConversationId(summary.conversationId);
        selectedConversationIdRef.current = summary.conversationId;

        void refreshConversations().catch(() => undefined);
        void loadLatestMessagesForConversation(summary.conversationId, {
          showSpinner: true,
          markRead: true,
        }).catch((err) => {
          if (requestId === openRequestRef.current) setError(toUserFacingChatError(err));
        });

        return summary.conversationId;
      } catch (err) {
        if (
          generation !== generationRef.current ||
          requestId !== openRequestRef.current ||
          selectedConversationIdRef.current !== pendingId
        ) return null;
        setError(toUserFacingChatError(err));
        selectedConversationIdRef.current = null;
        setSelectedConversationId(null);
        setOpenedConversationFallback(null);
        setIsLoadingMessages(false);
        return null;
      } finally {
        if (requestId === openRequestRef.current) {
          openInFlightRef.current = false;
          setIsOpeningConversation(false);
        }
      }
    },
    [eligible, friends, loadLatestMessagesForConversation, refreshConversations, selectConversation]
  );

  const openConversationWithFriend = useCallback(
    async (friendUserId: string): Promise<string | null> => {
      return openConversationWithPeer(friendUserId);
    },
    [openConversationWithPeer]
  );

  const loadOlderMessages = useCallback(async (): Promise<void> => {
    const client = supabaseClient;
    const conversationId = selectedConversationIdRef.current;
    if (!eligible || !client || !conversationId || olderInFlightRef.current) return;

    const currentThread = threadsByIdRef.current[conversationId];
    if (!currentThread?.hasMore || !currentThread.nextCursor) return;

    olderInFlightRef.current = true;
    setIsLoadingOlder(true);
    setError(null);
    const generation = generationRef.current;

    try {
      const page = await listMessages(
        client,
        conversationId,
        currentThread.nextCursor,
        DEFAULT_MESSAGE_PAGE_SIZE
      );
      if (generation !== generationRef.current) return;

      setThreadsById((prev) => ({
        ...prev,
        [conversationId]: applyOlderMessagesPage(prev[conversationId], page),
      }));
      if (!page.hasMore) {
        const mergedMessages = [...(threadsByIdRef.current[conversationId]?.messages ?? []), ...page.messages];
        const latestIncoming = mergedMessages
          .filter((message) => message.senderId !== activeUserId)
          .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id))
          .at(-1);
        if (latestIncoming) {
          void markMessageDelivered(client, conversationId, latestIncoming.id).catch(() => undefined);
        }
      }
    } catch (err) {
      if (generation !== generationRef.current) return;
      setError(toUserFacingChatError(err));
    } finally {
      olderInFlightRef.current = false;
      if (generation === generationRef.current) {
        setIsLoadingOlder(false);
      }
    }
  }, [eligible]);

  const sendMessage = useCallback(
    async (rawBody: string, replyToMessageId: string | null = null): Promise<boolean> => {
      const client = supabaseClient;
      const conversationId = selectedConversationIdRef.current;
      if (!eligible || !client || !conversationId || sendInFlightRef.current) return false;

      sendInFlightRef.current = true;
      setIsSending(true);
      setError(null);
      const generation = generationRef.current;

      const optimisticId = `pending-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const optimisticMessage: ChatMessage = {
        id: optimisticId,
        conversationId,
        senderId: activeUserId ?? '',
        body: rawBody.trim(),
        createdAt: new Date().toISOString(),
        replyToMessageId,
      };
      setThreadsById((prev) => ({
        ...prev,
        [conversationId]: applySentMessageToThread(prev[conversationId], optimisticMessage),
      }));

      try {
        const sent = await sendChatMessage(client, conversationId, rawBody, replyToMessageId);
        if (generation !== generationRef.current) return false;
        void requestPushNotification(client, { kind: 'chat_message', message_id: sent.id });

        setThreadsById((prev) => {
          const thread = prev[conversationId];
          if (!thread) return prev;
          return {
            ...prev,
            [conversationId]: applySentMessageToThread(
              { ...thread, messages: thread.messages.filter((message) => message.id !== optimisticId) },
              sent
            ),
          };
        });
        setConversations((prev) => applySentMessageToConversations(prev, sent));
        return true;
      } catch (err) {
        if (generation !== generationRef.current) return false;
        setThreadsById((prev) => {
          const thread = prev[conversationId];
          if (!thread) return prev;
          return {
            ...prev,
            [conversationId]: {
              ...thread,
              messages: thread.messages.filter((message) => message.id !== optimisticId),
            },
          };
        });
        setError(toUserFacingChatError(err));
        void refreshConversations().catch(() => undefined);
        return false;
      } finally {
        sendInFlightRef.current = false;
        if (generation === generationRef.current) {
          setIsSending(false);
        }
      }
    },
    [eligible, refreshConversations]
  );

  const executePendingMediaUpload = useCallback(
    async (localId: string): Promise<void> => {
      const client = supabaseClient;
      const entry = pendingMediaUploadsRef.current.get(localId);
      if (!client || !entry || entry.inFlight) return;
      if (entry.generation !== generationRef.current) return;

      entry.inFlight = true;
      const { conversationId, senderId, generation, kind } = entry;

      const handleProgress = (pct: number) => {
        if (generation !== generationRef.current || !pendingMediaUploadsRef.current.has(localId)) {
          return;
        }
        const nextStatus = pct >= 88 && pct < 100 ? 'sending' : 'uploading';
        setThreadsById((prev) => {
          const updated = updateOptimisticMediaMessage(prev[conversationId], localId, {
            localUploadStatus: nextStatus,
            localUploadProgress: pct,
            localUploadError: null,
          });
          if (!updated || updated === prev[conversationId]) return prev;
          return { ...prev, [conversationId]: updated };
        });
      };

      try {
        const result =
          entry.kind === 'attachment'
            ? await uploadAndSendAttachmentMessage({
                client,
                conversationId,
                senderId,
                attachment: entry.attachment,
                existingMediaPath: entry.mediaPath,
                replyToMessageId: entry.replyToMessageId,
                onProgress: handleProgress,
              })
            : entry.kind === 'voice'
              ? await uploadAndSendVoiceMessage({
                  client,
                  conversationId,
                  senderId,
                  recording: entry.recording as CapturedVoiceRecording,
                  existingMediaPath: entry.mediaPath,
                  replyToMessageId: entry.replyToMessageId,
                  onProgress: handleProgress,
                })
              : await uploadAndSendVideoMessage({
                  client,
                  conversationId,
                  senderId,
                  recording: entry.recording as CapturedVideoRecording,
                  existingMediaPath: entry.mediaPath,
                  replyToMessageId: entry.replyToMessageId,
                  onProgress: handleProgress,
                });

        entry.mediaPath = result.mediaPath;
        entry.inFlight = false;

        if (generation !== generationRef.current || !pendingMediaUploadsRef.current.has(localId)) {
          return;
        }

        revokeMediaUploadPreviewUrl(entry.previewUrl);
        entry.previewUrl = null;
        pendingMediaUploadsRef.current.delete(localId);

        void requestPushNotification(client, { kind: 'chat_message', message_id: result.message.id });

        setThreadsById((prev) => ({
          ...prev,
          [conversationId]: reconcileOptimisticMediaMessage(prev[conversationId], localId, result.message),
        }));
        setConversations((prev) => applySentMessageToConversations(prev, result.message));
      } catch (err) {
        entry.inFlight = false;
        const errRecord = err && typeof err === 'object' ? (err as { mediaPath?: string }) : undefined;
        if (errRecord?.mediaPath) {
          entry.mediaPath = errRecord.mediaPath;
        }

        if (generation !== generationRef.current || !pendingMediaUploadsRef.current.has(localId)) {
          return;
        }

        const failureMessage =
          kind === 'voice'
            ? toUserFacingVoiceError(err)
            : kind === 'video'
              ? toUserFacingVideoError(err)
              : toUserFacingAttachmentError(err);

        setThreadsById((prev) => {
          const updated = updateOptimisticMediaMessage(prev[conversationId], localId, {
            localUploadStatus: 'failed',
            localUploadError: failureMessage,
            mediaPath: entry.mediaPath,
          });
          if (!updated || updated === prev[conversationId]) return prev;
          return { ...prev, [conversationId]: updated };
        });
        void refreshConversations().catch(() => undefined);
      }
    },
    [refreshConversations, revokeMediaUploadPreviewUrl]
  );

  const enqueueOptimisticMediaMessage = useCallback(
    (
      kind: 'voice' | 'video',
      recording: CapturedVoiceRecording | CapturedVideoRecording,
      options?: {
        mediaPath?: string | null;
        replyToMessageId?: string | null;
      }
    ): { ok: boolean; localId?: string; mediaPath?: string; error?: string } => {
      const client = supabaseClient;
      const conversationId = selectedConversationIdRef.current;
      if (!eligible || !client || !activeUserId || !conversationId || conversationId.startsWith('pending:')) {
        return {
          ok: false,
          mediaPath: options?.mediaPath ?? undefined,
          error: 'Conversation is not ready yet. Please try again.',
        };
      }

      const localId = `local-media-${Date.now()}-${++mediaUploadSeqRef.current}`;
      const generation = generationRef.current;
      const replyToMessageId = options?.replyToMessageId ?? null;
      const replySource = replyToMessageId
        ? threadsByIdRef.current[conversationId]?.messages.find((item) => item.id === replyToMessageId)
        : undefined;

      const previewUrl =
        kind === 'video' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
          ? URL.createObjectURL(recording.blob)
          : null;

      pendingMediaUploadsRef.current.set(localId, {
        localId,
        kind,
        conversationId,
        senderId: activeUserId,
        generation,
        recording,
        mediaPath: options?.mediaPath ?? null,
        replyToMessageId,
        previewUrl,
        inFlight: false,
      });

      const optimisticMessage: ChatMessage = {
        id: localId,
        conversationId,
        senderId: activeUserId,
        body: kind === 'video' ? 'Video message' : 'Voice message',
        createdAt: new Date().toISOString(),
        replyToMessageId,
        replyBody: replySource
          ? replySource.messageType === 'voice'
            ? 'Voice message'
            : replySource.messageType === 'video'
              ? 'Video message'
              : replySource.messageType === 'image'
                ? 'Photo'
                : replySource.messageType === 'file'
                  ? replySource.fileName || replySource.body || 'File'
                  : replySource.body
          : null,
        replySenderId: replySource?.senderId ?? null,
        deliveryState: null,
        messageType: kind,
        mediaPath: options?.mediaPath ?? null,
        mediaMimeType: recording.mimeType,
        mediaDurationMs: recording.durationMs,
        mediaSizeBytes: recording.sizeBytes,
        mediaWaveform: kind === 'voice' ? (recording as CapturedVoiceRecording).waveform : null,
        localUploadStatus: 'uploading',
        localUploadProgress: 6,
        localUploadError: null,
        localPreviewUrl: previewUrl,
      };

      setThreadsById((prev) => ({
        ...prev,
        [conversationId]: upsertOptimisticMediaMessage(prev[conversationId], optimisticMessage),
      }));

      void executePendingMediaUpload(localId);

      return { ok: true, localId, mediaPath: options?.mediaPath ?? undefined };
    },
    [activeUserId, eligible, executePendingMediaUpload]
  );

  const sendAttachmentMessages = useCallback(
    async (
      attachments: readonly AttachmentCandidate[],
      options?: { replyToMessageId?: string | null }
    ): Promise<{ ok: boolean; localIds: string[]; error?: string }> => {
      const client = supabaseClient;
      const conversationId = selectedConversationIdRef.current;
      if (!eligible || !client || !activeUserId || !conversationId || conversationId.startsWith('pending:')) {
        return {
          ok: false,
          localIds: [],
          error: 'Conversation is not ready yet. Please try again.',
        };
      }
      if (attachments.length === 0) {
        return { ok: true, localIds: [] };
      }

      const generation = generationRef.current;
      const replyToMessageId = options?.replyToMessageId ?? null;
      const replySource = replyToMessageId
        ? threadsByIdRef.current[conversationId]?.messages.find((item) => item.id === replyToMessageId)
        : undefined;
      const replyBody = replySource
        ? replySource.messageType === 'voice'
          ? 'Voice message'
          : replySource.messageType === 'video'
            ? 'Video message'
            : replySource.messageType === 'image'
              ? 'Photo'
              : replySource.messageType === 'file'
                ? replySource.fileName || replySource.body || 'File'
                : replySource.body
        : null;

      const baseNowMs = Date.now();
      const localIds: string[] = [];
      const optimisticMessages: ChatMessage[] = [];

      attachments.forEach((attachment, index) => {
        const seq = ++mediaUploadSeqRef.current;
        const localId = `local-media-${baseNowMs}-${seq}`;
        const previewUrl =
          (attachment.category === 'image' || attachment.category === 'video') &&
          attachment.file &&
          typeof URL !== 'undefined' &&
          typeof URL.createObjectURL === 'function'
            ? URL.createObjectURL(attachment.file)
            : (attachment.previewUrl ?? null);

        pendingMediaUploadsRef.current.set(localId, {
          localId,
          kind: 'attachment',
          conversationId,
          senderId: activeUserId,
          generation,
          attachment,
          mediaPath: null,
          replyToMessageId,
          previewUrl,
          inFlight: false,
        });

        localIds.push(localId);
        optimisticMessages.push({
          id: localId,
          conversationId,
          senderId: activeUserId,
          body: attachment.messageType === 'image' ? 'Photo' : attachment.fileName,
          createdAt: new Date(baseNowMs + index).toISOString(),
          replyToMessageId,
          replyBody,
          replySenderId: replySource?.senderId ?? null,
          deliveryState: null,
          messageType: attachment.messageType,
          mediaPath: null,
          mediaMimeType: attachment.mimeType,
          mediaDurationMs: attachment.durationMs ?? null,
          mediaSizeBytes: attachment.sizeBytes,
          mediaWaveform: null,
          fileName: attachment.fileName,
          fileSizeBytes: attachment.sizeBytes,
          localUploadStatus: 'uploading',
          localUploadProgress: 6,
          localUploadError: null,
          localPreviewUrl: previewUrl,
        });
      });

      setThreadsById((prev) => {
        let current = prev[conversationId];
        for (const optimistic of optimisticMessages) {
          current = upsertOptimisticMediaMessage(current, optimistic);
        }
        return {
          ...prev,
          [conversationId]: current,
        };
      });

      for (const localId of localIds) {
        void executePendingMediaUpload(localId);
      }

      return { ok: true, localIds };
    },
    [activeUserId, eligible, executePendingMediaUpload]
  );

  const sendVoiceMessage = useCallback(
    async (
      recording: CapturedVoiceRecording,
      options?: {
        mediaPath?: string | null;
        replyToMessageId?: string | null;
        onProgress?: (percent: number) => void;
      }
    ): Promise<{ ok: boolean; localId?: string; mediaPath?: string; error?: string }> => {
      return enqueueOptimisticMediaMessage('voice', recording, options);
    },
    [enqueueOptimisticMediaMessage]
  );

  const resolveVoiceUrl = useCallback(
    async (mediaPath: string, forceRefresh = false): Promise<string> => {
      const client = supabaseClient;
      if (!eligible || !client) {
        throw new Error('Sign in to play voice messages.');
      }
      return resolveVoicePlaybackUrl({
        client,
        mediaPath,
        cache: voiceUrlCacheRef.current ?? undefined,
        forceRefresh,
      });
    },
    [eligible]
  );

  const sendVideoMessage = useCallback(
    async (
      recording: CapturedVideoRecording,
      options?: {
        mediaPath?: string | null;
        replyToMessageId?: string | null;
        onProgress?: (percent: number) => void;
      }
    ): Promise<{ ok: boolean; localId?: string; mediaPath?: string; error?: string }> => {
      return enqueueOptimisticMediaMessage('video', recording, options);
    },
    [enqueueOptimisticMediaMessage]
  );

  const retryMediaMessage = useCallback(
    async (localId: string): Promise<void> => {
      const entry = pendingMediaUploadsRef.current.get(localId);
      if (!entry || entry.inFlight || entry.generation !== generationRef.current || !eligible) {
        return;
      }
      setThreadsById((prev) => {
        const updated = updateOptimisticMediaMessage(prev[entry.conversationId], localId, {
          localUploadStatus: 'uploading',
          localUploadProgress: 6,
          localUploadError: null,
        });
        if (!updated || updated === prev[entry.conversationId]) return prev;
        return { ...prev, [entry.conversationId]: updated };
      });
      await executePendingMediaUpload(localId);
    },
    [eligible, executePendingMediaUpload]
  );

  const discardFailedMediaMessage = useCallback(
    (localId: string): void => {
      const entry = pendingMediaUploadsRef.current.get(localId);
      if (!entry) return;
      revokeMediaUploadPreviewUrl(entry.previewUrl);
      entry.previewUrl = null;
      if (entry.kind === 'attachment' && entry.attachment.nativeTempFileId) {
        void deleteNativeTempAttachments([entry.attachment]);
      }
      pendingMediaUploadsRef.current.delete(localId);
      setThreadsById((prev) => {
        const updated = removeOptimisticMediaMessage(prev[entry.conversationId], localId);
        if (!updated || updated === prev[entry.conversationId]) return prev;
        return { ...prev, [entry.conversationId]: updated };
      });
    },
    [revokeMediaUploadPreviewUrl]
  );

  const resolveVideoUrl = useCallback(
    async (mediaPath: string, forceRefresh = false): Promise<string> => {
      const client = supabaseClient;
      if (!eligible || !client) {
        throw new Error('Sign in to play video messages.');
      }
      return resolveVideoPlaybackUrl({
        client,
        mediaPath,
        cache: videoUrlCacheRef.current ?? undefined,
        forceRefresh,
      });
    },
    [eligible]
  );

  const resolveAttachmentUrl = useCallback(
    async (mediaPath: string, forceRefresh = false): Promise<string> => {
      const client = supabaseClient;
      if (!eligible || !client) {
        throw new Error('Sign in to open attachments.');
      }
      return resolveAttachmentSignedUrl({
        client,
        mediaPath,
        cache: attachmentUrlCacheRef.current ?? undefined,
        forceRefresh,
      });
    },
    [eligible]
  );

  const openAttachmentLocalCopy = useCallback(
    async (
      message: ChatMessage
    ): Promise<{ record: LocalAttachmentRecord; objectUrl: string }> => {
      const client = supabaseClient;
      if (!eligible || !client) {
        throw new Error('Sign in to open attachments.');
      }
      const ensured = await ensureAttachmentLocalCopy({
        client,
        message,
        currentUserId: activeUserId,
        cache: attachmentUrlCacheRef.current ?? undefined,
      });
      if (
        ensured.downloadedAt !== (message.downloadedAt ?? null) ||
        ensured.cloudExpiresAt !== (message.cloudExpiresAt ?? null)
      ) {
        setThreadsById((prev) => {
          const updated = patchThreadMessageMetadata(prev[message.conversationId], message.id, {
            downloadedAt: ensured.downloadedAt ?? null,
            cloudExpiresAt: ensured.cloudExpiresAt ?? null,
          });
          if (!updated || updated === prev[message.conversationId]) return prev;
          return { ...prev, [message.conversationId]: updated };
        });
      }
      const objectUrl =
        ensured.record.localUri ||
        (ensured.record.blob &&
        typeof URL !== 'undefined' &&
        typeof URL.createObjectURL === 'function'
          ? URL.createObjectURL(ensured.record.blob)
          : '');
      return { record: ensured.record, objectUrl };
    },
    [activeUserId, eligible]
  );

  const saveAttachmentToDevice = useCallback(
    async (message: ChatMessage): Promise<SaveToDeviceResult> => {
      const client = supabaseClient;
      if (!eligible || !client) {
        throw new Error('Sign in to save attachments.');
      }
      const result = await saveAttachmentMessageToDevice({
        client,
        message,
        currentUserId: activeUserId,
        cache: attachmentUrlCacheRef.current ?? undefined,
      });
      if (
        result.downloadedAt !== undefined &&
        (result.downloadedAt !== (message.downloadedAt ?? null) ||
          result.cloudExpiresAt !== (message.cloudExpiresAt ?? null))
      ) {
        setThreadsById((prev) => {
          const updated = patchThreadMessageMetadata(prev[message.conversationId], message.id, {
            downloadedAt: result.downloadedAt ?? null,
            cloudExpiresAt: result.cloudExpiresAt ?? null,
          });
          if (!updated || updated === prev[message.conversationId]) return prev;
          return { ...prev, [message.conversationId]: updated };
        });
      }
      return result;
    },
    [activeUserId, eligible]
  );

  const deleteMessage = useCallback(async (messageId: string, forBoth: boolean): Promise<boolean> => {
    const client = supabaseClient;
    const conversationId = selectedConversationIdRef.current;
    if (!eligible || !client || !conversationId || !messageId) return false;
    const targetMessage = threadsByIdRef.current[conversationId]?.messages.find((item) => item.id === messageId);
    try {
      await deleteChatMessageRpc(client, messageId, forBoth);
      if (
        forBoth &&
        targetMessage?.messageType === 'voice' &&
        targetMessage.mediaPath &&
        targetMessage.senderId === activeUserId
      ) {
        void deleteVoiceMediaObject(client, targetMessage.mediaPath);
      } else if (
        forBoth &&
        targetMessage?.messageType === 'video' &&
        targetMessage.mediaPath &&
        targetMessage.senderId === activeUserId
      ) {
        void deleteVideoMediaObject(client, targetMessage.mediaPath);
      } else if (targetMessage?.messageType === 'image' || targetMessage?.messageType === 'file') {
        void deletePrivateAttachmentCopy(messageId);
        if (forBoth && targetMessage.mediaPath && targetMessage.senderId === activeUserId) {
          void deleteAttachmentMediaObject(client, targetMessage.mediaPath);
        }
      }
      setThreadsById((prev) => {
        const thread = prev[conversationId];
        if (!thread) return prev;
        return {
          ...prev,
          [conversationId]: { ...thread, messages: thread.messages.filter((message) => message.id !== messageId) },
        };
      });
      await Promise.all([
        loadLatestMessagesForConversation(conversationId, { showSpinner: false, markRead: false }),
        refreshConversations(),
      ]);
      return true;
    } catch (err) {
      setError(toUserFacingChatError(err));
      return false;
    }
  }, [activeUserId, eligible, loadLatestMessagesForConversation, refreshConversations]);

  const toggleMessageReaction = useCallback(
    async (messageId: string, emoji: string): Promise<void> => {
      const client = supabaseClient;
      if (!eligible || !client || !messageId) return;

      let targetConversationId: string | null = null;
      let targetMessage: ChatMessage | undefined;

      const selectedId = selectedConversationIdRef.current;
      if (selectedId) {
        const found = threadsByIdRef.current[selectedId]?.messages.find((m) => m.id === messageId);
        if (found) {
          targetConversationId = selectedId;
          targetMessage = found;
        }
      }

      if (!targetMessage) {
        for (const [convId, thread] of Object.entries(threadsByIdRef.current)) {
          const found = thread.messages.find((m) => m.id === messageId);
          if (found) {
            targetConversationId = convId;
            targetMessage = found;
            break;
          }
        }
      }

      if (!targetMessage || !targetConversationId || isOptimisticLocalMessage(targetMessage)) {
        return;
      }

      const previousReactions = targetMessage.reactions ?? [];
      const optimistic = applyOptimisticReactionToggle(previousReactions, emoji);
      if (!optimistic.changed) {
        // Silently do nothing if emoji is invalid or user already has 3 reactions.
        return;
      }

      const generation = generationRef.current;
      const seq = (reactionSeqByMessageRef.current.get(messageId) ?? 0) + 1;
      reactionSeqByMessageRef.current.set(messageId, seq);

      setThreadsById((prev) => {
        const updated = patchThreadMessageReactions(
          prev[targetConversationId!],
          messageId,
          optimistic.reactions
        );
        if (!updated || updated === prev[targetConversationId!]) return prev;
        return { ...prev, [targetConversationId!]: updated };
      });

      try {
        const result = await toggleMessageReactionRpc(client, messageId, emoji);
        if (generation !== generationRef.current) return;
        if ((reactionSeqByMessageRef.current.get(messageId) ?? 0) !== seq) return;

        if (result.limitReached) {
          const authoritative = await getMessageReactionsRpc(client, messageId).catch(
            () => previousReactions
          );
          if (generation !== generationRef.current) return;
          if ((reactionSeqByMessageRef.current.get(messageId) ?? 0) !== seq) return;
          setThreadsById((prev) => {
            const updated = patchThreadMessageReactions(
              prev[targetConversationId!],
              messageId,
              authoritative
            );
            if (!updated || updated === prev[targetConversationId!]) return prev;
            return { ...prev, [targetConversationId!]: updated };
          });
          return;
        }

        if (result.reactions) {
          setThreadsById((prev) => {
            const updated = patchThreadMessageReactions(
              prev[targetConversationId!],
              messageId,
              result.reactions!
            );
            if (!updated || updated === prev[targetConversationId!]) return prev;
            return { ...prev, [targetConversationId!]: updated };
          });
        }
      } catch {
        if (generation !== generationRef.current) return;
        if ((reactionSeqByMessageRef.current.get(messageId) ?? 0) !== seq) return;
        const authoritative = await getMessageReactionsRpc(client, messageId).catch(
          () => previousReactions
        );
        if (generation !== generationRef.current) return;
        if ((reactionSeqByMessageRef.current.get(messageId) ?? 0) !== seq) return;
        setThreadsById((prev) => {
          const updated = patchThreadMessageReactions(
            prev[targetConversationId!],
            messageId,
            authoritative
          );
          if (!updated || updated === prev[targetConversationId!]) return prev;
          return { ...prev, [targetConversationId!]: updated };
        });
      }
    },
    [eligible]
  );

  const deleteConversation = useCallback(async (forBoth: boolean): Promise<boolean> => {
    const client = supabaseClient;
    const conversationId = selectedConversationIdRef.current;
    if (!eligible || !client || !conversationId) return false;
    try {
      await deleteChatConversationRpc(client, conversationId, forBoth);
      selectedConversationIdRef.current = null;
      setSelectedConversationId(null);
      setOpenedConversationFallback(null);
      setThreadsById((prev) => {
        const next = { ...prev };
        delete next[conversationId];
        return next;
      });
      await refreshConversations();
      return true;
    } catch (err) {
      setError(toUserFacingChatError(err));
      return false;
    }
  }, [eligible, refreshConversations]);

  const setConversationMute = useCallback(async (mutedUntil: string | null): Promise<boolean> => {
    const client = supabaseClient;
    const conversationId = selectedConversationIdRef.current;
    if (!eligible || !client || !conversationId) return false;
    try {
      await setChatMuteRpc(client, conversationId, mutedUntil);
      await refreshConversations();
      return true;
    } catch (err) {
      setError(toUserFacingChatError(err));
      return false;
    }
  }, [eligible, refreshConversations]);

  const requestLocationShare = useCallback(async (): Promise<RequestLocationShareResult | null> => {
    const client = supabaseClient;
    const conversationId = selectedConversationIdRef.current;
    const currentConversation =
      conversationsRef.current.find((item) => item.conversationId === conversationId) ??
      selectedConversationRef.current;
    const isAuthorizedPeer = Boolean(
      currentConversation &&
        (currentConversation.isFriend || familyPeerIdSetRef.current.has(currentConversation.peerUserId))
    );
    if (
      !eligible ||
      !client ||
      !currentConversation ||
      !isAuthorizedPeer ||
      locationShareInFlightRef.current
    ) {
      return null;
    }

    locationShareInFlightRef.current = true;
    setIsSubmittingLocationShare(true);
    setLocationShareError(null);
    const generation = generationRef.current;

    try {
      const result = await requestLocationShareRpc(client, currentConversation.peerUserId);
      if (generation !== generationRef.current) return null;
      if (result.outcome === 'created') {
        void requestPushNotification(client, { kind: 'location_request', session_id: result.sessionId });
      }

      await Promise.all([
        refreshLocationShareSessions(),
        refreshConversations().catch(() => undefined),
      ]);
      if (generation !== generationRef.current) return null;

      return result;
    } catch (err) {
      if (generation !== generationRef.current) return null;
      setLocationShareError(toUserFacingLocationSharingError(err));
      void refreshLocationShareSessions().catch(() => undefined);
      return null;
    } finally {
      locationShareInFlightRef.current = false;
      if (generation === generationRef.current) {
        setIsSubmittingLocationShare(false);
      }
    }
  }, [eligible, refreshConversations, refreshLocationShareSessions]);

  const acceptLocationShare = useCallback(
    async (sessionId: string): Promise<AcceptLocationShareResult | null> => {
      const client = supabaseClient;
      if (!eligible || !client || !sessionId || locationShareInFlightRef.current) {
        return null;
      }

      locationShareInFlightRef.current = true;
      setIsSubmittingLocationShare(true);
      setLocationShareError(null);
      const generation = generationRef.current;

      try {
        const result = await acceptLocationShareRpc(client, sessionId);
        if (generation !== generationRef.current) return null;

        await Promise.all([
          refreshLocationShareSessions(),
          refreshConversations().catch(() => undefined),
        ]);
        if (generation !== generationRef.current) return null;

        return result;
      } catch (err) {
        if (generation !== generationRef.current) return null;
        setLocationShareError(toUserFacingLocationSharingError(err));
        void refreshLocationShareSessions().catch(() => undefined);
        return null;
      } finally {
        locationShareInFlightRef.current = false;
        if (generation === generationRef.current) {
          setIsSubmittingLocationShare(false);
        }
      }
    },
    [eligible, refreshConversations, refreshLocationShareSessions]
  );

  const declineLocationShare = useCallback(
    async (sessionId: string): Promise<DeclineLocationShareResult | null> => {
      const client = supabaseClient;
      if (!eligible || !client || !sessionId || locationShareInFlightRef.current) {
        return null;
      }

      locationShareInFlightRef.current = true;
      setIsSubmittingLocationShare(true);
      setLocationShareError(null);
      const generation = generationRef.current;

      try {
        const result = await declineLocationShareRpc(client, sessionId);
        if (generation !== generationRef.current) return null;

        await Promise.all([
          refreshLocationShareSessions(),
          refreshConversations().catch(() => undefined),
        ]);
        if (generation !== generationRef.current) return null;

        return result;
      } catch (err) {
        if (generation !== generationRef.current) return null;
        setLocationShareError(toUserFacingLocationSharingError(err));
        void refreshLocationShareSessions().catch(() => undefined);
        return null;
      } finally {
        locationShareInFlightRef.current = false;
        if (generation === generationRef.current) {
          setIsSubmittingLocationShare(false);
        }
      }
    },
    [eligible, refreshConversations, refreshLocationShareSessions]
  );

  const endLocationShare = useCallback(
    async (sessionId: string): Promise<EndLocationShareResult | null> => {
      const client = supabaseClient;
      if (!eligible || !client || !sessionId || locationShareInFlightRef.current) {
        return null;
      }

      locationShareInFlightRef.current = true;
      setIsSubmittingLocationShare(true);
      setLocationShareError(null);
      const generation = generationRef.current;

      try {
        const result = await endLocationShareRpc(client, sessionId);
        if (generation !== generationRef.current) return null;

        await Promise.all([
          refreshLocationShareSessions(),
          refreshConversations().catch(() => undefined),
        ]);
        if (generation !== generationRef.current) return null;

        return result;
      } catch (err) {
        if (generation !== generationRef.current) return null;
        setLocationShareError(toUserFacingLocationSharingError(err));
        void refreshLocationShareSessions().catch(() => undefined);
        return null;
      } finally {
        locationShareInFlightRef.current = false;
        if (generation === generationRef.current) {
          setIsSubmittingLocationShare(false);
        }
      }
    },
    [eligible, refreshConversations, refreshLocationShareSessions]
  );

  const clearError = useCallback(() => {
    setError(null);
  }, []);

  const clearLocationShareError = useCallback(() => {
    setLocationShareError(null);
  }, []);

  const activeLocationShareByPeer = useMemo(
    () => getActiveLocationShareSessionByPeer(locationShareSessions, Date.now(), familyPeerIdSet),
    [familyPeerIdSet, locationShareSessions]
  );

  const orderedConversations = useMemo(
    () =>
      sortConversationsForList(conversations, {
        activeSessionsByPeer: activeLocationShareByPeer,
        familyPeerIds: familyPeerIdSet,
      }),
    [activeLocationShareByPeer, conversations, familyPeerIdSet]
  );

  const selectedConversation = useMemo(
    () =>
      orderedConversations.find((item) => item.conversationId === selectedConversationId) ??
      (openedConversationFallback?.conversationId === selectedConversationId ? openedConversationFallback : null),
    [openedConversationFallback, orderedConversations, selectedConversationId]
  );
  selectedConversationRef.current = selectedConversation;

  const selectedLocationShareSession = useMemo(
    () =>
      selectConversationLocationShareSession(
        locationShareSessions,
        selectedConversation?.peerUserId ?? null,
        Date.now(),
        familyPeerIdSet
      ),
    [familyPeerIdSet, locationShareSessions, selectedConversation?.peerUserId]
  );

  const selectedThread = useMemo<ConversationThreadState>(() => {
    if (!selectedConversationId) return EMPTY_THREAD_STATE;
    return threadsById[selectedConversationId] ?? EMPTY_THREAD_STATE;
  }, [selectedConversationId, threadsById]);

  const messages: ChatMessage[] = selectedThread.messages;
  const hasMoreMessages = selectedThread.hasMore;

  return {
    canUseChat: eligible,
    conversations: orderedConversations,
    hasLoadedConversations,
    selectedConversationId,
    selectedConversation,
    messages,
    hasMoreMessages,
    isLoadingConversations,
    isLoadingMessages,
    isLoadingOlder,
    isSending,
    isOpeningConversation,
    error,
    locationShareSessions,
    locationSharePauseVersion,
    presenceByUserId,
    selectedLocationShareSession,
    isLoadingLocationShares,
    isSubmittingLocationShare,
    locationShareError,
    selectConversation,
    openConversationWithFriend,
    openConversationWithPeer,
    loadOlderMessages,
    sendMessage,
    sendVoiceMessage,
    resolveVoiceUrl,
    sendVideoMessage,
    sendAttachmentMessages,
    retryMediaMessage,
    discardFailedMediaMessage,
    resolveVideoUrl,
    resolveAttachmentUrl,
    openAttachmentLocalCopy,
    saveAttachmentToDevice,
    toggleMessageReaction,
    deleteMessage,
    deleteConversation,
    setConversationMute,
    requestLocationShare,
    acceptLocationShare,
    declineLocationShare,
    endLocationShare,
    handleChatInvalidation,
    handleLocationShareInvalidation,
    reconcileActiveState,
    refreshConversations: () =>
      refreshConversations().catch((err) => {
        setError(toUserFacingChatError(err));
      }),
    clearError,
    clearLocationShareError,
  };
}
