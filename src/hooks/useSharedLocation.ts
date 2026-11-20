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
import { platformGpsProvider } from '../services/gps/GpsProvider';
import type { GpsPermissionStatus } from '../types/gps';
import { validateLiveGpsSample } from '../utils/liveGpsValidation';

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
  activeSessions: readonly LocationShareSession[] = session ? [session] : []
): SharedLocationState {
  const [locations, setLocations] = useState<LiveLocation[]>([]);
  const [isPublishing, setIsPublishing] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [publishError, setPublishError] = useState<string | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [pauseStates, setPauseStates] = useState<Record<string, boolean>>({});
  const [pauseRevision, setPauseRevision] = useState(0);
  const [permissionStatus, setPermissionStatus] = useState<GpsPermissionStatus>('unknown');
  const lastPublishedAtRef = useRef(0);
  const lastPublishedSampleTimestampRef = useRef(0);
  const publishInFlightRef = useRef(false);
  const hasLoadedLocationsRef = useRef(false);

  const publishableSessions = activeSessions.filter((item) => item.isActive && item.status === 'active');
  const publishableSessionIds = publishableSessions.map((item) => item.sessionId).sort().join('|');
  const ownPausedSessionIds = publishableSessions.filter((item) => pauseStates[`${item.sessionId}:${currentUserId}`]).map((item) => item.sessionId).sort().join('|');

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
      void platformGpsProvider.checkPermission().then((status) => {
        if (active) setPermissionStatus(status);
      }).catch(() => {
        if (active) setPermissionStatus('unknown');
      });
    } else {
      setPermissionStatus('unknown');
    }
    return () => { active = false; };
  }, [currentUserId, publishableSessionIds]);

  useEffect(() => {
    setIsPublishing(false);
    setPublishError(null);
    lastPublishedAtRef.current = 0;
    lastPublishedSampleTimestampRef.current = 0;
    publishInFlightRef.current = false;

    if (publishableSessions.length === 0 || !currentUserId || !supabaseClient) {
      return;
    }

    const sessionsToPublish = publishableSessions.filter((item) => !pauseStates[`${item.sessionId}:${currentUserId}`]);
    if (sessionsToPublish.length === 0) return;
    let active = true;
    setIsPublishing(true);

    const publish = async (sample: import('../types/gps').GpsSample) => {
      if (!active || publishInFlightRef.current) return;
      const now = Date.now();
      const validationError = validateLiveGpsSample(sample, now);
      if (validationError) {
        setPublishError(validationError);
        return;
      }
      if (sample.timestamp <= lastPublishedSampleTimestampRef.current) return;
      if (now - lastPublishedAtRef.current < 5000) return;
      publishInFlightRef.current = true;
      try {
        await Promise.all(sessionsToPublish.map((activeSession) => publishLiveLocation(supabaseClient!, activeSession.sessionId, {
          latitude: sample.latitude,
          longitude: sample.longitude,
          accuracy: Number.isFinite(sample.accuracy) ? sample.accuracy : null,
          heading: sample.heading,
          speed: sample.speed,
          capturedAt: new Date(sample.timestamp || now).toISOString(),
        })));
        if (active) {
          lastPublishedAtRef.current = now;
          lastPublishedSampleTimestampRef.current = sample.timestamp;
          setPublishError(null);
        }
      } catch (err) {
        if (active) setPublishError(toUserFacingLocationSharingError(err));
      } finally {
        publishInFlightRef.current = false;
      }
    };

    const stopWatching = platformGpsProvider.startWatching({
      targetIntervalMs: 5000,
      highAccuracy: true,
      background: platformGpsProvider.supportsReliableBackgroundTracking,
      backgroundTitle: 'Wayline GPS is sharing your location',
      backgroundMessage: 'Your live location is being shared with your selected friend. Open Wayline GPS to stop sharing.',
      distanceFilterMeters: 3,
    }, {
      onSample: (sample) => void publish(sample),
      onError: (gpsError) => {
        if (!active) return;
        setPublishError(gpsError.code === 'PERMISSION_DENIED'
          ? 'Location permission is blocked. Allow precise location access in Android settings to share your position.'
          : gpsError.message || 'Could not get your location. Check GPS signal and try again.');
      },
    });

    return () => {
      active = false;
      stopWatching();
    };
  }, [currentUserId, publishableSessionIds, ownPausedSessionIds, pauseRevision]);

  useEffect(() => {
    if (!refreshEnabled || publishableSessions.length === 0 || !supabaseClient) return;
    let active = true;
    const refreshPauseStates = async () => {
      try {
        const results = await Promise.all(publishableSessions.map(async (activeSession) => ({
          sessionId: activeSession.sessionId,
          rows: await getLocationSharePauseStates(supabaseClient!, activeSession.sessionId),
        })));
        if (active) {
          setPauseStates((current) => {
            const next = { ...current };
            for (const result of results) {
              for (const row of result.rows) next[`${result.sessionId}:${row.userId}`] = row.isPaused;
            }
            return next;
          });
        }
      } catch (err) {
        if (active) setReadError(toUserFacingLocationSharingError(err));
      }
    };
    void refreshPauseStates();
    const interval = window.setInterval(() => void refreshPauseStates(), 4000);
    return () => { active = false; window.clearInterval(interval); };
  }, [refreshEnabled, publishableSessionIds, pauseRevision]);

  useEffect(() => {
    setLocations([]);
    setReadError(null);
    hasLoadedLocationsRef.current = false;
    if (!refreshEnabled || !session?.isActive || session.status !== 'active' || !supabaseClient) {
      setIsLoading(false);
      return;
    }

    let active = true;
    setIsLoading(true);
    let inFlight = false;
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
          getLiveLocations(supabaseClient!, session.sessionId).then(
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

    void refresh();
    const intervalId = window.setInterval(() => void refresh(), 4000);
    return () => {
      active = false;
      window.clearInterval(intervalId);
    };
  }, [refreshEnabled, session?.isActive, session?.sessionId, session?.status]);

  return { locations, isPublishing, isLoading, error: publishError ?? readError, pauseStates, isOwnLocationPaused: Boolean(session && currentUserId && pauseStates[`${session.sessionId}:${currentUserId}`]), permissionStatus, setLocationPaused };
}
