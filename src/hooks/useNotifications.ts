import { useEffect, useRef } from 'react';
import type { AppRoute } from '../components/NavShell';
import type { AuthState } from '../services/auth/authState';
import type { ConversationListItem } from '../services/chat/chatService';
import type { LocationShareSession } from '../services/locationSharing/locationSharingService';
import type { FriendRequestItem } from '../services/friends/friendsService';
import {
  playNotificationSound,
  registerAudioUnlockListeners,
} from '../services/notifications/notificationSoundService';
import {
  createNotificationTrackerState,
  hasPendingIncomingFriendRequests,
  hasUnreadIncomingMessages,
  reconcileConversationNotifications,
  reconcileFriendRequestNotifications,
  type NotificationTrackerState,
} from '../services/notifications/notificationTracker';
import {
  subscribeToUserRealtimeChannel,
  type ChatInvalidationEvent,
  type FriendInvalidationEvent,
  type GroupRideAlertUpdatedEvent,
  type GroupRideLocationUpdatedEvent,
  type LocationShareInvalidationEvent,
} from '../services/realtime/userRealtimeChannel';
import { supabaseClient } from '../services/supabase/client';
import { Capacitor } from '@capacitor/core';
import {
  registerAndroidPushDevice,
  unregisterAndroidPushDevice,
} from '../services/notifications/androidPushRegistration';
import type { AppSettings } from '../types/settings';
import { isLocationShareSessionActive } from '../features/chat/chatViewModel';

function isDesktopViewport(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(min-width: 1024px)').matches;
}

function isConversationActivelyViewed(route: AppRoute): boolean {
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
    return false;
  }
  if (route === 'conversation') return true;
  if (route === 'chat') return isDesktopViewport();
  return false;
}

export interface UseNotificationsParams {
  auth: AuthState;
  settings: AppSettings;
  activeRoute: AppRoute;
  chat: {
    conversations: readonly ConversationListItem[];
    locationShareSessions: readonly LocationShareSession[];
    selectedConversationId: string | null;
    hasLoadedConversations: boolean;
    handleChatInvalidation: (event: ChatInvalidationEvent) => void;
    handleLocationShareInvalidation: (event: LocationShareInvalidationEvent) => void;
    reconcileActiveState: () => void;
  };
  friends: {
    requests: readonly FriendRequestItem[];
    hasLoadedLists: boolean;
    reconcileLists: () => void;
  };
  family?: {
    reconcile: () => void;
    familyPeerIds?: readonly string[];
  };
  groupRide?: {
    reconcile: () => void;
    onLocationUpdated?: (event: GroupRideLocationUpdatedEvent) => void;
    onAlertUpdated?: (event: GroupRideAlertUpdatedEvent) => void;
    onRealtimeSubscribed?: () => void;
  };
}

export interface NotificationIndicatorState {
  hasUnreadChat: boolean;
  hasPendingFriendRequests: boolean;
  pendingLocationRequestCount: number;
  hasActiveLocationSharing: boolean;
}

export function useNotifications({
  auth,
  settings,
  activeRoute,
  chat,
  friends,
  family,
  groupRide,
}: UseNotificationsParams): NotificationIndicatorState {
  const activeUserId =
    auth.phase === 'authenticated' && auth.userId && supabaseClient ? auth.userId : null;

  const trackerRef = useRef<NotificationTrackerState>(createNotificationTrackerState());
  const trackedUserIdRef = useRef<string | null>(null);
  const mutedRef = useRef<boolean>(settings.muteNotificationSounds);
  const activeRouteRef = useRef<AppRoute>(activeRoute);
  const selectedConversationIdRef = useRef<string | null>(chat.selectedConversationId);

  mutedRef.current = settings.muteNotificationSounds;
  activeRouteRef.current = activeRoute;
  selectedConversationIdRef.current = chat.selectedConversationId;

  // Reset seen/hydration tracker cleanly on logout or account switch.
  if (trackedUserIdRef.current !== activeUserId) {
    trackedUserIdRef.current = activeUserId;
    trackerRef.current = createNotificationTrackerState();
  }

  // Register this Android installation with the authenticated Supabase account.
  // The token is refreshed from Firebase on each authenticated app session.
  useEffect(() => {
    const client = supabaseClient;
    if (!activeUserId || !client || !Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') {
      return;
    }

    let disposed = false;
    void registerAndroidPushDevice(client, activeUserId)
      .then(() => {
        if (disposed) void unregisterAndroidPushDevice(client, activeUserId);
      })
      .catch((error) => {
        console.warn('[push] Android device registration failed.', error);
      });

    return () => {
      disposed = true;
      void unregisterAndroidPushDevice(client, activeUserId);
    };
  }, [activeUserId]);

  // Unlock Web Audio on the user's first gesture so browser autoplay policies allow alerts.
  useEffect(() => {
    return registerAudioUnlockListeners();
  }, []);

  // Own the single shared user:<uid> private Realtime channel + reconnect reconciliation.
  const { handleChatInvalidation, handleLocationShareInvalidation, reconcileActiveState } = chat;
  const { reconcileLists } = friends;
  const reconcileFamily = family?.reconcile;
  const reconcileGroupRide = groupRide?.reconcile;
  const onGroupRideLocationUpdated = groupRide?.onLocationUpdated;
  const onGroupRideAlertUpdated = groupRide?.onAlertUpdated;
  const onGroupRideRealtimeSubscribed = groupRide?.onRealtimeSubscribed;

  useEffect(() => {
    const client = supabaseClient;
    if (!activeUserId || !client) return;

    const reconcileAll = () => {
      reconcileActiveState();
      reconcileLists();
      reconcileFamily?.();
      reconcileGroupRide?.();
    };

    const unsubscribe = subscribeToUserRealtimeChannel(client, activeUserId, {
      onSubscribed: () => {
        reconcileAll();
        onGroupRideRealtimeSubscribed?.();
      },
      onChatInvalidation: (event) => {
        handleChatInvalidation(event);
      },
      onFriendInvalidation: (event: FriendInvalidationEvent) => {
        reconcileLists();
        if (event.kind === 'friendship_removed') {
          reconcileActiveState();
        }
      },
      onLocationShareInvalidation: (event) => {
        handleLocationShareInvalidation(event);
      },
      onFamilyInvalidation: () => {
        reconcileFamily?.();
        reconcileActiveState();
      },
      onGroupRideInvalidation: () => {
        reconcileGroupRide?.();
      },
      onGroupRideLocationUpdated: (event) => {
        onGroupRideLocationUpdated?.(event);
      },
      onGroupRideAlertUpdated: (event) => {
        onGroupRideAlertUpdated?.(event);
      },
    });

    const handleVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        reconcileAll();
      }
    };

    const handleOnline = () => {
      reconcileAll();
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
  }, [
    activeUserId,
    handleChatInvalidation,
    handleLocationShareInvalidation,
    reconcileActiveState,
    reconcileFamily,
    reconcileGroupRide,
    onGroupRideLocationUpdated,
    onGroupRideAlertUpdated,
    onGroupRideRealtimeSubscribed,
    reconcileLists,
  ]);

  // Evaluate incoming unread messages after initial server baseline hydration.
  useEffect(() => {
    if (!activeUserId || !chat.hasLoadedConversations) return;

    const outcome = reconcileConversationNotifications(trackerRef.current, chat.conversations, {
      currentUserId: activeUserId,
      activeConversationId: selectedConversationIdRef.current,
      isConversationVisible: isConversationActivelyViewed(activeRouteRef.current),
    });

    if (outcome.shouldPlayChatSound) {
      playNotificationSound('chat_message', { muted: mutedRef.current });
    }
  }, [activeUserId, chat.conversations, chat.hasLoadedConversations]);

  // Evaluate incoming pending friend requests after initial server baseline hydration.
  useEffect(() => {
    if (!activeUserId || !friends.hasLoadedLists) return;

    const outcome = reconcileFriendRequestNotifications(trackerRef.current, friends.requests);
    if (outcome.shouldPlayFriendRequestSound) {
      playNotificationSound('friend_request', { muted: mutedRef.current });
    }
  }, [activeUserId, friends.hasLoadedLists, friends.requests]);

  const familyPeerIdSet = new Set(family?.familyPeerIds ?? []);

  return {
    hasUnreadChat: Boolean(activeUserId) && hasUnreadIncomingMessages(chat.conversations),
    hasPendingFriendRequests:
      Boolean(activeUserId) && hasPendingIncomingFriendRequests(friends.requests),
    pendingLocationRequestCount: activeUserId
      ? chat.locationShareSessions.filter((session) =>
          session.status === 'pending' &&
          session.recipientId === activeUserId &&
          session.canAccept &&
          session.canDecline
        ).length
      : 0,
    hasActiveLocationSharing: Boolean(activeUserId) &&
      chat.locationShareSessions.some((session) =>
        isLocationShareSessionActive(session, Date.now(), familyPeerIdSet)
      ),
  };
}
