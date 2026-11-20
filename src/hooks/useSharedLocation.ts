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

export interface SharedLocationState {
  locations: LiveLocation[];
  isPublishing: boolean;
  isLoading: boolean;
  error: string | null;
  pauseStates: Record<string, boolean>;
  isOwnLocationPaused: boolean;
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
  const lastPublishedAtRef = useRef(0);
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
    setIsPublishing(false);
    setPublishError(null);
    lastPublishedAtRef.current = 0;
    publishInFlightRef.current = false;

    if (publishableSessions.length === 0 || !currentUserId || !supabaseClient) {
      return;
    }

    if (!navigator.geolocation) {
      setPublishError('This browser does not support live location sharing.');
      return;
    }

    const sessionsToPublish = publishableSessions.filter((item) => !pauseStates[`${item.sessionId}:${currentUserId}`]);
    if (sessionsToPublish.length === 0) return;
    let active = true;
    setIsPublishing(true);

    const publish = async (position: GeolocationPosition) => {
      if (!active || publishInFlightRef.current) return;
      const now = Date.now();
      if (now - lastPublishedAtRef.current < 5000) return;
      publishInFlightRef.current = true;
      try {
        await Promise.all(sessionsToPublish.map((activeSession) => publishLiveLocation(supabaseClient!, activeSession.sessionId, {
          latitude: position.coords.latitude,
          longitude: position.coords.longitude,
          accuracy: Number.isFinite(position.coords.accuracy) ? position.coords.accuracy : null,
          heading: Number.isFinite(position.coords.heading) ? position.coords.heading : null,
          speed: Number.isFinite(position.coords.speed) ? position.coords.speed : null,
          capturedAt: new Date(position.timestamp || now).toISOString(),
        })));
        if (active) {
          lastPublishedAtRef.current = now;
          setPublishError(null);
        }
      } catch (err) {
        if (active) setPublishError(toUserFacingLocationSharingError(err));
      } finally {
        publishInFlightRef.current = false;
      }
    };

    const watchId = navigator.geolocation.watchPosition(
      (position) => void publish(position),
      (geoError) => {
        if (!active) return;
        if (geoError.code === geoError.PERMISSION_DENIED) {
          setPublishError('Location permission is blocked. Allow location access in your browser settings to share your position.');
        } else if (geoError.code === geoError.POSITION_UNAVAILABLE) {
          setPublishError('Your current location is temporarily unavailable.');
        } else {
          setPublishError('Could not get your location. Check your GPS signal and try again.');
        }
      },
      { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 }
    );

    return () => {
      active = false;
      navigator.geolocation.clearWatch(watchId);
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
          setLocations(rows);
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

  return { locations, isPublishing, isLoading, error: publishError ?? readError, pauseStates, isOwnLocationPaused: Boolean(session && currentUserId && pauseStates[`${session.sessionId}:${currentUserId}`]), setLocationPaused };
}
