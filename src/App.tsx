/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { NavShell, type AppRoute } from './components/NavShell';
import { ChatScreen } from './features/chat/ChatScreen';
import { ConversationScreen } from './features/chat/ConversationScreen';
import { ConnectFriendsScreen } from './features/friends/ConnectFriendsScreen';
import { HistoryScreen } from './features/history/HistoryScreen';
import { JourneyDetailsScreen } from './features/playback/JourneyDetailsScreen';
import { MyProfileScreen } from './features/profile/MyProfileScreen';
import { LiveTrackingScreen } from './features/tracking/LiveTrackingScreen';
import { useJourneys } from './hooks/useJourneys';
import { useAuth } from './hooks/useAuth';
import { useChat } from './hooks/useChat';
import { useFriends } from './hooks/useFriends';
import { useNotifications } from './hooks/useNotifications';
import { useSettings } from './hooks/useSettings';
import { useTracking } from './hooks/useTracking';
import { useSharedLocation } from './hooks/useSharedLocation';
import { Wayline3DDesignDemo } from './features/designDemo/Wayline3DDesignDemo';
import './features/designDemo/wayline3d-demo.css';
import './features/profile/production3d-theme.css';
import { App as CapacitorApp } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { addAndroidPushNotificationTapListener, consumeAndroidPushLaunchNotification } from './services/notifications/androidPushRegistration';
import { getAndroidPushNotificationDestination, type AndroidPushNotificationPayload } from './services/notifications/notificationNavigation';

export default function App() {
  const auth = useAuth();
  const friends = useFriends(auth.state);
  const { settings, updateSettings, persistenceError: settingsPersistenceError } = useSettings();
  const {
    journeys,
    recoveredJourneys,
    anotherContextOwnsRecording,
    loading: journeysLoading,
    error: journeysError,
    refresh: refreshJourneys,
    retryStartupRecovery,
    getJourneyDetails,
    deleteJourney,
    clearAll,
    exportGpx,
    importGpxText,
    dismissRecoveryBanner,
  } = useJourneys();

  const { tracking, startTracking, stopTracking, locateOnce, retryPersistence } = useTracking(
    settings.devTestMode
  );

  const [activeRoute, setActiveRoute] = useState<AppRoute>('live');
  const [is3DDesignDemoOpen, setIs3DDesignDemoOpen] = useState(false);
  const [pendingPushNotification, setPendingPushNotification] = useState<AndroidPushNotificationPayload | null>(null);
  const activeRouteRef = useRef<AppRoute>(activeRoute);
  activeRouteRef.current = activeRoute;
  const conversationHistoryEntryRef = useRef(false);
  const previousHistoryStateRef = useRef<unknown>(null);
  const chatScrollPositionRef = useRef({ pageScrollTop: 0, conversationsScrollTop: 0 });
  const [selectedJourneyId, setSelectedJourneyId] = useState<string | null>(null);
  const [isSharedMapOpen, setIsSharedMapOpen] = useState(false);
  const chat = useChat(auth.state, friends.friends, activeRoute);
  const isSharedMapVisible =
    isSharedMapOpen &&
    (activeRoute === 'conversation' || activeRoute === 'chat') &&
    Boolean(
      chat.selectedLocationShareSession?.isActive &&
        chat.selectedLocationShareSession.status === 'active'
    );
  const sharedLocation = useSharedLocation(
    chat.selectedLocationShareSession,
    auth.state.userId ?? null,
    isSharedMapVisible,
    chat.locationShareSessions,
    chat.locationSharePauseVersion
  );
  const notifications = useNotifications({
    auth: auth.state,
    settings,
    activeRoute,
    chat,
    friends,
  });

  const isRecording =
    tracking.activeJourneyId !== null || tracking.phase === 'requesting-permission';

  useEffect(() => {
    const handlePopState = (event: PopStateEvent) => {
      const routeState = event.state as { __waylineRoute?: string } | null;
      if (routeState?.__waylineRoute === 'conversation') {
        conversationHistoryEntryRef.current = true;
        setActiveRoute('conversation');
        return;
      }
      if (conversationHistoryEntryRef.current) {
        conversationHistoryEntryRef.current = false;
        setActiveRoute('chat');
      }
    };

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  const handleNavigate = useCallback((route: 'live' | 'history' | 'chat' | 'friends' | 'profile') => {
    if (conversationHistoryEntryRef.current) {
      window.history.replaceState(previousHistoryStateRef.current ?? null, '');
      conversationHistoryEntryRef.current = false;
    }
    setActiveRoute(route);
  }, []);

  const handleOpenConversationRoute = useCallback(() => {
    if (activeRouteRef.current !== 'conversation') {
      previousHistoryStateRef.current = window.history.state;
      const existingState =
        window.history.state && typeof window.history.state === 'object'
          ? window.history.state as Record<string, unknown>
          : {};
      window.history.pushState(
        { ...existingState, __waylineRoute: 'conversation' },
        ''
      );
      conversationHistoryEntryRef.current = true;
    }
    setActiveRoute('conversation');
  }, []);

  // Capture notification taps while the app is running and also consume the cold-start intent.
  // Routing is deferred until authentication is ready, so a cold launch cannot lose the tap.
  useEffect(() => {
    if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') return;

    let cancelled = false;
    let listener: { remove: () => Promise<void> } | null = null;

    void addAndroidPushNotificationTapListener((payload) => {
      if (!cancelled && payload?.type) setPendingPushNotification(payload);
    }).then((handle) => {
      if (cancelled) void handle.remove();
      else listener = handle;
    });

    void consumeAndroidPushLaunchNotification().then((payload) => {
      if (!cancelled && payload?.type) setPendingPushNotification(payload);
    });

    return () => {
      cancelled = true;
      if (listener) void listener.remove();
    };
  }, []);

  useEffect(() => {
    if (auth.state.phase !== 'authenticated' || !pendingPushNotification) return;
    const destination = getAndroidPushNotificationDestination(pendingPushNotification);
    setPendingPushNotification(null);
    if (destination) setActiveRoute(destination);
  }, [auth.state.phase, pendingPushNotification]);

  const handleBackFromConversation = useCallback(() => {
    if (conversationHistoryEntryRef.current) {
      window.history.replaceState(previousHistoryStateRef.current ?? null, '');
      conversationHistoryEntryRef.current = false;
    }
    setActiveRoute('chat');
  }, []);

  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;

    let listener: { remove: () => Promise<void> } | null = null;
    let cancelled = false;

    void CapacitorApp.addListener('backButton', ({ canGoBack }) => {
      if (activeRouteRef.current === 'conversation') {
        handleBackFromConversation();
        return;
      }

      if (canGoBack) {
        window.history.back();
      } else {
        void CapacitorApp.exitApp();
      }
    }).then((handle) => {
      if (cancelled) {
        void handle.remove();
      } else {
        listener = handle;
      }
    });

    return () => {
      cancelled = true;
      if (listener) void listener.remove();
    };
  }, [handleBackFromConversation]);

  const handleOpenJourney = useCallback((id: string) => {
    setSelectedJourneyId(id);
    setActiveRoute('details');
  }, []);

  const handleStopAndRefresh = useCallback(
    async (customName?: string) => {
      const saved = await stopTracking(customName);
      if (saved) {
        await refreshJourneys();
      }
      return saved;
    },
    [stopTracking, refreshJourneys]
  );

  const handleToggleTheme = useCallback(() => {
    updateSettings({
      theme: settings.theme === 'dark' ? 'light' : 'dark',
    });
  }, [settings.theme, updateSettings]);

  const handleImportGpxFile = useCallback(
    async (xmlText: string, fileName: string) => {
      await importGpxText(xmlText, fileName);
    },
    [importGpxText]
  );

  const handleMessageFriend = useCallback(
    async (friendUserId: string) => {
      const conversationId = await chat.openConversationWithFriend(friendUserId);
      if (conversationId) {
        handleOpenConversationRoute();
      } else {
        setActiveRoute('chat');
      }
    },
    [chat, handleOpenConversationRoute]
  );

  return (
    <NavShell
      activeRoute={activeRoute}
      isRecording={isRecording}
      journeyCount={journeys.length}
      hasUnreadChat={notifications.hasUnreadChat}
      hasPendingFriendRequests={notifications.hasPendingFriendRequests}
      pendingLocationRequestCount={notifications.pendingLocationRequestCount}
      hasActiveLocationSharing={notifications.hasActiveLocationSharing}
      theme={settings.theme}
      visualTheme={settings.visualTheme ?? 'liquid-glass'}
      design3Background={settings.design3Background ?? 'porcelain'}
      design3Surface={settings.design3Surface ?? 'ivory'}
      onNavigate={handleNavigate}
      onToggleTheme={handleToggleTheme}
    >
      {import.meta.env.DEV && !is3DDesignDemoOpen && (
        <button
          type="button"
          onClick={() => setIs3DDesignDemoOpen(true)}
          className="fixed right-3 top-[calc(env(safe-area-inset-top,0px)+14px)] z-[60] inline-flex min-h-9 items-center gap-1.5 rounded-full border border-cyan-300/35 bg-slate-950/85 px-3 text-[10px] font-semibold tracking-wide text-cyan-100 shadow-lg shadow-cyan-950/30 backdrop-blur-xl transition hover:border-cyan-200/60 hover:bg-slate-900"
          data-testid="open-wayline-3d-demo"
        >
          <span aria-hidden="true">✦</span> 3D LAB
        </button>
      )}
      {import.meta.env.DEV && is3DDesignDemoOpen && (
        <Wayline3DDesignDemo onClose={() => setIs3DDesignDemoOpen(false)} />
      )}
      {activeRoute === 'live' && (
        <LiveTrackingScreen
          tracking={tracking}
          theme={settings.theme}
          unit={settings.unit}
          devTestMode={settings.devTestMode}
          onToggleTheme={handleToggleTheme}
          onEnableDevTestMode={() => updateSettings({ devTestMode: true })}
          onStartTracking={startTracking}
          onStopTracking={handleStopAndRefresh}
          onRetryPersistence={async () => {
            const saved = await retryPersistence();
            if (saved) await refreshJourneys();
            return saved;
          }}
          onLocateOnce={locateOnce}
          onOpenJourney={handleOpenJourney}
        />
      )}

      {activeRoute === 'history' && (
        <HistoryScreen
          journeys={journeys}
          recoveredJourneys={recoveredJourneys}
          anotherContextOwnsRecording={anotherContextOwnsRecording}
          loading={journeysLoading}
          error={journeysError}
          unit={settings.unit}
          onOpenJourney={handleOpenJourney}
          onDeleteJourney={deleteJourney}
          onExportGpx={exportGpx}
          onImportGpxFile={handleImportGpxFile}
          onStartNewTracking={() => setActiveRoute('live')}
          onDismissRecovery={dismissRecoveryBanner}
          onRetryRecovery={retryStartupRecovery}
        />
      )}

      {activeRoute === 'details' && selectedJourneyId && (
        <JourneyDetailsScreen
          journeyId={selectedJourneyId}
          theme={settings.theme}
          unit={settings.unit}
          loadJourney={getJourneyDetails}
          onBack={() => setActiveRoute('history')}
          onExportGpx={exportGpx}
          onDeleteJourney={deleteJourney}
        />
      )}

      {activeRoute === 'chat' && (
        <ChatScreen
          auth={auth.state}
          theme={settings.theme}
          sharedLocation={sharedLocation}
          conversations={chat.conversations}
          friends={friends.friends}
          presenceByUserId={chat.presenceByUserId}
          selectedConversationId={chat.selectedConversationId}
          selectedConversation={chat.selectedConversation}
          messages={chat.messages}
          hasMoreMessages={chat.hasMoreMessages}
          isLoadingConversations={chat.isLoadingConversations}
          isLoadingMessages={chat.isLoadingMessages}
          isLoadingOlder={chat.isLoadingOlder}
          isSending={chat.isSending}
          isOpeningConversation={chat.isOpeningConversation}
          error={chat.error}
          locationShareSessions={chat.locationShareSessions}
          selectedLocationShareSession={chat.selectedLocationShareSession}
          isSubmittingLocationShare={chat.isSubmittingLocationShare}
          locationShareError={chat.locationShareError}
          onSelectConversation={chat.selectConversation}
          onOpenConversationWithFriend={chat.openConversationWithFriend}
          onLoadOlderMessages={chat.loadOlderMessages}
          onSendMessage={chat.sendMessage}
          onDeleteMessage={chat.deleteMessage}
          onDeleteConversation={chat.deleteConversation}
          onSetConversationMute={chat.setConversationMute}
          onRemoveFriend={friends.removeFriend}
          onRequestLocationShare={chat.requestLocationShare}
          onAcceptLocationShare={chat.acceptLocationShare}
          onDeclineLocationShare={chat.declineLocationShare}
          onEndLocationShare={chat.endLocationShare}
          onClearError={chat.clearError}
          onClearLocationShareError={chat.clearLocationShareError}
          scrollPosition={chatScrollPositionRef.current}
          onScrollPositionChange={(position) => {
            chatScrollPositionRef.current = position;
          }}
          onOpenConversation={handleOpenConversationRoute}
          onOpenProfile={() => setActiveRoute('profile')}
          onOpenFriends={() => setActiveRoute('friends')}
          onSharedMapOpenChange={setIsSharedMapOpen}
        />
      )}

      {activeRoute === 'conversation' && (
        <ConversationScreen
          conversation={chat.selectedConversation}
          peerPresence={chat.selectedConversation?.isFriend ? chat.presenceByUserId[chat.selectedConversation.peerUserId] ?? null : null}
          isOpeningConversation={chat.isOpeningConversation}
          currentUserId={auth.state.userId}
          theme={settings.theme}
          sharedLocation={sharedLocation}
          messages={chat.messages}
          isLoadingMessages={chat.isLoadingMessages}
          isLoadingOlder={chat.isLoadingOlder}
          hasMoreMessages={chat.hasMoreMessages}
          isSending={chat.isSending}
          error={chat.error}
          locationShareSession={chat.selectedLocationShareSession}
          isSubmittingLocationShare={chat.isSubmittingLocationShare}
          locationShareError={chat.locationShareError}
          onLoadOlder={chat.loadOlderMessages}
          onSendMessage={chat.sendMessage}
          onDeleteMessage={chat.deleteMessage}
          onDeleteConversation={chat.deleteConversation}
          onSetConversationMute={chat.setConversationMute}
          onRemoveFriend={friends.removeFriend}
          onRequestLocationShare={chat.requestLocationShare}
          onAcceptLocationShare={chat.acceptLocationShare}
          onDeclineLocationShare={chat.declineLocationShare}
          onEndLocationShare={chat.endLocationShare}
          onClearError={chat.clearError}
          onClearLocationShareError={chat.clearLocationShareError}
          onSharedMapOpenChange={setIsSharedMapOpen}
          onBack={handleBackFromConversation}
        />
      )}

      {activeRoute === 'friends' && (
        <ConnectFriendsScreen
          auth={auth.state}
          incomingRequests={friends.incomingRequests}
          outgoingRequests={friends.outgoingRequests}
          friends={friends.friends}
          isLoadingLists={friends.isLoadingLists}
          searchResult={friends.searchResult}
          lastSearchedUsername={friends.lastSearchedUsername}
          isSearching={friends.isSearching}
          searchError={friends.searchError}
          busyActionKey={friends.busyActionKey}
          feedback={friends.feedback}
          onSearchUsername={friends.searchUsername}
          onSendRequest={friends.sendRequest}
          onRespondRequest={friends.respondRequest}
          onRemoveFriend={friends.removeFriend}
          onMessageFriend={handleMessageFriend}
          isOpeningChat={chat.isOpeningConversation}
          onClearFeedback={friends.clearFeedback}
          onOpenProfile={() => setActiveRoute('profile')}
        />
      )}

      {activeRoute === 'profile' && (
        <MyProfileScreen
          settings={settings}
          journeyCount={journeys.length}
          tracking={tracking}
          persistenceError={settingsPersistenceError}
          auth={auth.state}
          authBusy={auth.isBusy}
          onUpdateSettings={updateSettings}
          onImportGpxFile={handleImportGpxFile}
          onClearAllData={clearAll}
          onSendOtp={auth.sendOtp}
          onVerifyOtp={auth.verifyOtp}
          onCheckUsernameAvailability={auth.checkUsernameAvailability}
          onSaveProfile={auth.saveProfile}
          onSignOut={auth.signOut}
          onRetryProfileLoad={auth.retryProfileLoad}
          onClearAuthError={auth.clearError}
        />
      )}
    </NavShell>
  );
}
