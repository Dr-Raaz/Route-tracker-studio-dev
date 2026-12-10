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
  WaylineTracking,
} from '../services/gps/WaylineTrackingPlugin';
import type { GpsError, GpsPermissionStatus } from '../types/gps';
import {
  createSerializedAsyncQueue,
  ensureNativeShareLocationPermission,
  mapNativeStatusToChatDiagnostics,
  resolveNativeSupabaseCredentials,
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

  const publishableSessions = activeSessions.filter((item) => item.isActive && item.status === 'active');
  const publishableSessionIds = publishableSessions.map((item) => item.sessionId).sort().join('|');
  const ownPausedSessionIds = publishableSessions
    .filter((item) => pauseStates[`${item.sessionId}:${currentUserId}`])
    .map((item) => item.sessionId)
    .sort()
    .join('|');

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
      void platformSharedLocationProvider.checkPermission().then((status) => {
        if (active) setPermissionStatus(status);
      }).catch(() => {
        if (active) setPermissionStatus('unknown');
      });
    } else {
      setPermissionStatus('unknown');
    }
    return () => { active = false; };
  }, [currentUserId, publishableSessionIds, isPageVisible]);

  const unpausedSessionCount = publishableSessions.filter(
    (item) => !pauseStates[`${item.sessionId}:${currentUserId}`]
  ).length;
  const hasActiveChatSessionsRef = useRef(false);
  hasActiveChatSessionsRef.current = Boolean(currentUserId) && publishableSessions.length > 0;
  const hasUnpausedChatSessionsRef = useRef(false);
  hasUnpausedChatSessionsRef.current = Boolean(currentUserId) && unpausedSessionCount > 0;

  // Observe real native GPS/HTTP live-share stages.
  useEffect(() => {
    if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') return;
    let active = true;
    const listeners = createWaylineListenerRegistry();

    void listeners.register('liveShareStatusChanged', () =>
      WaylineTracking.addListener('liveShareStatusChanged', (snapshot) => {
        if (!active || !hasUnpausedChatSessionsRef.current) return;
        const mapped = mapNativeStatusToChatDiagnostics({
          snapshot,
          hasActiveSessions: hasActiveChatSessionsRef.current,
          hasUnpausedSessions: hasUnpausedChatSessionsRef.current,
        });
        setGpsStage(mapped.gpsStage);
        setGpsError(mapped.gpsError);
        setPublishStage(mapped.publishStage);
        setPublishError(mapped.publishError);
      })
    );

    return () => {
      active = false;
      void listeners.removeAll();
    };
  }, []);

  // Android publishes from the native foreground service so WebView suspension
  // cannot stop GPS collection or Supabase RPC updates.
  useEffect(() => {
    if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') return;
    let active = true;
    const gen = ++nativeChatGenRef.current;
    const sessionIds = publishableSessions
      .filter((item) => !pauseStates[`${item.sessionId}:${currentUserId}`])
      .map((item) => item.sessionId);

    if (!currentUserId || sessionIds.length === 0 || !supabaseClient) {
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

    setIsPublishing(true);
    setGpsStage('acquiring');
    setGpsError(null);
    setPublishStage('waiting_for_gps');
    setPublishError(null);

    void nativeChatQueueRef.current.enqueue(async () => {
      try {
        if (!active || gen !== nativeChatGenRef.current) return;

        const perm = await ensureNativeShareLocationPermission(WaylineTracking);
        if (!active || gen !== nativeChatGenRef.current) return;
        setPermissionStatus(perm.status);
        if (!perm.granted) {
          await WaylineTracking.stopLiveSharing().catch(() => undefined);
          if (!active || gen !== nativeChatGenRef.current) return;
          setIsPublishing(false);
          setGpsStage('permission_denied');
          setGpsError({
            message: 'Location permission is blocked. Allow precise location access in Android settings to share your position.',
            diagnosticTag: 'gps · PERMISSION_DENIED',
          });
          setPublishStage('failed');
          return;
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
          sessionIds,
        });
        if (!active || gen !== nativeChatGenRef.current) return;

        const statusSnapshot = await WaylineTracking.getLiveSharingStatus().catch(() => null);
        if (!active || gen !== nativeChatGenRef.current || !statusSnapshot) return;

        const mapped = mapNativeStatusToChatDiagnostics({
          snapshot: statusSnapshot,
          hasActiveSessions: true,
          hasUnpausedSessions: true,
        });
        setGpsStage(mapped.gpsStage);
        setGpsError(mapped.gpsError);
        setPublishStage(mapped.publishStage);
        setPublishError(mapped.publishError);
      } catch (error) {
        if (!active || gen !== nativeChatGenRef.current) return;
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
  }, [currentUserId, publishableSessionIds, ownPausedSessionIds, pauseRevision]);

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
  }, [currentUserId, publishableSessionIds, ownPausedSessionIds, pauseRevision]);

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
            for (const result of results) {
              for (const row of result.rows) {
                next[`${result.sessionId}:${row.userId}`] = row.isPaused;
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
