import { useCallback, useEffect, useRef, useState } from 'react';
import type { LocationShareSession, LiveLocation } from '../services/locationSharing/locationSharingService';
import {
  getLiveLocations,
  getLocationSharePauseStates,
  setLocationSharePaused,
  publishLiveLocation,
  toUserFacingLocationSharingError,
} from '../services/locationSharing/locationSharingService';
import { supabaseClient } from '../services/supabase/client';
import { platformSharedLocationProvider } from '../services/gps/GpsProvider';
import type { GpsPermissionStatus } from '../types/gps';
import {
  computeMaxAcceptedAtMs,
  createPublishSampleTrackerState,
  evaluatePublishSample,
  LIVE_LOCATION_VIEWER_POLL_INTERVAL_MS,
  recordPublishedSample,
  shouldPollPauseStates,
  shouldPollSharedLocationViewer,
  shouldPublishSharedLocation,
} from './sharedLocationLogic';

export interface SharedLocationState {
  locations: LiveLocation[];
  isPublishing: boolean;
  isLoading: boolean;
  error: string | null;
  pauseStates: Record<string, boolean>;
  isOwnLocationPaused: boolean;
  permissionStatus: GpsPermissionStatus;
  setLocationPaused: (paused: boolean) => Promise<boolean>;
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
  const [publishError, setPublishError] = useState<string | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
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
      setPauseStates((current) => ({ ...current, [`${session.sessionId}:${currentUserId}`]: paused }));
      setPauseRevision((value) => value + 1);
      return true;
    } catch (err) {
      setPublishError(toUserFacingLocationSharingError(err));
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

  // Continuous background/foreground publishing for all unpaused active sessions,
  // independent of whether the viewer map is currently open or page visibility changed.
  useEffect(() => {
    setIsPublishing(false);
    setPublishError(null);
    publishTrackerRef.current = createPublishSampleTrackerState();
    publishInFlightRef.current = false;

    const sessionsToPublish = publishableSessions.filter(
      (item) => !pauseStates[`${item.sessionId}:${currentUserId}`]
    );
    if (
      !supabaseClient ||
      !shouldPublishSharedLocation({
        hasCurrentUser: Boolean(currentUserId),
        unpausedSessionCount: sessionsToPublish.length,
      })
    ) {
      return;
    }

    let active = true;
    let hasReceivedSample = false;
    let latestSample: import('../types/gps').GpsSample | null = null;
    const watchActivatedAtMs = Date.now();
    const minAcceptedAtMs = computeMaxAcceptedAtMs(sessionsToPublish);
    setIsPublishing(true);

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
        setPublishError(decision.error);
        return;
      }
      if (decision.kind === 'drop') {
        return;
      }

      publishInFlightRef.current = true;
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
          setPublishError(null);
          syncPermissionIfStale();
          viewerRefreshRef.current?.();
        }
      } catch (err) {
        if (active) setPublishError(toUserFacingLocationSharingError(err));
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
      onError: (gpsError) => {
        if (!active) return;
        syncPermissionIfStale();
        setPublishError(gpsError.code === 'PERMISSION_DENIED'
          ? 'Location permission is blocked. Allow precise location access in Android settings to share your position.'
          : gpsError.message || 'Could not get your location. Check GPS signal and try again.');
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
      }).catch(() => {
        // The active location watch remains responsible for ongoing fixes/errors.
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
    if (publishableSessions.length === 0 || !supabaseClient) return;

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
        }
      } catch (err) {
        if (active) setReadError(toUserFacingLocationSharingError(err));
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
    setReadError(null);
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
    }

    const refresh = async () => {
      if (inFlight) return;
      inFlight = true;
      if (!hasLoadedLocationsRef.current) setIsLoading(true);
      try {
        const rows = await new Promise<LiveLocation[]>((resolve, reject) => {
          const timeoutId = window.setTimeout(
            () => reject(new Error('Location service timed out. Check your connection and confirm the live-location database migration is applied.')),
            12000
          );
          getLiveLocations(supabaseClient!, activeSessionId).then(
            (value) => { window.clearTimeout(timeoutId); resolve(value); },
            (reason) => { window.clearTimeout(timeoutId); reject(reason); }
          );
        });
        if (active) {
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
            return [...newestByUser.values()];
          });
          hasLoadedLocationsRef.current = true;
          setReadError(null);
        }
      } catch (err) {
        if (active) {
          const message = err instanceof Error && err.message.startsWith('Location service timed out.')
            ? err.message
            : toUserFacingLocationSharingError(err);
          setReadError(message);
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

  return {
    locations,
    isPublishing,
    isLoading,
    error: publishError ?? readError,
    pauseStates,
    isOwnLocationPaused: Boolean(session && currentUserId && pauseStates[`${session.sessionId}:${currentUserId}`]),
    permissionStatus,
    setLocationPaused,
  };
}
