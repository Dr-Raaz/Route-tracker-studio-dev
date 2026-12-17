/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { NavShell, type AppRoute, type MainRoute } from './components/NavShell';
import { ChatScreen } from './features/chat/ChatScreen';
import { ConversationScreen } from './features/chat/ConversationScreen';
import { DiscoverScreen } from './features/discover/DiscoverScreen';
import { ConnectFriendsScreen } from './features/friends/ConnectFriendsScreen';
import { CreateRideScreen } from './features/groupRide/CreateRideScreen';
import { GroupRideDashboardScreen } from './features/groupRide/GroupRideDashboardScreen';
import { JoinRideScreen } from './features/groupRide/JoinRideScreen';
import { RideLobbyScreen } from './features/groupRide/RideLobbyScreen';
import {
  createDraftGroupRideLobby,
  resolveCurrentRiderIdentity,
  resolveDiscoverBackAction,
} from './features/groupRide/groupRideLogic';
import type { GroupRideSession } from './features/groupRide/groupRideTypes';
import { HistoryScreen } from './features/history/HistoryScreen';
import { JourneyDetailsScreen } from './features/playback/JourneyDetailsScreen';
import { MyProfileScreen } from './features/profile/MyProfileScreen';
import { LiveTrackingScreen } from './features/tracking/LiveTrackingScreen';
import { useJourneys } from './hooks/useJourneys';
import { useAuth } from './hooks/useAuth';
import { useChat } from './hooks/useChat';
import { useFamily } from './hooks/useFamily';
import { useFriends } from './hooks/useFriends';
import { useNotifications } from './hooks/useNotifications';
import { useSettings } from './hooks/useSettings';
import { useTracking } from './hooks/useTracking';
import { useSharedLocation } from './hooks/useSharedLocation';
import { App as CapacitorApp } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { addAndroidPushNotificationTapListener, consumeAndroidPushLaunchNotification } from './services/notifications/androidPushRegistration';
import { getAndroidPushNotificationDestination, type AndroidPushNotificationPayload } from './services/notifications/notificationNavigation';
import { useDevGpsTestMode } from './services/gps/devTestModeAccess';
import { selectConversationLocationShareSession } from './features/chat/chatViewModel';
import { hasValidFamilyCoordinates } from './services/family/familyLogic';
import type { FamilyMembership } from './services/family/familyService';
import type { LiveLocation } from './services/locationSharing/locationSharingService';
import { cleanupStaleNativeTempFiles } from './services/chat/attachmentPicker';
import { dispatchAndroidBack } from './utils/androidBackNavigation';

const SharedLocationMap = lazy(() =>
  import('./features/chat/SharedLocationMap').then((mod) => ({ default: mod.SharedLocationMap }))
);

const GroupRideMapScreen = lazy(() =>
  import('./features/groupRide/GroupRideMapScreen').then((mod) => ({ default: mod.GroupRideMapScreen }))
);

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

  const devTestMode = useDevGpsTestMode();
  const { tracking, startTracking, stopTracking, locateOnce, retryPersistence } = useTracking(
    devTestMode
  );

  const [activeRoute, setActiveRoute] = useState<AppRoute>('live');
  const [openFamilySignal, setOpenFamilySignal] = useState(0);
  const [pendingPushNotification, setPendingPushNotification] = useState<AndroidPushNotificationPayload | null>(null);
  const activeRouteRef = useRef<AppRoute>(activeRoute);
  activeRouteRef.current = activeRoute;
  const conversationHistoryEntryRef = useRef(false);
  const previousHistoryStateRef = useRef<unknown>(null);
  const chatScrollPositionRef = useRef({ pageScrollTop: 0, conversationsScrollTop: 0 });
  const [selectedJourneyId, setSelectedJourneyId] = useState<string | null>(null);
  const [isSharedMapOpen, setIsSharedMapOpen] = useState(false);
  const [groupRideLobbySession, setGroupRideLobbySession] = useState<GroupRideSession | null>(null);
  const [groupRideLiveOrigin, setGroupRideLiveOrigin] = useState<'group-ride-lobby' | 'group-ride'>('group-ride-lobby');
  const groupRideLiveOriginRef = useRef<'group-ride-lobby' | 'group-ride'>(groupRideLiveOrigin);
  groupRideLiveOriginRef.current = groupRideLiveOrigin;
  const family = useFamily(auth.state);
  const chat = useChat(auth.state, friends.friends, activeRoute, family.familyPeerIds);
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
    family: {
      reconcile: family.reconcile,
      familyPeerIds: family.familyPeerIds,
    },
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

  const handleNavigate = useCallback((route: MainRoute) => {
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

    void cleanupStaleNativeTempFiles();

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
    if (destination === 'family') {
      setActiveRoute('profile');
      setOpenFamilySignal((value) => value + 1);
    } else if (destination) {
      setActiveRoute(destination);
    }
  }, [auth.state.phase, pendingPushNotification]);

  const handleBackFromConversation = useCallback(() => {
    if (conversationHistoryEntryRef.current) {
      window.history.replaceState(previousHistoryStateRef.current ?? null, '');
      conversationHistoryEntryRef.current = false;
    }
    setActiveRoute('chat');
  }, []);

  const isFamilyMapOpenRef = useRef(false);
  isFamilyMapOpenRef.current = Boolean(family.viewer.viewedMemberUserId);
  const closeFamilyMapRef = useRef(family.closeFamilyMap);
  closeFamilyMapRef.current = family.closeFamilyMap;

  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;

    let listener: { remove: () => Promise<void> } | null = null;
    let cancelled = false;

    void CapacitorApp.addListener('backButton', ({ canGoBack }) => {
      if (isFamilyMapOpenRef.current) {
        closeFamilyMapRef.current();
        return;
      }

      if (dispatchAndroidBack()) {
        return;
      }

      if (activeRouteRef.current === 'conversation') {
        handleBackFromConversation();
        return;
      }

      if (activeRouteRef.current === 'details') {
        setActiveRoute('history');
        setSelectedJourneyId(null);
        return;
      }

      const discoverBack = resolveDiscoverBackAction(
        activeRouteRef.current,
        groupRideLiveOriginRef.current
      );
      if (discoverBack) {
        setActiveRoute(discoverBack);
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

  const handleOpenChatWithFamilyMember = useCallback(
    async (member: FamilyMembership) => {
      const conversationId = await chat.openConversationWithPeer(member.peerUserId, {
        username: member.peerUsername,
        displayName: member.peerDisplayName,
        isFriend: false,
      });
      if (conversationId) {
        handleOpenConversationRoute();
      } else {
        setActiveRoute('chat');
      }
    },
    [chat, handleOpenConversationRoute]
  );

  const familyMapMember = family.viewer.viewedMember ?? (
    family.viewer.viewedMemberUserId
      ? family.parentMemberships.find((item) => item.peerUserId === family.viewer.viewedMemberUserId) ?? null
      : null
  );

  const familyPeerIdSet = useMemo(() => new Set(family.familyPeerIds), [family.familyPeerIds]);

  const viewedFamilyNormalShareSession = useMemo(() => {
    if (!family.viewer.viewedMemberUserId) return null;
    return selectConversationLocationShareSession(
      chat.locationShareSessions,
      family.viewer.viewedMemberUserId,
      Date.now(),
      familyPeerIdSet
    );
  }, [chat.locationShareSessions, family.viewer.viewedMemberUserId, familyPeerIdSet]);

  const activeNormalShareForViewedFamilyMember =
    viewedFamilyNormalShareSession?.isActive && viewedFamilyNormalShareSession.status === 'active'
      ? viewedFamilyNormalShareSession
      : null;

  const isFamilyViewedMemberPaused = Boolean(
    familyMapMember?.isLocationPaused ?? family.viewer.snapshot?.isLocationPaused
  );

  const familyViewerLocations = useMemo<LiveLocation[]>(() => {
    if (!family.viewer.viewedMemberUserId) return [];
    const list: LiveLocation[] = [];
    const snap = family.viewer.snapshot;
    if (
      snap &&
      !isFamilyViewedMemberPaused &&
      hasValidFamilyCoordinates(snap)
    ) {
      list.push({
        userId: snap.subjectUserId,
        latitude: snap.latitude!,
        longitude: snap.longitude!,
        accuracyMeters: snap.accuracyMeters ?? null,
        heading: snap.heading,
        speedMetersPerSecond: snap.speedMetersPerSecond,
        capturedAt: snap.capturedAt ?? snap.updatedAt ?? snap.serverNow,
        updatedAt: snap.updatedAt ?? snap.serverNow,
      });
    }
    if (auth.state.userId && family.viewer.viewerLocalPosition) {
      list.push({
        userId: auth.state.userId,
        latitude: family.viewer.viewerLocalPosition.latitude,
        longitude: family.viewer.viewerLocalPosition.longitude,
        accuracyMeters: family.viewer.viewerLocalPosition.accuracyMeters,
        heading: null,
        speedMetersPerSecond: null,
        capturedAt: family.viewer.viewerLocalPosition.capturedAt,
        updatedAt: family.viewer.viewerLocalPosition.capturedAt,
      });
    }
    return list;
  }, [
    auth.state.userId,
    family.viewer.snapshot,
    family.viewer.viewedMemberUserId,
    family.viewer.viewerLocalPosition,
    isFamilyViewedMemberPaused,
  ]);

  return (
    <NavShell
      activeRoute={activeRoute}
      hideNavigation={activeRoute === 'conversation' || activeRoute === 'group-ride-live'}
      isRecording={isRecording}
      journeyCount={journeys.length}
      hasUnreadChat={notifications.hasUnreadChat}
      hasPendingFriendRequests={notifications.hasPendingFriendRequests}
      pendingLocationRequestCount={notifications.pendingLocationRequestCount}
      hasActiveLocationSharing={notifications.hasActiveLocationSharing}
      theme={settings.theme}
      visualTheme={settings.visualTheme}
      design3Background={settings.design3Background}
      design3Surface={settings.design3Surface}
      onNavigate={handleNavigate}
      onToggleTheme={handleToggleTheme}
    >
      {activeRoute === 'live' && (
        <LiveTrackingScreen
          tracking={tracking}
          theme={settings.theme}
          unit={settings.unit}
          devTestMode={devTestMode}
          onToggleTheme={handleToggleTheme}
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

      {activeRoute === 'discover' && (
        <DiscoverScreen
          onOpenFeature={(featureId) => {
            if (featureId === 'group-ride') {
              setActiveRoute('group-ride');
            }
          }}
        />
      )}

      {activeRoute === 'group-ride' && (
        <GroupRideDashboardScreen
          activeRides={[]}
          recentRides={[]}
          unit={settings.unit}
          onBackToDiscover={() => setActiveRoute('discover')}
          onOpenCreateRide={() => setActiveRoute('group-ride-create')}
          onOpenJoinRide={() => setActiveRoute('group-ride-join')}
          onOpenActiveRide={(ride) => {
            setGroupRideLobbySession(ride);
            setActiveRoute('group-ride-lobby');
          }}
        />
      )}

      {activeRoute === 'group-ride-create' && (
        <CreateRideScreen
          auth={auth.state}
          onCancel={() => setActiveRoute('group-ride')}
          onContinueToLobbyPreview={(input) => {
            const draftLobby = createDraftGroupRideLobby(input, auth.state);
            setGroupRideLobbySession(draftLobby);
            setActiveRoute('group-ride-lobby');
          }}
        />
      )}

      {activeRoute === 'group-ride-join' && (
        <JoinRideScreen
          auth={auth.state}
          onBack={() => setActiveRoute('group-ride')}
          onOpenProfile={() => setActiveRoute('profile')}
        />
      )}

      {activeRoute === 'group-ride-lobby' && groupRideLobbySession && (
        <RideLobbyScreen
          ride={groupRideLobbySession}
          currentUserId={resolveCurrentRiderIdentity(auth.state).userId}
          onBack={() => setActiveRoute('group-ride')}
          onStartRide={() => {
            setGroupRideLiveOrigin('group-ride-lobby');
            setActiveRoute('group-ride-live');
          }}
          onLeaveRide={() => {
            setGroupRideLobbySession(null);
            setActiveRoute('group-ride');
          }}
        />
      )}

      {activeRoute === 'group-ride-live' && groupRideLobbySession && (
        <Suspense fallback={null}>
          <GroupRideMapScreen
            ride={groupRideLobbySession}
            currentUserId={resolveCurrentRiderIdentity(auth.state).userId}
            theme={settings.theme}
            onBack={() => setActiveRoute(groupRideLiveOrigin)}
            onEndRide={() => {
              setGroupRideLobbySession(null);
              setActiveRoute('group-ride');
            }}
          />
        </Suspense>
      )}

      {activeRoute === 'chat' && (
        <ChatScreen
          auth={auth.state}
          theme={settings.theme}
          sharedLocation={sharedLocation}
          conversations={chat.conversations}
          friends={friends.friends}
          familyPeerLookup={family.familyPeerLookup}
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
          onOpenConversationWithPeer={chat.openConversationWithPeer}
          onLoadOlderMessages={chat.loadOlderMessages}
          onSendMessage={chat.sendMessage}
          onSendVoiceMessage={chat.sendVoiceMessage}
          onResolveVoiceUrl={chat.resolveVoiceUrl}
          onSendVideoMessage={chat.sendVideoMessage}
          onResolveVideoUrl={chat.resolveVideoUrl}
          onSendAttachmentMessages={chat.sendAttachmentMessages}
          onResolveAttachmentUrl={chat.resolveAttachmentUrl}
          onOpenAttachmentLocalCopy={chat.openAttachmentLocalCopy}
          onSaveAttachmentToDevice={chat.saveAttachmentToDevice}
          onRetryMediaMessage={chat.retryMediaMessage}
          onDiscardFailedMediaMessage={chat.discardFailedMediaMessage}
          onToggleReaction={chat.toggleMessageReaction}
          onDeleteMessage={chat.deleteMessage}
          onDeleteConversation={chat.deleteConversation}
          onSetConversationMute={chat.setConversationMute}
          onRemoveFriend={friends.removeFriend}
          onRequestLocationShare={chat.requestLocationShare}
          onAcceptLocationShare={chat.acceptLocationShare}
          onDeclineLocationShare={chat.declineLocationShare}
          onEndLocationShare={chat.endLocationShare}
          onOpenFamilyMap={family.openFamilyMap}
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
          familyRelationship={
            chat.selectedConversation
              ? family.familyPeerLookup[chat.selectedConversation.peerUserId] ?? null
              : null
          }
          peerPresence={
            chat.selectedConversation &&
            (chat.selectedConversation.isFriend ||
              Boolean(family.familyPeerLookup[chat.selectedConversation.peerUserId]?.isFamilyMember))
              ? chat.presenceByUserId[chat.selectedConversation.peerUserId] ?? null
              : null
          }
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
          onSendVoiceMessage={chat.sendVoiceMessage}
          onResolveVoiceUrl={chat.resolveVoiceUrl}
          onSendVideoMessage={chat.sendVideoMessage}
          onResolveVideoUrl={chat.resolveVideoUrl}
          onSendAttachmentMessages={chat.sendAttachmentMessages}
          onResolveAttachmentUrl={chat.resolveAttachmentUrl}
          onOpenAttachmentLocalCopy={chat.openAttachmentLocalCopy}
          onSaveAttachmentToDevice={chat.saveAttachmentToDevice}
          onRetryMediaMessage={chat.retryMediaMessage}
          onDiscardFailedMediaMessage={chat.discardFailedMediaMessage}
          onToggleReaction={chat.toggleMessageReaction}
          onDeleteMessage={chat.deleteMessage}
          onDeleteConversation={chat.deleteConversation}
          onSetConversationMute={chat.setConversationMute}
          onRemoveFriend={friends.removeFriend}
          onRequestLocationShare={chat.requestLocationShare}
          onAcceptLocationShare={chat.acceptLocationShare}
          onDeclineLocationShare={chat.declineLocationShare}
          onEndLocationShare={chat.endLocationShare}
          onOpenFamilyMap={family.openFamilyMap}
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
          openFamilySignal={openFamilySignal}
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
          family={{
            group: family.group,
            incomingInvitations: family.incomingInvitations,
            outgoingInvitations: family.outgoingInvitations,
            parentMemberships: family.parentMemberships,
            kidMemberships: family.kidMemberships,
            isLoadingLists: family.isLoadingLists,
            searchResult: family.searchResult,
            lastSearchedUsername: family.lastSearchedUsername,
            isSearching: family.isSearching,
            searchError: family.searchError,
            busyActionKey: family.busyActionKey,
            feedback: family.feedback,
            isPublishing: family.isPublishing,
            publisherGpsStage: family.publisherGpsStage,
            permissionStatus: family.permissionStatus,
            lastPublishedAt: family.lastPublishedAt,
            publisherError: family.publisherError,
            publisherRetrying: family.publisherRetrying,
            onCreateOrRenameGroup: family.createOrRenameGroup,
            onSearchCandidate: family.searchCandidate,
            onClearSearch: family.clearSearch,
            onSendInvite: family.sendInvite,
            onCancelInvite: family.cancelInvite,
            onAcceptInviteWithConsent: family.acceptInviteWithConsent,
            onDeclineInvite: family.declineInvite,
            onRemoveOrLeaveMember: family.removeOrLeaveMember,
            onSetMemberLocationPaused: family.setMemberLocationPaused,
            onOpenFamilyMap: family.openFamilyMap,
            onOpenChatWithMember: handleOpenChatWithFamilyMember,
            onClearFeedback: family.clearFeedback,
          }}
        />
      )}

      {family.viewer.viewedMemberUserId && (
        <Suspense fallback={null}>
          <SharedLocationMap
            theme={settings.theme}
            currentUserId={auth.state.userId ?? ''}
            familyMode={{
              membershipId: familyMapMember?.membershipId,
              peerUserId: family.viewer.viewedMemberUserId,
              peerUsername: familyMapMember?.peerUsername ?? 'member',
              peerDisplayName: familyMapMember?.peerDisplayName ?? null,
              groupName: familyMapMember?.groupName ?? 'Family',
              classification: family.viewer.classification,
              isRefreshing: family.viewer.isLoading,
              isLocationPaused: isFamilyViewedMemberPaused,
              isTogglingPause: Boolean(
                familyMapMember && family.busyActionKey === `pause:${familyMapMember.membershipId}`
              ),
              onRefresh: () => void family.refreshViewedMemberLocation(),
              onTogglePause: familyMapMember
                ? (paused: boolean) => family.setMemberLocationPaused(familyMapMember.membershipId, paused)
                : undefined,
              normalLocationShare: activeNormalShareForViewedFamilyMember
                ? {
                    session: activeNormalShareForViewedFamilyMember,
                    isEnding: chat.isSubmittingLocationShare,
                    onEnd: chat.endLocationShare,
                  }
                : undefined,
            }}
            locations={familyViewerLocations}
            isLoading={family.viewer.isLoading}
            isPublishing={false}
            error={family.viewer.error}
            messages={chat.messages}
            isSending={chat.isSending}
            onSendMessage={chat.sendMessage}
            onDeleteMessage={chat.deleteMessage}
            currentConversationId={chat.selectedConversationId ?? ''}
            onBack={family.closeFamilyMap}
            onChatPopupOpenChange={(open) => {
              if (
                open &&
                family.viewer.viewedMemberUserId &&
                chat.selectedConversation?.peerUserId !== family.viewer.viewedMemberUserId
              ) {
                void chat.openConversationWithPeer(family.viewer.viewedMemberUserId, {
                  username: familyMapMember?.peerUsername,
                  displayName: familyMapMember?.peerDisplayName,
                  isFriend: false,
                });
              }
            }}
            renderChatContent={(onClose) => (
              <ConversationScreen
                conversation={
                  chat.selectedConversation?.peerUserId === family.viewer.viewedMemberUserId
                    ? chat.selectedConversation
                    : null
                }
                familyRelationship={
                  family.familyPeerLookup[family.viewer.viewedMemberUserId!] ?? null
                }
                peerPresence={
                  chat.presenceByUserId[family.viewer.viewedMemberUserId!] ?? null
                }
                isOpeningConversation={chat.isOpeningConversation}
                currentUserId={auth.state.userId}
                theme={settings.theme}
                sharedLocation={sharedLocation}
                messages={
                  chat.selectedConversation?.peerUserId === family.viewer.viewedMemberUserId
                    ? chat.messages
                    : []
                }
                isLoadingMessages={chat.isLoadingMessages}
                isLoadingOlder={chat.isLoadingOlder}
                hasMoreMessages={chat.hasMoreMessages}
                isSending={chat.isSending}
                error={chat.error}
                locationShareSession={viewedFamilyNormalShareSession}
                isSubmittingLocationShare={chat.isSubmittingLocationShare}
                locationShareError={chat.locationShareError}
                showActiveLocationCardInPopup
                onLoadOlder={chat.loadOlderMessages}
                onSendMessage={chat.sendMessage}
                onSendVoiceMessage={chat.sendVoiceMessage}
                onResolveVoiceUrl={chat.resolveVoiceUrl}
                onSendVideoMessage={chat.sendVideoMessage}
                onResolveVideoUrl={chat.resolveVideoUrl}
                onSendAttachmentMessages={chat.sendAttachmentMessages}
                onResolveAttachmentUrl={chat.resolveAttachmentUrl}
                onOpenAttachmentLocalCopy={chat.openAttachmentLocalCopy}
                onSaveAttachmentToDevice={chat.saveAttachmentToDevice}
                onRetryMediaMessage={chat.retryMediaMessage}
                onDiscardFailedMediaMessage={chat.discardFailedMediaMessage}
                onToggleReaction={chat.toggleMessageReaction}
                onDeleteMessage={chat.deleteMessage}
                onRequestLocationShare={chat.requestLocationShare}
                onAcceptLocationShare={chat.acceptLocationShare}
                onDeclineLocationShare={chat.declineLocationShare}
                onEndLocationShare={chat.endLocationShare}
                onClearError={chat.clearError}
                onClearLocationShareError={chat.clearLocationShareError}
                onPopupClose={onClose}
              />
            )}
          />
        </Suspense>
      )}
    </NavShell>
  );
}
