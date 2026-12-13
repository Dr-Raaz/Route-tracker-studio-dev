import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import type { LocationShareSession, LiveLocation } from '../services/locationSharing/locationSharingService';
import {
  getLiveLocations,
  getLocationSharingErrorDiagnostics,
  getLocationSharePauseStates,
  LocationSharingRpcError,
  setLocationSharePaused,
  publishLiveLocation,
} from '../services/locationSharing/locationSharingService';
import { supabaseClient } from '../services/supabase/client';
import { platformSharedLocationProvider } from '../services/gps/GpsProvider';
import {
  createWaylineListenerRegistry,
  mapWaylinePermissionStatus,
  WaylineTracking,
} from '../services/gps/WaylineTrackingPlugin';
import type { GpsError, GpsPermissionStatus } from '../types/gps';
import { subscribeAppForegroundResume } from '../utils/platform';
import {
  createNotificationPauseSyncCoordinator,
  createSerializedAsyncQueue,
  deriveNotificationStoppedChatSessionIds,
  ensureNativeShareLocationPermission,
  evaluateNativeChatStatusEvent,
  mapNativeStatusToChatDiagnostics,
  resolveNativeSupabaseCredentials,
  shouldStartNativeChatLiveShare,
} from './nativeLiveShareLogic';
import {
  composeSharedLocationErrorMessages,
  computeMaxAcceptedAtMs,
  createPublishSampleTrackerState,
  evaluatePublishSample,
  LIVE_LOCATION_VIEWER_POLL_INTERVAL_MS,
  recordPublishedSample,
  shouldPollPauseStates,
  shouldPollSharedLocationViewer,
  shouldPublishSharedLocation,
  type SharedLocationDiagnostics,
  type SharedLocationGpsStage,
  type SharedLocationPublishStage,
  type SharedLocationRetrievalStage,
  type SharedLocationStageError,
} from './sharedLocationLogic';

export interface SharedLocationState {
  locations: LiveLocation[];
  isPublishing: boolean;
  isLoading: boolean;
  error: string | null;
  diagnostics: SharedLocationDiagnostics;
  pauseStates: Record<string, boolean>;
  isOwnLocationPaused: boolean;
  permissionStatus: GpsPermissionStatus;
  setLocationPaused: (paused: boolean) => Promise<boolean>;
}

function toGpsStageError(gpsError: GpsError): SharedLocationStageError {
  const message =
    gpsError.code === 'PERMISSION_DENIED'
      ? 'Location permission is blocked. Allow precise location access in Android settings to share your position.'
      : gpsError.message || 'Could not get your location. Check GPS signal and try again.';
  return {
    message,
    diagnosticTag: `gps · ${gpsError.code}`,
  };
}

function logLiveLocationDiagnostic(
  stage: 'publish' | 'retrieve' | 'pause',
  diag: ReturnType<typeof getLocationSharingErrorDiagnostics>
): void {
  console.warn('[LiveLocation]', {
    stage,
    operation: diag.operation ?? 'unknown',
    code: diag.code ?? null,
    status: diag.status ?? null,
    category: diag.category,
  });
}

export function useSharedLocation(
  session: LocationShareSession | null,
  currentUserId: string | null,
  refreshEnabled: boolean,
  activeSessions: readonly LocationShareSession[] = session ? [session] : [],
  pauseInvalidationVersion = 0
): SharedLocationState {
  const [locations, setLocations] = useState<LiveLocation[]>([]);
  const [isPublishing, setIsPublishing] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [gpsStage, setGpsStage] = useState<SharedLocationGpsStage>('idle');
  const [gpsError, setGpsError] = useState<SharedLocationStageError | null>(null);
  const [publishStage, setPublishStage] = useState<SharedLocationPublishStage>('idle');
  const [publishError, setPublishError] = useState<SharedLocationStageError | null>(null);
  const [retrievalStage, setRetrievalStage] = useState<SharedLocationRetrievalStage>('idle');
  const [retrievalError, setRetrievalError] = useState<SharedLocationStageError | null>(null);
  const [pauseError, setPauseError] = useState<SharedLocationStageError | null>(null);
  const [hasCompletedInitialRead, setHasCompletedInitialRead] = useState(false);
  const [pauseStates, setPauseStates] = useState<Record<string, boolean>>({});
  const [pauseRevision, setPauseRevision] = useState(0);
  const [permissionStatus, setPermissionStatus] = useState<GpsPermissionStatus>('unknown');
  const [locationServicesEnabled, setLocationServicesEnabled] = useState(true);
  const [resumeRevision, setResumeRevision] = useState(0);
  const [webRetryRevision, setWebRetryRevision] = useState(0);
  const [isPageVisible, setIsPageVisible] = useState(() =>
    typeof document === 'undefined' ? true : document.visibilityState !== 'hidden'
  );
  const publishTrackerRef = useRef(createPublishSampleTrackerState());
  const publishInFlightRef = useRef(false);
  const hasLoadedLocationsRef = useRef(false);
  const viewerRefreshRef = useRef<(() => void) | null>(null);
  const permissionStatusRef = useRef<GpsPermissionStatus>('unknown');
  permissionStatusRef.current = permissionStatus;
  const nativeChatQueueRef = useRef(createSerializedAsyncQueue());
  const nativeChatGenRef = useRef(0);
  const notificationStoppedIdsRef = useRef<Set<string>>(new Set());
  const pauseSyncCoordinatorRef = useRef(createNotificationPauseSyncCoordinator(currentUserId));
  const nativeChatWasBlockedRef = useRef(false);
  const currentUserIdRef = useRef<string | null>(null);
  currentUserIdRef.current = currentUserId;

  const publishableSessions = activeSessions.filter((item) => item.isActive && item.status === 'active');
  const publishableSessionIds = publishableSessions.map((item) => item.sessionId).sort().join('|');
  const publishableSessionIdsListRef = useRef<string[]>([]);
  publishableSessionIdsListRef.current = publishableSessions.map((item) => item.sessionId);
  const ownPausedSessionIds = publishableSessions
    .filter((item) => pauseStates[`${item.sessionId}:${currentUserId}`])
    .map((item) => item.sessionId)
    .sort()
    .join('|');

  useEffect(() => {
    notificationStoppedIdsRef.current.clear();
    pauseSyncCoordinatorRef.current.resetForUser(currentUserId);
    nativeChatWasBlockedRef.current = false;
  }, [currentUserId]);

  useEffect(() => {
    const activeIds = publishableSessions.map((item) => item.sessionId);
    const activeSet = new Set(activeIds);
    for (const id of [...notificationStoppedIdsRef.current]) {
      if (!activeSet.has(id)) {
        notificationStoppedIdsRef.current.delete(id);
      }
    }
    pauseSyncCoordinatorRef.current.pruneToActiveSessions(currentUserIdRef.current, activeIds);
  }, [publishableSessionIds]);

  const applyNotificationStoppedSessions = useCallback((stoppedIds: readonly string[]) => {
    if (stoppedIds.length === 0) return false;
    const uid = currentUserIdRef.current;
    let added = false;
    for (const id of stoppedIds) {
      if (!notificationStoppedIdsRef.current.has(id)) {
        notificationStoppedIdsRef.current.add(id);
        added = true;
      }
      if (supabaseClient && uid) {
        void pauseSyncCoordinatorRef.current.syncSessionPause({
          userId: uid,
          sessionId: id,
          sync: () => setLocationSharePaused(supabaseClient!, id, true),
        });
      }
    }
    if (uid) {
      setPauseStates((current) => {
        let changed = false;
        const next = { ...current };
        for (const id of stoppedIds) {
          const key = `${id}:${uid}`;
          if (!next[key]) {
            next[key] = true;
            changed = true;
          }
        }
        return changed ? next : current;
      });
    }
    if (added) {
      setPauseRevision((value) => value + 1);
    }
    return added;
  }, []);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const handleVisibilityChange = () => {
      setIsPageVisible(document.visibilityState !== 'hidden');
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, []);

  const setLocationPaused = useCallback(async (paused: boolean): Promise<boolean> => {
    if (!session?.sessionId || !supabaseClient) return false;
    try {
      await setLocationSharePaused(supabaseClient, session.sessionId, paused);
      if (!paused) {
        notificationStoppedIdsRef.current.delete(session.sessionId);
        pauseSyncCoordinatorRef.current.clearSession(currentUserIdRef.current, session.sessionId);
        nativeChatWasBlockedRef.current = true;
      }
      setPauseError(null);
      setPauseStates((current) => ({ ...current, [`${session.sessionId}:${currentUserId}`]: paused }));
      setPauseRevision((value) => value + 1);
      return true;
    } catch (err) {
      const diag = getLocationSharingErrorDiagnostics(err, 'set_location_share_paused');
      logLiveLocationDiagnostic('pause', diag);
      setPauseError({
        message: diag.userMessage,
        diagnosticTag: diag.diagnosticTag,
      });
      return false;
    }
  }, [session?.sessionId, currentUserId]);

  useEffect(() => {
    let active = true;
    if (publishableSessions.length > 0 && currentUserId) {
      if (Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android') {
        void WaylineTracking.checkPermissions()
          .then((nativePerm) => {
            if (!active) return;
            setPermissionStatus(mapWaylinePermissionStatus(nativePerm));
            setLocationServicesEnabled(nativePerm.locationServicesEnabled);
          })
          .catch(() => {
            if (active) setPermissionStatus('unknown');
          });
      } else {
        void platformSharedLocationProvider.checkPermission().then((status) => {
          if (active) setPermissionStatus(status);
        }).catch(() => {
          if (active) setPermissionStatus('unknown');
        });
      }
    } else {
      setPermissionStatus('unknown');
    }
    return () => { active = false; };
  }, [currentUserId, publishableSessionIds, isPageVisible]);

  // Refresh permissions, Location services status, and native status when returning from OS Settings.
  useEffect(() => {
    if (!currentUserId || publishableSessions.length === 0) return;
    let active = true;
    const retryUnsyncedStopsOnEvent = () => {
      if (!active) return;
      if (notificationStoppedIdsRef.current.size > 0) {
        applyNotificationStoppedSessions([...notificationStoppedIdsRef.current]);
      }
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('online', retryUnsyncedStopsOnEvent);
    }
    const unsubscribe = subscribeAppForegroundResume(() => {
      if (!active) return;
      retryUnsyncedStopsOnEvent();
      if (Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android') {
        void WaylineTracking.checkPermissions()
          .then((nativePerm) => {
            if (!active) return;
            setPermissionStatus(mapWaylinePermissionStatus(nativePerm));
            setLocationServicesEnabled(nativePerm.locationServicesEnabled);
            setResumeRevision((value) => value + 1);
          })
          .catch(() => {
            if (active) setResumeRevision((value) => value + 1);
          });
        void WaylineTracking.getLiveSharingStatus()
          .then((snapshot) => {
            if (!active) return;
            if (typeof snapshot.locationServicesEnabled === 'boolean') {
              setLocationServicesEnabled(snapshot.locationServicesEnabled);
            }
            const stoppedIds = deriveNotificationStoppedChatSessionIds(
              snapshot,
              publishableSessionIdsListRef.current
            );
            const combined = [...new Set([...stoppedIds, ...notificationStoppedIdsRef.current])];
            if (combined.length > 0) {
              applyNotificationStoppedSessions(combined);
            }
          })
          .catch(() => undefined);
      } else {
        void platformSharedLocationProvider
          .checkPermission()
          .then((status) => {
            if (!active) return;
            const prev = permissionStatusRef.current;
            setPermissionStatus(status);
            if (
              (prev === 'denied' || prev === 'unknown') &&
              (status === 'granted' || status === 'approximate')
            ) {
              setWebRetryRevision((value) => value + 1);
            }
          })
          .catch(() => undefined);
      }
    });

    return () => {
      active = false;
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', retryUnsyncedStopsOnEvent);
      }
      unsubscribe();
    };
  }, [applyNotificationStoppedSessions, currentUserId, publishableSessionIds]);

  const unpausedSessions = publishableSessions.filter(
    (item) =>
      !pauseStates[`${item.sessionId}:${currentUserId}`] &&
      !notificationStoppedIdsRef.current.has(item.sessionId)
  );
  const hasActiveChatSessionsRef = useRef(false);
  hasActiveChatSessionsRef.current = Boolean(currentUserId) && publishableSessions.length > 0;
  const unpausedSessionIdsRef = useRef<string[]>([]);
  unpausedSessionIdsRef.current = currentUserId ? unpausedSessions.map((item) => item.sessionId) : [];

  // Observe real native GPS/HTTP live-share stages.
  useEffect(() => {
    if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') return;
    let active = true;
    const listeners = createWaylineListenerRegistry();

    void listeners.register('liveShareStatusChanged', () =>
      WaylineTracking.addListener('liveShareStatusChanged', (snapshot) => {
        if (!active) return;
        if (typeof snapshot.locationServicesEnabled === 'boolean') {
          setLocationServicesEnabled(snapshot.locationServicesEnabled);
        }
        if (snapshot.locationPrecision === 'coarse') {
          setPermissionStatus('approximate');
        } else if (snapshot.locationPrecision === 'fine') {
          setPermissionStatus('granted');
        } else if (snapshot.gpsStage === 'permission_denied') {
          setPermissionStatus('denied');
        }

        const stoppedIds = deriveNotificationStoppedChatSessionIds(
          snapshot,
          publishableSessionIdsListRef.current
        );
        const idsToSync = [...new Set([...stoppedIds, ...notificationStoppedIdsRef.current])];
        if (idsToSync.length > 0) {
          applyNotificationStoppedSessions(idsToSync);
        }

        const diagnosticsUpdate = evaluateNativeChatStatusEvent({
          snapshot,
          hasActiveSessions: hasActiveChatSessionsRef.current,
          unpausedSessionIds: unpausedSessionIdsRef.current,
          newlyStoppedIds: stoppedIds,
        });
        if (diagnosticsUpdate.shouldUpdate) {
          setGpsStage(diagnosticsUpdate.gpsStage);
          setGpsError(diagnosticsUpdate.gpsError);
          setPublishStage(diagnosticsUpdate.publishStage);
          setPublishError(diagnosticsUpdate.publishError);
          setIsPublishing(diagnosticsUpdate.isPublishing);
        }
      })
    );

    return () => {
      active = false;
      void listeners.removeAll();
    };
  }, [applyNotificationStoppedSessions]);

  // Android publishes from the native foreground service so WebView suspension
  // cannot stop GPS collection or Supabase RPC updates.
  useEffect(() => {
    if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') return;
    let active = true;
    const gen = ++nativeChatGenRef.current;
    const sessionIds = publishableSessions
      .filter(
        (item) =>
          !pauseStates[`${item.sessionId}:${currentUserId}`] &&
          !notificationStoppedIdsRef.current.has(item.sessionId)
      )
      .map((item) => item.sessionId);

    if (!currentUserId || sessionIds.length === 0 || !supabaseClient) {
      nativeChatWasBlockedRef.current = false;
      setIsPublishing(false);
      setGpsStage('idle');
      setGpsError(null);
      setPublishStage(publishableSessions.length > 0 ? 'paused' : 'idle');
      setPublishError(null);
      void nativeChatQueueRef.current.enqueue(async () => {
        if (gen !== nativeChatGenRef.current) return;
        await WaylineTracking.stopLiveSharing().catch(() => undefined);
      });
      return () => { active = false; };
    }

    void nativeChatQueueRef.current.enqueue(async () => {
      try {
        if (!active || gen !== nativeChatGenRef.current) return;

        const existingStatus = await WaylineTracking.getLiveSharingStatus().catch(() => null);
        if (!active || gen !== nativeChatGenRef.current) return;

        const stoppedFromNative = deriveNotificationStoppedChatSessionIds(
          existingStatus,
          sessionIds
        );
        if (stoppedFromNative.length > 0) {
          applyNotificationStoppedSessions(stoppedFromNative);
        }
        const stoppedSet = notificationStoppedIdsRef.current;
        const eligibleSessionIds = sessionIds.filter((id) => !stoppedSet.has(id));
        if (eligibleSessionIds.length === 0) {
          setIsPublishing(false);
          setGpsStage('idle');
          setGpsError(null);
          setPublishStage('paused');
          setPublishError(null);
          return;
        }

        const perm = await ensureNativeShareLocationPermission(WaylineTracking);
        if (!active || gen !== nativeChatGenRef.current) return;
        const permDetail = await WaylineTracking.checkPermissions().catch(() => null);
        if (!active || gen !== nativeChatGenRef.current) return;

        const effectiveLocationServicesEnabled =
          permDetail?.locationServicesEnabled ??
          existingStatus?.locationServicesEnabled ??
          locationServicesEnabled;
        setPermissionStatus(perm.status);
        setLocationServicesEnabled(effectiveLocationServicesEnabled);

        if (!perm.granted) {
          nativeChatWasBlockedRef.current = true;
          await WaylineTracking.stopLiveSharing().catch(() => undefined);
          if (!active || gen !== nativeChatGenRef.current) return;
          setIsPublishing(false);
          setGpsStage('permission_denied');
          setGpsError({
            message: 'Location permission is blocked. Allow location access in Android settings to share your position.',
            diagnosticTag: 'gps · PERMISSION_DENIED',
          });
          setPublishStage('failed');
          return;
        }

        const shouldStart = shouldStartNativeChatLiveShare({
          sessionIds: eligibleSessionIds,
          permissionGranted: perm.granted,
          locationServicesEnabled: effectiveLocationServicesEnabled,
          snapshot: existingStatus,
          previouslyBlocked: nativeChatWasBlockedRef.current,
        });

        if (shouldStart) {
          setIsPublishing(true);
          if (!existingStatus || existingStatus.gpsStage === 'idle' || existingStatus.gpsStage === 'permission_denied') {
            setGpsStage(effectiveLocationServicesEnabled ? 'acquiring' : 'location_services_disabled');
            setGpsError(
              effectiveLocationServicesEnabled
                ? null
                : {
                    message: 'Device location services are turned off. Enable Location in system settings.',
                    diagnosticTag: 'gps · LOCATION_SERVICES_DISABLED',
                  }
            );
            setPublishStage('waiting_for_gps');
            setPublishError(null);
          }

          const authBundle = await resolveNativeSupabaseCredentials({
            client: supabaseClient!,
            plugin: WaylineTracking,
            supabaseUrl: import.meta.env.VITE_SUPABASE_URL,
            publishableKey: import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY,
          });
          if (!active || gen !== nativeChatGenRef.current) return;

          await WaylineTracking.startLiveSharing({
            ...authBundle,
            sessionIds: eligibleSessionIds,
          });
          if (!active || gen !== nativeChatGenRef.current) return;
        }

        const statusSnapshot = await WaylineTracking.getLiveSharingStatus().catch(() => existingStatus);
        if (!active || gen !== nativeChatGenRef.current || !statusSnapshot) return;

        if (typeof statusSnapshot.locationServicesEnabled === 'boolean') {
          setLocationServicesEnabled(statusSnapshot.locationServicesEnabled);
        }
        nativeChatWasBlockedRef.current =
          !perm.granted ||
          statusSnapshot.gpsStage === 'permission_denied' ||
          statusSnapshot.gpsStage === 'location_services_disabled' ||
          !effectiveLocationServicesEnabled;

        const mapped = mapNativeStatusToChatDiagnostics({
          snapshot: statusSnapshot,
          hasActiveSessions: true,
          hasUnpausedSessions: true,
        });
        setIsPublishing(statusSnapshot.gpsStage !== 'permission_denied');
        setGpsStage(mapped.gpsStage);
        setGpsError(mapped.gpsError);
        setPublishStage(mapped.publishStage);
        setPublishError(mapped.publishError);
      } catch (error) {
        if (!active || gen !== nativeChatGenRef.current) return;
        nativeChatWasBlockedRef.current = true;
        setIsPublishing(false);
        setGpsStage('signal_unavailable');
        setPublishStage('failed');
        setPublishError({
          message: error instanceof Error ? error.message : 'Could not start native background location sharing.',
          diagnosticTag: 'native · start',
        });
      }
    });
    return () => { active = false; };
  }, [
    applyNotificationStoppedSessions,
    currentUserId,
    locationServicesEnabled,
    ownPausedSessionIds,
    pauseRevision,
    permissionStatus,
    publishableSessionIds,
    resumeRevision,
  ]);

  // Continuous background/foreground publishing for all unpaused active sessions,
  // independent of whether the viewer map is currently open or page visibility changed.
  useEffect(() => {
    if (Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android') {
      return;
    }
    setIsPublishing(false);
    setGpsError(null);
    setPublishError(null);
    publishTrackerRef.current = createPublishSampleTrackerState();
    publishInFlightRef.current = false;

    const sessionsToPublish = publishableSessions.filter(
      (item) => !pauseStates[`${item.sessionId}:${currentUserId}`]
    );
    const hasAnyActiveSession = Boolean(currentUserId) && publishableSessions.length > 0;
    if (
      !supabaseClient ||
      !shouldPublishSharedLocation({
        hasCurrentUser: Boolean(currentUserId),
        unpausedSessionCount: sessionsToPublish.length,
      })
    ) {
      setGpsStage('idle');
      setPublishStage(hasAnyActiveSession ? 'paused' : 'idle');
      return;
    }

    let active = true;
    let hasReceivedSample = false;
    let latestSample: import('../types/gps').GpsSample | null = null;
    const watchActivatedAtMs = Date.now();
    const minAcceptedAtMs = computeMaxAcceptedAtMs(sessionsToPublish);
    setIsPublishing(true);
    setGpsStage('acquiring');
    setPublishStage('waiting_for_gps');

    const syncPermissionIfStale = () => {
      if (permissionStatusRef.current === 'granted') return;
      void platformSharedLocationProvider.checkPermission().then((status) => {
        if (active) setPermissionStatus(status);
      }).catch(() => {});
    };

    const publish = async (sample: import('../types/gps').GpsSample) => {
      if (!active) return;
      latestSample = sample;
      if (publishInFlightRef.current) return;
      const now = Date.now();
      const decision = evaluatePublishSample(publishTrackerRef.current, sample, now, {
        minAcceptedAtMs,
        watchActivatedAtMs,
      });
      if (decision.kind === 'invalid') {
        setGpsStage('signal_unavailable');
        setGpsError({
          message: decision.error,
          diagnosticTag: 'gps · validation',
        });
        return;
      }
      setGpsStage('active');
      setGpsError(null);
      if (decision.kind === 'drop') {
        return;
      }

      publishInFlightRef.current = true;
      setPublishStage((current) => (current === 'succeeded' ? 'succeeded' : 'publishing'));
      try {
        await Promise.all(
          sessionsToPublish.map((activeSession) =>
            publishLiveLocation(supabaseClient!, activeSession.sessionId, {
              latitude: decision.normalizedSample.latitude,
              longitude: decision.normalizedSample.longitude,
              accuracy: Number.isFinite(decision.normalizedSample.accuracy)
                ? decision.normalizedSample.accuracy
                : null,
              heading: decision.normalizedSample.heading,
              speed: decision.normalizedSample.speed,
              capturedAt: decision.capturedAtIso,
            })
          )
        );
        if (active) {
          recordPublishedSample(publishTrackerRef.current, sample, decision.normalizedSample, now);
          setPublishStage('succeeded');
          setPublishError(null);
          syncPermissionIfStale();
          viewerRefreshRef.current?.();
        }
      } catch (err) {
        if (active) {
          const diag = getLocationSharingErrorDiagnostics(err, 'publish_live_location');
          logLiveLocationDiagnostic('publish', diag);
          setPublishStage('failed');
          setPublishError({
            message: diag.userMessage,
            diagnosticTag: diag.diagnosticTag,
          });
        }
      } finally {
        publishInFlightRef.current = false;
      }
    };

    const stopWatching = platformSharedLocationProvider.startWatching({
      targetIntervalMs: 4000,
      highAccuracy: true,
      background: platformSharedLocationProvider.supportsReliableBackgroundTracking,
      backgroundTitle: 'Wayline GPS is sharing your location',
      backgroundMessage: 'Your live location is being shared with your selected friend. Open Wayline GPS to stop sharing.',
      distanceFilterMeters: 0,
    }, {
      onSample: (sample) => {
        hasReceivedSample = true;
        syncPermissionIfStale();
        void publish(sample);
      },
      onError: (err) => {
        if (!active) return;
        syncPermissionIfStale();
        setGpsStage(err.code === 'PERMISSION_DENIED' ? 'permission_denied' : 'signal_unavailable');
        setGpsError(toGpsStageError(err));
      },
    });

    // Fetch an initial single fix right away if the watch hasn't delivered yet
    // so the user's pin appears promptly on open instead of waiting for the first watch interval.
    const initialFixTimer = window.setTimeout(() => {
      if (!active || hasReceivedSample) return;
      void platformSharedLocationProvider.requestInitialPosition().then((sample) => {
        if (!active || hasReceivedSample) return;
        hasReceivedSample = true;
        syncPermissionIfStale();
        void publish(sample);
      }).catch((err: unknown) => {
        if (!active || hasReceivedSample) return;
        if (err && typeof err === 'object' && 'code' in err) {
          const typedErr = err as GpsError;
          setGpsStage((current) =>
            current === 'active'
              ? current
              : typedErr.code === 'PERMISSION_DENIED'
                ? 'permission_denied'
                : 'signal_unavailable'
          );
          setGpsError((current) => current ?? toGpsStageError(typedErr));
        }
      });
    }, 250);

    const handleOnline = () => {
      if (!active) return;
      if (latestSample) {
        void publish(latestSample);
      } else {
        void platformSharedLocationProvider.requestInitialPosition().then((sample) => {
          if (active) void publish(sample);
        }).catch(() => {});
      }
    };
    window.addEventListener('online', handleOnline);

    return () => {
      active = false;
      window.clearTimeout(initialFixTimer);
      window.removeEventListener('online', handleOnline);
      stopWatching();
    };
  }, [currentUserId, publishableSessionIds, ownPausedSessionIds, pauseRevision, webRetryRevision]);

  // Keep pause states fresh via targeted sync on session/realtime pause invalidations,
  // and poll every 3s only while the viewer map is actually open and visible.
  useEffect(() => {
    if (publishableSessions.length === 0 || !supabaseClient) {
      setPauseError(null);
      return;
    }

    let active = true;
    let inFlight = false;
    const refreshPauseStates = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const results = await Promise.all(
          publishableSessions.map(async (activeSession) => ({
            sessionId: activeSession.sessionId,
            rows: await getLocationSharePauseStates(supabaseClient!, activeSession.sessionId),
          }))
        );
        if (active) {
          setPauseStates((current) => {
            const next = { ...current };
            const activeUid = currentUserIdRef.current;
            for (const result of results) {
              for (const row of result.rows) {
                if (
                  activeUid &&
                  row.userId === activeUid &&
                  !row.isPaused &&
                  notificationStoppedIdsRef.current.has(result.sessionId) &&
                  !pauseSyncCoordinatorRef.current.isSynced(activeUid, result.sessionId)
                ) {
                  next[`${result.sessionId}:${row.userId}`] = true;
                } else {
                  next[`${result.sessionId}:${row.userId}`] = row.isPaused;
                }
              }
            }
            return next;
          });
          setPauseError(null);
        }
      } catch (err) {
        if (active) {
          const diag = getLocationSharingErrorDiagnostics(err, 'get_location_share_pause_states');
          logLiveLocationDiagnostic('pause', diag);
          setPauseError({
            message: diag.userMessage,
            diagnosticTag: diag.diagnosticTag,
          });
        }
      } finally {
        inFlight = false;
      }
    };

    void refreshPauseStates();

    const shouldPoll = shouldPollPauseStates({
      refreshEnabled,
      isPageVisible,
      publishableSessionCount: publishableSessions.length,
    });
    if (!shouldPoll) {
      return () => {
        active = false;
      };
    }

    const handleOnline = () => {
      void refreshPauseStates();
    };
    window.addEventListener('online', handleOnline);
    const interval = window.setInterval(
      () => void refreshPauseStates(),
      LIVE_LOCATION_VIEWER_POLL_INTERVAL_MS
    );
    return () => {
      active = false;
      window.removeEventListener('online', handleOnline);
      window.clearInterval(interval);
    };
  }, [refreshEnabled, isPageVisible, publishableSessionIds, pauseRevision, pauseInvalidationVersion]);

  // Reset cached viewer coordinates cleanly only when the selected active session ends or changes.
  const activeSessionId = session?.isActive && session.status === 'active' ? session.sessionId : null;
  useEffect(() => {
    setLocations([]);
    setRetrievalError(null);
    setRetrievalStage(activeSessionId ? 'loading' : 'idle');
    setHasCompletedInitialRead(false);
    hasLoadedLocationsRef.current = false;
    if (!activeSessionId) {
      setIsLoading(false);
    }
  }, [activeSessionId]);

  // Poll viewer locations strictly while the shared map is open and visible.
  useEffect(() => {
    const canPoll = shouldPollSharedLocationViewer({
      refreshEnabled,
      isPageVisible,
      hasActiveSession: Boolean(activeSessionId),
    });
    if (!canPoll || !activeSessionId || !supabaseClient) {
      viewerRefreshRef.current = null;
      setIsLoading(false);
      return;
    }

    let active = true;
    let inFlight = false;
    if (!hasLoadedLocationsRef.current) {
      setIsLoading(true);
      setRetrievalStage('loading');
    }

    const refresh = async () => {
      if (inFlight) return;
      inFlight = true;
      if (!hasLoadedLocationsRef.current) {
        setIsLoading(true);
        setRetrievalStage('loading');
      }
      try {
        const rows = await new Promise<LiveLocation[]>((resolve, reject) => {
          const timeoutId = window.setTimeout(
            () =>
              reject(
                new LocationSharingRpcError('get_live_locations', {
                  isTimeout: true,
                })
              ),
            12000
          );
          getLiveLocations(supabaseClient!, activeSessionId).then(
            (value) => { window.clearTimeout(timeoutId); resolve(value); },
            (reason) => { window.clearTimeout(timeoutId); reject(reason); }
          );
        });
        if (active) {
          let mergedCount = 0;
          setLocations((current) => {
            const newestByUser = new Map(current.map((item) => [item.userId, item]));
            for (const incoming of rows) {
              const existing = newestByUser.get(incoming.userId);
              const incomingTime = Date.parse(incoming.capturedAt);
              const existingTime = existing ? Date.parse(existing.capturedAt) : Number.NEGATIVE_INFINITY;
              if (!existing || (Number.isFinite(incomingTime) && incomingTime >= existingTime)) {
                newestByUser.set(incoming.userId, incoming);
              }
            }
            const merged = [...newestByUser.values()];
            mergedCount = merged.length;
            return merged;
          });
          hasLoadedLocationsRef.current = true;
          setHasCompletedInitialRead(true);
          setRetrievalStage(rows.length > 0 || mergedCount > 0 ? 'succeeded' : 'empty');
          setRetrievalError(null);
        }
      } catch (err) {
        if (active) {
          const diag = getLocationSharingErrorDiagnostics(err, 'get_live_locations');
          logLiveLocationDiagnostic('retrieve', diag);
          setRetrievalStage('failed');
          setRetrievalError({
            message: diag.userMessage,
            diagnosticTag: diag.diagnosticTag,
          });
        }
      } finally {
        inFlight = false;
        if (active) setIsLoading(false);
      }
    };

    viewerRefreshRef.current = () => {
      void refresh();
    };

    const handleOnline = () => {
      void refresh();
    };
    void refresh();
    window.addEventListener('online', handleOnline);
    const intervalId = window.setInterval(
      () => void refresh(),
      LIVE_LOCATION_VIEWER_POLL_INTERVAL_MS
    );
    return () => {
      active = false;
      viewerRefreshRef.current = null;
      window.removeEventListener('online', handleOnline);
      window.clearInterval(intervalId);
    };
  }, [refreshEnabled, isPageVisible, activeSessionId]);

  const diagnostics = useMemo<SharedLocationDiagnostics>(
    () => ({
      gpsStage,
      gpsError,
      publishStage,
      publishError,
      retrievalStage,
      retrievalError,
      pauseError,
      hasCompletedInitialRead,
    }),
    [
      gpsStage,
      gpsError,
      publishStage,
      publishError,
      retrievalStage,
      retrievalError,
      pauseError,
      hasCompletedInitialRead,
    ]
  );

  const error = useMemo(
    () =>
      composeSharedLocationErrorMessages({
        gpsError,
        publishError,
        retrievalError,
        pauseError,
      }),
    [gpsError, publishError, retrievalError, pauseError]
  );

  return {
    locations,
    isPublishing,
    isLoading,
    error,
    diagnostics,
    pauseStates,
    isOwnLocationPaused: Boolean(session && currentUserId && pauseStates[`${session.sessionId}:${currentUserId}`]),
    permissionStatus,
    setLocationPaused,
  };
}
