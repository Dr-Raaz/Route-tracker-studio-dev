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
import { GroupRideHistoryDetailsScreen } from './features/groupRide/GroupRideHistoryDetailsScreen';
import { JoinRideScreen } from './features/groupRide/JoinRideScreen';
import { RideLobbyScreen } from './features/groupRide/RideLobbyScreen';
import {
  resolveCurrentRiderIdentity,
  resolveDiscoverBackAction,
} from './features/groupRide/groupRideLogic';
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
import { useGroupRide, type GroupRideLocalFixPayload } from './hooks/useGroupRide';
import { useGroupRideLiveLocations } from './hooks/useGroupRideLiveLocations';
import { useGroupRideAlerts } from './hooks/useGroupRideAlerts';
import { syncGroupRideVoiceSettings } from './services/groupRide/groupRideVoiceService';
import type {
  GroupRideAlertUpdatedEvent,
  GroupRideLocationUpdatedEvent,
} from './services/realtime/userRealtimeChannel';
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
  const {
    settings,
    loaded: settingsLoaded,
    updateSettings,
    persistenceError: settingsPersistenceError,
  } = useSettings();

  const authenticatedUserId = auth.state.phase === 'authenticated' ? auth.state.userId : null;
  useEffect(() => {
    if (!authenticatedUserId || !settingsLoaded) return;
    void syncGroupRideVoiceSettings({
      enabled: settings.groupRideVoiceAnnouncementsEnabled,
      alertsEnabled: settings.groupRideVoiceAlertAnnouncementsEnabled,
      statusEnabled: settings.groupRideVoiceStatusAnnouncementsEnabled,
    });
  }, [
    authenticatedUserId,
    settingsLoaded,
    settings.groupRideVoiceAnnouncementsEnabled,
    settings.groupRideVoiceAlertAnnouncementsEnabled,
    settings.groupRideVoiceStatusAnnouncementsEnabled,
  ]);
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
  const [selectedGroupRideHistoryId, setSelectedGroupRideHistoryId] = useState<string | null>(null);
  const [isSharedMapOpen, setIsSharedMapOpen] = useState(false);
  const [groupRideLiveOrigin, setGroupRideLiveOrigin] = useState<'group-ride-lobby' | 'group-ride'>('group-ride-lobby');
  const groupRideLiveOriginRef = useRef<'group-ride-lobby' | 'group-ride'>(groupRideLiveOrigin);
  groupRideLiveOriginRef.current = groupRideLiveOrigin;
  const family = useFamily(auth.state);
  const [groupRideRealtimeVersion, setGroupRideRealtimeVersion] = useState(0);
  const groupRideLocalFixHandlerRef = useRef<((fix: GroupRideLocalFixPayload) => void) | null>(null);
  const handleGroupRideLocalFix = useCallback((fix: GroupRideLocalFixPayload) => {
    groupRideLocalFixHandlerRef.current?.(fix);
  }, []);
  const groupRide = useGroupRide(auth.state, { onLocalFix: handleGroupRideLocalFix });
  const groupRideLive = useGroupRideLiveLocations({
    ride: groupRide.selectedRide,
    currentUserId: auth.state.phase === 'authenticated' ? auth.state.userId : null,
    isAuthenticated: auth.state.phase === 'authenticated',
    isMapVisible: activeRoute === 'group-ride-live',
    realtimeReconnectVersion: groupRideRealtimeVersion,
  });
  const groupRideAlerts = useGroupRideAlerts({
    ride: groupRide.selectedRide,
    currentUserId: auth.state.phase === 'authenticated' ? auth.state.userId : null,
    isAuthenticated: auth.state.phase === 'authenticated',
    realtimeReconnectVersion: groupRideRealtimeVersion,
    muteNotificationSounds: settings.muteNotificationSounds,
    participantLocations: groupRideLive.locationsByUserId,
  });
  const pendingGroupRideAlertFocusRef = useRef<{ rideId: string; alertId: string } | null>(null);
  groupRideLocalFixHandlerRef.current = groupRideLive.upsertLocalFix;
  const handleGroupRideRealtimeSubscribed = useCallback(() => {
    setGroupRideRealtimeVersion((v) => v + 1);
  }, []);
  const handleGroupRideLocationUpdated = useCallback(
    (event: GroupRideLocationUpdatedEvent) => {
      groupRideLive.handleLocationBroadcast(event);
    },
    [groupRideLive.handleLocationBroadcast]
  );
  const handleGroupRideAlertUpdated = useCallback(
    (event: GroupRideAlertUpdatedEvent) => {
      groupRideAlerts.handleAlertBroadcast(event);
    },
    [groupRideAlerts.handleAlertBroadcast]
  );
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
    groupRide: {
      reconcile: groupRide.reconcile,
      onLocationUpdated: handleGroupRideLocationUpdated,
      onAlertUpdated: handleGroupRideAlertUpdated,
      onRealtimeSubscribed: handleGroupRideRealtimeSubscribed,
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
    const payload = pendingPushNotification;
    const destination = getAndroidPushNotificationDestination(payload);
    setPendingPushNotification(null);
    if (destination === 'family') {
      setActiveRoute('profile');
      setOpenFamilySignal((value) => value + 1);
    } else if (destination === 'group-ride') {
      groupRide.reconcile();
      if (payload.groupRideId && payload.groupRideAlertId) {
        pendingGroupRideAlertFocusRef.current = {
          rideId: payload.groupRideId,
          alertId: payload.groupRideAlertId,
        };
      }
      if (payload.groupRideId) {
        groupRide.selectRide(payload.groupRideId);
        const matched = groupRide.activeRides.find((r) => r.id === payload.groupRideId);
        if (matched) {
          if (matched.status === 'active') {
            setGroupRideLiveOrigin('group-ride');
            setActiveRoute('group-ride-live');
          } else {
            setActiveRoute('group-ride-lobby');
          }
          return;
        }
      }
      setActiveRoute('group-ride');
    } else if (destination) {
      setActiveRoute(destination);
    }
  }, [auth.state.phase, groupRide, pendingPushNotification]);

  // Complete alert deep-link focus once the target Group Ride is selected and active.
  useEffect(() => {
    const pending = pendingGroupRideAlertFocusRef.current;
    if (!pending) return;
    if (groupRide.selectedRide?.id !== pending.rideId) {
      const matched = groupRide.activeRides.find((r) => r.id === pending.rideId);
      if (matched && matched.status === 'active') {
        groupRide.selectRide(matched.id);
        setGroupRideLiveOrigin('group-ride');
        setActiveRoute('group-ride-live');
      }
      return;
    }
    if (groupRide.selectedRide.status === 'active') {
      pendingGroupRideAlertFocusRef.current = null;
      groupRideAlerts.focusAlert(pending.alertId);
      void groupRideAlerts.refreshNow();
      setGroupRideLiveOrigin('group-ride');
      setActiveRoute('group-ride-live');
    }
  }, [groupRide, groupRideAlerts]);

  // Recover gracefully if the selected ride disappears (e.g., leader ended ride or session signed out).
  useEffect(() => {
    if (
      (activeRoute === 'group-ride-lobby' || activeRoute === 'group-ride-live') &&
      !groupRide.selectedRide &&
      !groupRide.isLoadingRides
    ) {
      setActiveRoute('group-ride');
    }
  }, [activeRoute, groupRide.isLoadingRides, groupRide.selectedRide]);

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

      if (activeRouteRef.current === 'group-ride-history-details') {
        setActiveRoute('group-ride');
        setSelectedGroupRideHistoryId(null);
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
          auth={auth.state}
          activeRides={groupRide.activeRides}
          recentRides={[]}
          localRideRecords={groupRide.localRideRecords}
          isLoadingLocalHistory={groupRide.isLoadingLocalHistory}
          localHistoryError={groupRide.localHistoryError}
          localRecordingRideId={groupRide.localRecordingRideId}
          pendingInvitationCount={groupRide.myInvitations.length}
          isLoadingRides={groupRide.isLoadingRides}
          error={groupRide.error}
          unit={settings.unit}
          onBackToDiscover={() => setActiveRoute('discover')}
          onOpenCreateRide={() => {
            groupRide.clearError();
            setActiveRoute('group-ride-create');
          }}
          onOpenJoinRide={() => {
            groupRide.clearError();
            setActiveRoute('group-ride-join');
          }}
          onOpenLocalHistory={(rideId) => {
            setSelectedGroupRideHistoryId(rideId);
            setActiveRoute('group-ride-history-details');
          }}
          onRetryLocalHistory={() => {
            void groupRide.refreshLocalHistory();
          }}
          onFinalizeInterruptedRecord={groupRide.finalizeInterruptedLocalRide}
          onRefreshRides={groupRide.reconcile}
          onOpenProfile={() => setActiveRoute('profile')}
          onOpenActiveRide={(ride) => {
            groupRide.clearError();
            groupRide.selectRide(ride.id);
            if (ride.status === 'active') {
              groupRide.enterTrackingExperience(ride.id);
              setGroupRideLiveOrigin('group-ride');
              setActiveRoute('group-ride-live');
            } else {
              setActiveRoute('group-ride-lobby');
            }
          }}
        />
      )}

      {activeRoute === 'group-ride-create' && (
        <CreateRideScreen
          auth={auth.state}
          isSubmitting={groupRide.busyActionKey === 'create-ride'}
          serverError={groupRide.error}
          onCancel={() => {
            groupRide.clearError();
            setActiveRoute('group-ride');
          }}
          onOpenProfile={() => setActiveRoute('profile')}
          onCheckUsernameAvailability={groupRide.checkUsernameAvailability}
          onCreateRide={async (input) => {
            await groupRide.createRide(input);
            setActiveRoute('group-ride-lobby');
          }}
        />
      )}

      {activeRoute === 'group-ride-join' && (
        <JoinRideScreen
          auth={auth.state}
          myInvitations={groupRide.myInvitations}
          myJoinRequests={groupRide.myJoinRequests}
          busyActionKey={groupRide.busyActionKey}
          serverError={groupRide.error}
          onBack={() => {
            groupRide.clearError();
            setActiveRoute('group-ride');
          }}
          onOpenProfile={() => setActiveRoute('profile')}
          onPreviewByCredentials={groupRide.previewByCredentials}
          onRequestJoin={groupRide.requestJoin}
          onCancelJoinRequest={groupRide.cancelMyJoinRequest}
          onRespondInvitation={groupRide.respondToFriendInvitation}
          onOpenJoinedRide={(rideId) => {
            groupRide.selectRide(rideId);
            const matched = groupRide.activeRides.find((r) => r.id === rideId);
            if (matched?.status === 'active') {
              groupRide.enterTrackingExperience(matched.id);
              setGroupRideLiveOrigin('group-ride');
              setActiveRoute('group-ride-live');
            } else {
              setActiveRoute('group-ride-lobby');
            }
          }}
        />
      )}

      {activeRoute === 'group-ride-lobby' && groupRide.selectedRide && (
        <RideLobbyScreen
          ride={groupRide.selectedRide}
          currentUserId={resolveCurrentRiderIdentity(auth.state).userId}
          friends={friends.friends}
          joinRequests={groupRide.joinRequests}
          rideInvitations={groupRide.rideInvitations}
          busyActionKey={groupRide.busyActionKey}
          error={groupRide.error}
          onBack={() => {
            groupRide.clearError();
            setActiveRoute('group-ride');
          }}
          onAssignSweep={groupRide.assignSweep}
          onTransferLeader={groupRide.transferLeader}
          onSetReadiness={groupRide.setReadiness}
          onRemoveParticipant={groupRide.removeParticipant}
          onRespondJoinRequest={groupRide.respondToJoinRequest}
          onInviteFriends={groupRide.inviteFriends}
          onCancelRideInvitation={groupRide.cancelRideFriendInvitation}
          onUpdateJoiningSettings={groupRide.updateJoiningSettings}
          onUpdateCredentials={groupRide.updateCredentials}
          onStartRide={async () => {
            const ride = groupRide.selectedRide;
            if (!ride) return;
            if (ride.status === 'lobby') {
              await groupRide.startRide(ride.id);
            }
            groupRide.enterTrackingExperience(ride.id);
            setGroupRideLiveOrigin('group-ride-lobby');
            setActiveRoute('group-ride-live');
          }}
          onLeaveRide={async () => {
            const ride = groupRide.selectedRide;
            if (!ride) return;
            await groupRide.leaveRide(ride.id);
            setActiveRoute('group-ride');
          }}
        />
      )}

      {activeRoute === 'group-ride-live' && groupRide.selectedRide && (
        <Suspense fallback={null}>
          <GroupRideMapScreen
            ride={groupRide.selectedRide}
            currentUserId={resolveCurrentRiderIdentity(auth.state).userId}
            theme={settings.theme}
            localRecordingActive={groupRide.localRecordingRideId === groupRide.selectedRide.id}
            recordingError={groupRide.recordingError}
            trackingStatus={groupRide.trackingStatus}
            participantLocations={groupRideLive.locationsByUserId}
            liveSyncStatus={groupRideLive.syncStatus}
            liveSyncError={groupRideLive.syncError}
            liveNowMs={groupRideLive.nowMs}
            onRefreshLiveLocations={() => {
              void groupRideLive.refreshNow();
            }}
            alerts={groupRideAlerts.alerts}
            dismissedAlertIds={groupRideAlerts.dismissedAlertIds}
            focusedAlertId={groupRideAlerts.focusedAlertId}
            alertsNowMs={groupRideAlerts.nowMs}
            alertSendingKind={groupRideAlerts.sendingKind}
            acknowledgingAlertIds={groupRideAlerts.acknowledgingIds}
            resolvingAlertIds={groupRideAlerts.resolvingIds}
            alertError={groupRideAlerts.lastError}
            alertErrorKind={groupRideAlerts.lastErrorKind}
            alertFeedback={groupRideAlerts.lastFeedback}
            alertSyncError={groupRideAlerts.syncError}
            isLoadingAlerts={groupRideAlerts.isLoadingAlerts}
            onSendAlert={(kind) => groupRideAlerts.sendAlert(kind)}
            onRetryAlertSend={() => groupRideAlerts.retryLastFailedSend()}
            onRefreshAlerts={() => {
              void groupRideAlerts.refreshNow();
            }}
            onAcknowledgeAlert={(alertId) => groupRideAlerts.acknowledgeAlert(alertId)}
            onResolveSosAlert={(alertId) => groupRideAlerts.resolveSos(alertId)}
            onDismissAlertBanner={groupRideAlerts.dismissAlertBanner}
            onClearAlertFeedback={groupRideAlerts.clearFeedback}
            onClearAlertError={groupRideAlerts.clearError}
            onRequestLocationPermission={() => {
              void groupRide.requestLocationPermissionAndRetry();
            }}
            onRetryRecording={() => {
              void groupRide.retryLocalRecording();
            }}
            onBack={() => {
              groupRide.enterTrackingExperience(null);
              setActiveRoute(groupRideLiveOrigin);
            }}
            isEndingRide={
              groupRide.busyActionKey === `end-ride:${groupRide.selectedRide.id}` ||
              groupRide.busyActionKey === `leave-ride:${groupRide.selectedRide.id}`
            }
            onEndRide={async () => {
              const ride = groupRide.selectedRide;
              if (!ride) return;
              await groupRide.endRide(ride.id);
              groupRide.enterTrackingExperience(null);
              setActiveRoute('group-ride');
            }}
            onLeaveRide={async () => {
              const ride = groupRide.selectedRide;
              if (!ride) return;
              await groupRide.leaveRide(ride.id);
              groupRide.enterTrackingExperience(null);
              setActiveRoute('group-ride');
            }}
          />
        </Suspense>
      )}

      {activeRoute === 'group-ride-history-details' && selectedGroupRideHistoryId && (
        <GroupRideHistoryDetailsScreen
          rideId={selectedGroupRideHistoryId}
          userId={auth.state.phase === 'authenticated' ? auth.state.userId : null}
          activeRecordingRideId={groupRide.localRecordingRideId}
          theme={settings.theme}
          unit={settings.unit}
          onBack={() => {
            setActiveRoute('group-ride');
            setSelectedGroupRideHistoryId(null);
          }}
          onFinalizeInterruptedRecord={groupRide.finalizeInterruptedLocalRide}
          onDeleteRecord={groupRide.deleteLocalRideHistory}
        />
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
