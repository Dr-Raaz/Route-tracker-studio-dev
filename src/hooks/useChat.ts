import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AppRoute } from '../components/NavShell';
import type { AuthState } from '../services/auth/authState';
import {
  canUseChat,
  DEFAULT_MESSAGE_PAGE_SIZE,
  getOrCreateConversation,
  listConversations,
  listMessages,
  markConversationRead,
  sendMessage as sendChatMessage,
  toUserFacingChatError,
  type ChatMessage,
  type ConversationListItem,
} from '../services/chat/chatService';
import type { FriendListItem } from '../services/friends/friendsService';
import { subscribeToUserRealtimeChannel } from '../services/realtime/userRealtimeChannel';
import { supabaseClient } from '../services/supabase/client';
import {
  applyLatestMessagesPage,
  applyOlderMessagesPage,
  applySentMessageToConversations,
  applySentMessageToThread,
  EMPTY_THREAD_STATE,
  markConversationUnreadCleared,
  type ConversationThreadState,
} from '../features/chat/chatState';
import { sortConversationsForList } from '../features/chat/chatViewModel';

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
  activeRoute: AppRoute
) {
  const eligible = canUseChat(auth) && supabaseClient !== null;
  const activeUserId = eligible ? auth.userId : null;

  const [conversations, setConversations] = useState<ConversationListItem[]>([]);
  const [selectedConversationId, setSelectedConversationId] = useState<string | null>(null);
  const [threadsById, setThreadsById] = useState<Record<string, ConversationThreadState>>({});

  const [isLoadingConversations, setIsLoadingConversations] = useState(false);
  const [isLoadingMessages, setIsLoadingMessages] = useState(false);
  const [isLoadingOlder, setIsLoadingOlder] = useState(false);
  const [isSending, setIsSending] = useState(false);
  const [isOpeningConversation, setIsOpeningConversation] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const generationRef = useRef(0);
  const selectedConversationIdRef = useRef<string | null>(null);
  const threadsByIdRef = useRef<Record<string, ConversationThreadState>>({});
  const activeRouteRef = useRef<AppRoute>(activeRoute);
  const sendInFlightRef = useRef(false);
  const olderInFlightRef = useRef(false);
  const openInFlightRef = useRef(false);
  const prevFriendsSignatureRef = useRef<string | null>(null);

  selectedConversationIdRef.current = selectedConversationId;
  threadsByIdRef.current = threadsById;
  activeRouteRef.current = activeRoute;

  const refreshConversations = useCallback(async () => {
    const client = supabaseClient;
    if (!eligible || !client || !activeUserId) return;

    const generation = generationRef.current;
    const rows = await listConversations(client);
    if (generation !== generationRef.current) return;
    setConversations(sortConversationsForList(rows));
  }, [activeUserId, eligible]);

  const loadLatestMessagesForConversation = useCallback(
    async (
      conversationId: string,
      options: { showSpinner?: boolean; markRead?: boolean } = {}
    ) => {
      const client = supabaseClient;
      if (!eligible || !client || !activeUserId) return;

      const generation = generationRef.current;
      if (options.showSpinner) {
        setIsLoadingMessages(true);
      }

      try {
        const page = await listMessages(client, conversationId, null, DEFAULT_MESSAGE_PAGE_SIZE);
        if (generation !== generationRef.current) return;

        setThreadsById((prev) => ({
          ...prev,
          [conversationId]: applyLatestMessagesPage(prev[conversationId], page),
        }));

        if (options.markRead) {
          const readAt = await markConversationRead(client, conversationId).catch(() => undefined);
          if (generation !== generationRef.current) return;
          setConversations((prev) => markConversationUnreadCleared(prev, conversationId, readAt));
        }
      } finally {
        if (options.showSpinner && generation === generationRef.current) {
          setIsLoadingMessages(false);
        }
      }
    },
    [activeUserId, eligible]
  );

  // Reset and load conversations when auth user changes
  useEffect(() => {
    generationRef.current += 1;
    sendInFlightRef.current = false;
    olderInFlightRef.current = false;
    openInFlightRef.current = false;
    selectedConversationIdRef.current = null;
    prevFriendsSignatureRef.current = null;

    setConversations([]);
    setSelectedConversationId(null);
    setThreadsById({});
    setIsLoadingMessages(false);
    setIsLoadingOlder(false);
    setIsSending(false);
    setIsOpeningConversation(false);
    setError(null);

    if (!eligible || !supabaseClient || !activeUserId) {
      setIsLoadingConversations(false);
      return;
    }

    const generation = generationRef.current;
    setIsLoadingConversations(true);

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
  }, [activeUserId, eligible, refreshConversations]);

  // Keep conversation isFriend flags fresh when friends list changes
  const friendsSignature = useMemo(
    () => friends.map((item) => item.friendUserId).sort().join(','),
    [friends]
  );

  useEffect(() => {
    if (!eligible) {
      prevFriendsSignatureRef.current = null;
      return;
    }
    if (prevFriendsSignatureRef.current === null) {
      prevFriendsSignatureRef.current = friendsSignature;
      return;
    }
    if (prevFriendsSignatureRef.current !== friendsSignature) {
      prevFriendsSignatureRef.current = friendsSignature;
      void refreshConversations().catch(() => undefined);
    }
  }, [eligible, friendsSignature, refreshConversations]);

  // Reconcile and subscribe to private user:<uid> realtime invalidation channel
  useEffect(() => {
    const client = supabaseClient;
    if (!eligible || !client || !activeUserId) return;

    const generation = generationRef.current;

    const reconcileActiveState = () => {
      if (generation !== generationRef.current) return;
      void refreshConversations().catch(() => undefined);
      const currentConversationId = selectedConversationIdRef.current;
      if (currentConversationId) {
        const shouldMarkRead = isConversationPaneVisible(activeRouteRef.current);
        void loadLatestMessagesForConversation(currentConversationId, {
          showSpinner: false,
          markRead: shouldMarkRead,
        }).catch(() => undefined);
      }
    };

    const unsubscribe = subscribeToUserRealtimeChannel(client, activeUserId, {
      onSubscribed: () => {
        reconcileActiveState();
      },
      onChatInvalidation: (event) => {
        if (generation !== generationRef.current) return;
        void refreshConversations().catch(() => undefined);
        if (
          event.kind === 'message_created' &&
          event.conversationId === selectedConversationIdRef.current
        ) {
          const shouldMarkRead = isConversationPaneVisible(activeRouteRef.current);
          void loadLatestMessagesForConversation(event.conversationId, {
            showSpinner: false,
            markRead: shouldMarkRead,
          }).catch(() => undefined);
        }
      },
    });

    const handleVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        reconcileActiveState();
      }
    };

    const handleOnline = () => {
      reconcileActiveState();
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('online', handleOnline);
    }

    return () => {
      unsubscribe();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', handleOnline);
      }
    };
  }, [activeUserId, eligible, loadLatestMessagesForConversation, refreshConversations]);

  const selectConversation = useCallback(
    async (conversationId: string): Promise<void> => {
      const client = supabaseClient;
      if (!eligible || !client || !conversationId) return;

      setError(null);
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
        if (generation !== generationRef.current) return;
        setError(toUserFacingChatError(err));
      }
    },
    [eligible, loadLatestMessagesForConversation]
  );

  const openConversationWithFriend = useCallback(
    async (friendUserId: string): Promise<string | null> => {
      const client = supabaseClient;
      if (!eligible || !client || openInFlightRef.current) return null;

      openInFlightRef.current = true;
      setIsOpeningConversation(true);
      setError(null);
      const generation = generationRef.current;

      try {
        const summary = await getOrCreateConversation(client, friendUserId);
        if (generation !== generationRef.current) return null;

        await refreshConversations();
        if (generation !== generationRef.current) return null;

        await selectConversation(summary.conversationId);
        if (generation !== generationRef.current) return null;

        return summary.conversationId;
      } catch (err) {
        if (generation !== generationRef.current) return null;
        setError(toUserFacingChatError(err));
        return null;
      } finally {
        openInFlightRef.current = false;
        if (generation === generationRef.current) {
          setIsOpeningConversation(false);
        }
      }
    },
    [eligible, refreshConversations, selectConversation]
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
    async (rawBody: string): Promise<boolean> => {
      const client = supabaseClient;
      const conversationId = selectedConversationIdRef.current;
      if (!eligible || !client || !conversationId || sendInFlightRef.current) return false;

      sendInFlightRef.current = true;
      setIsSending(true);
      setError(null);
      const generation = generationRef.current;

      try {
        const sent = await sendChatMessage(client, conversationId, rawBody);
        if (generation !== generationRef.current) return false;

        setThreadsById((prev) => ({
          ...prev,
          [conversationId]: applySentMessageToThread(prev[conversationId], sent),
        }));
        setConversations((prev) => applySentMessageToConversations(prev, sent));
        return true;
      } catch (err) {
        if (generation !== generationRef.current) return false;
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

  const clearError = useCallback(() => {
    setError(null);
  }, []);

  const selectedConversation = useMemo(
    () => conversations.find((item) => item.conversationId === selectedConversationId) ?? null,
    [conversations, selectedConversationId]
  );

  const selectedThread = useMemo<ConversationThreadState>(() => {
    if (!selectedConversationId) return EMPTY_THREAD_STATE;
    return threadsById[selectedConversationId] ?? EMPTY_THREAD_STATE;
  }, [selectedConversationId, threadsById]);

  const messages: ChatMessage[] = selectedThread.messages;
  const hasMoreMessages = selectedThread.hasMore;

  return {
    canUseChat: eligible,
    conversations,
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
    selectConversation,
    openConversationWithFriend,
    loadOlderMessages,
    sendMessage,
    refreshConversations: () =>
      refreshConversations().catch((err) => {
        setError(toUserFacingChatError(err));
      }),
    clearError,
  };
}
