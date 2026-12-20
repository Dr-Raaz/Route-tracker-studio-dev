import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { App as CapacitorApp } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import type { GroupRideSession } from '../features/groupRide/groupRideTypes';
import {
  GROUP_RIDE_FRESHNESS_TICK_MS,
  mergeGroupRideLocations,
  pruneGroupRideLocations,
  validateAndNormalizeGroupRideLocation,
  type GroupRideParticipantLocation,
} from '../features/groupRide/groupRideLiveLocationLogic';
import { getGroupRideLocations } from '../services/groupRide/groupRideService';
import type { GroupRideLocationUpdatedEvent } from '../services/realtime/userRealtimeChannel';
import { supabaseClient } from '../services/supabase/client';

export type GroupRideLiveSyncStatus =
  | 'idle'
  | 'loading'
  | 'live'
  | 'reconnecting'
  | 'offline'
  | 'error';

export interface UseGroupRideLiveLocationsParams {
  ride: GroupRideSession | null;
  currentUserId: string | null;
  isAuthenticated: boolean;
  /** True while the Group Ride map screen is actively mounted/visible. */
  isMapVisible: boolean;
  /** Incremented whenever the shared Realtime channel reconnects/resubscribes. */
  realtimeReconnectVersion?: number;
}

export interface UseGroupRideLiveLocationsResult {
  locationsByUserId: Record<string, GroupRideParticipantLocation>;
  syncStatus: GroupRideLiveSyncStatus;
  syncError: string | null;
  nowMs: number;
  lastSyncedAtMs: number | null;
  handleLocationBroadcast: (event: GroupRideLocationUpdatedEvent) => void;
  upsertLocalFix: (fix: {
    rideId: string;
    userId: string;
    latitude: number;
    longitude: number;
    accuracyMeters: number | null;
    headingDegrees: number | null;
    speedMps: number | null;
    timestampMs: number;
  }) => void;
  refreshNow: () => Promise<void>;
}

const EMPTY_LOCATIONS: Record<string, GroupRideParticipantLocation> = {};

/**
 * Synchronizes live participant locations for an active Group Ride with:
 * - Race-safe initial fetch + Realtime monotonic merge (newer Realtime always wins)
 * - Strict ride isolation (keyed by rideId)
 * - Departed participant pruning (keeps stale active participants visible)
 * - Reconnect, online, visibilitychange, and native appStateChange resync
 * - Lightweight 5s freshness tick (zero idle 60Hz loop)
 */
export function useGroupRideLiveLocations({
  ride,
  currentUserId,
  isAuthenticated,
  isMapVisible,
  realtimeReconnectVersion = 0,
}: UseGroupRideLiveLocationsParams): UseGroupRideLiveLocationsResult {
  const activeRideId =
    isAuthenticated && ride && ride.status === 'active' && ride.isServerBacked
      ? ride.id
      : null;

  const activeParticipantIds = useMemo(() => {
    const ids = new Set<string>();
    if (ride) {
      for (const participant of ride.participants) {
        ids.add(participant.userId);
      }
    }
    return ids;
  }, [ride]);

  const activeParticipantIdsRef = useRef<ReadonlySet<string>>(activeParticipantIds);
  activeParticipantIdsRef.current = activeParticipantIds;

  const activeRideIdRef = useRef<string | null>(activeRideId);
  activeRideIdRef.current = activeRideId;

  // Store locations isolated by rideId so multi-ride sessions never mix coordinates.
  const storeByRideRef = useRef<Record<string, Record<string, GroupRideParticipantLocation>>>({});
  const inFlightFetchRef = useRef<Map<string, Promise<void>>>(new Map());

  const [locationsByUserId, setLocationsByUserId] =
    useState<Record<string, GroupRideParticipantLocation>>(EMPTY_LOCATIONS);
  const [syncStatus, setSyncStatus] = useState<GroupRideLiveSyncStatus>('idle');
  const [syncError, setSyncError] = useState<string | null>(null);
  const [lastSyncedAtMs, setLastSyncedAtMs] = useState<number | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const publishRideState = useCallback((rideId: string) => {
    if (activeRideIdRef.current !== rideId) return;
    const current = storeByRideRef.current[rideId] ?? EMPTY_LOCATIONS;
    setLocationsByUserId(current);
  }, []);

  // Reset/prune whenever the active ride, auth state, or participant list changes.
  useEffect(() => {
    if (!activeRideId) {
      setLocationsByUserId(EMPTY_LOCATIONS);
      setSyncStatus('idle');
      setSyncError(null);
      setLastSyncedAtMs(null);
      return;
    }

    const existing = storeByRideRef.current[activeRideId] ?? EMPTY_LOCATIONS;
    const pruned = pruneGroupRideLocations(existing, activeParticipantIds);
    if (pruned.removedUserIds.length > 0) {
      storeByRideRef.current[activeRideId] = pruned.next;
    }
    setLocationsByUserId(storeByRideRef.current[activeRideId] ?? EMPTY_LOCATIONS);
  }, [activeRideId, activeParticipantIds]);

  // Drop cached coordinates for any ride that is no longer active when auth signs out.
  useEffect(() => {
    if (!isAuthenticated || !currentUserId) {
      storeByRideRef.current = {};
      setLocationsByUserId(EMPTY_LOCATIONS);
      setSyncStatus('idle');
      setSyncError(null);
      setLastSyncedAtMs(null);
    }
  }, [isAuthenticated, currentUserId]);

  const fetchSnapshotForRide = useCallback(
    async (rideId: string, isInitial: boolean): Promise<void> => {
      const client = supabaseClient;
      if (!client || !isAuthenticated || !rideId) return;

      const existingFlight = inFlightFetchRef.current.get(rideId);
      if (existingFlight) {
        return existingFlight;
      }

      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        if (activeRideIdRef.current === rideId) {
          setSyncStatus('offline');
          setSyncError('Offline — showing last known participant positions.');
        }
        return;
      }

      if (activeRideIdRef.current === rideId) {
        setSyncStatus((prev) =>
          isInitial && prev !== 'live' ? 'loading' : 'reconnecting'
        );
      }

      const task = (async () => {
        try {
          const receivedAtMs = Date.now();
          const rows = await getGroupRideLocations(client, rideId);
          // Guard against ride switch/sign-out while fetch was in flight.
          if (activeRideIdRef.current !== rideId) return;

          const normalized: GroupRideParticipantLocation[] = [];
          for (const row of rows) {
            const parsed = validateAndNormalizeGroupRideLocation(
              { ...row, ride_id: rideId },
              rideId,
              receivedAtMs
            );
            if (parsed && activeParticipantIdsRef.current.has(parsed.userId)) {
              normalized.push(parsed);
            }
          }

          const currentMap = storeByRideRef.current[rideId] ?? EMPTY_LOCATIONS;
          const pruned = pruneGroupRideLocations(
            currentMap,
            activeParticipantIdsRef.current
          );
          const merged = mergeGroupRideLocations(pruned.next, normalized, rideId);
          storeByRideRef.current[rideId] = merged.next;
          publishRideState(rideId);

          setSyncStatus('live');
          setSyncError(null);
          setLastSyncedAtMs(Date.now());
          setNowMs(Date.now());
        } catch (err: unknown) {
          if (activeRideIdRef.current !== rideId) return;
          const isOffline =
            typeof navigator !== 'undefined' && navigator.onLine === false;
          setSyncStatus(isOffline ? 'offline' : 'error');
          setSyncError(
            isOffline
              ? 'Offline — showing last known participant positions.'
              : err instanceof Error && err.message.trim().length > 0
                ? err.message
                : 'Unable to sync live rider locations right now.'
          );
        } finally {
          inFlightFetchRef.current.delete(rideId);
        }
      })();

      inFlightFetchRef.current.set(rideId, task);
      return task;
    },
    [isAuthenticated, publishRideState]
  );

  // Initial snapshot fetch when the active ride map opens or switches rides.
  useEffect(() => {
    if (!activeRideId || !isMapVisible) return;
    void fetchSnapshotForRide(activeRideId, true);
  }, [activeRideId, isMapVisible, fetchSnapshotForRide]);

  // Re-sync after Realtime channel reconnects/resubscribes.
  const prevReconnectVersionRef = useRef(realtimeReconnectVersion);
  useEffect(() => {
    if (prevReconnectVersionRef.current === realtimeReconnectVersion) return;
    prevReconnectVersionRef.current = realtimeReconnectVersion;
    if (!activeRideId || !isMapVisible) return;
    void fetchSnapshotForRide(activeRideId, false);
  }, [activeRideId, isMapVisible, realtimeReconnectVersion, fetchSnapshotForRide]);

  // Re-sync on network restore, tab visibility return, and Capacitor app foreground resume.
  useEffect(() => {
    if (!activeRideId || !isMapVisible) return;

    const handleOnline = () => {
      void fetchSnapshotForRide(activeRideId, false);
    };
    const handleOffline = () => {
      setSyncStatus('offline');
      setSyncError('Offline — showing last known participant positions.');
    };
    const handleVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        setNowMs(Date.now());
        void fetchSnapshotForRide(activeRideId, false);
      }
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('online', handleOnline);
      window.addEventListener('offline', handleOffline);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibility);
    }

    let appStateHandle: { remove: () => Promise<void> } | null = null;
    let cancelled = false;
    if (Capacitor.isNativePlatform()) {
      void CapacitorApp.addListener('appStateChange', ({ isActive }) => {
        if (!cancelled && isActive) {
          setNowMs(Date.now());
          void fetchSnapshotForRide(activeRideId, false);
        }
      }).then((handle) => {
        if (cancelled) void handle.remove();
        else appStateHandle = handle;
      });
    }

    return () => {
      cancelled = true;
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', handleOnline);
        window.removeEventListener('offline', handleOffline);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibility);
      }
      if (appStateHandle) {
        void appStateHandle.remove();
      }
    };
  }, [activeRideId, isMapVisible, fetchSnapshotForRide]);

  // Lightweight freshness timer (every 5s while map is visible) to transition
  // live riders to stale visually without polling the server or running a 60Hz loop.
  useEffect(() => {
    if (!activeRideId || !isMapVisible || typeof window === 'undefined') return;
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, GROUP_RIDE_FRESHNESS_TICK_MS);
    return () => {
      window.clearInterval(timer);
    };
  }, [activeRideId, isMapVisible]);

  const handleLocationBroadcast = useCallback(
    (event: GroupRideLocationUpdatedEvent) => {
      const targetRideId = event.ride_id.trim();
      if (!targetRideId) return;

      const normalized = validateAndNormalizeGroupRideLocation(
        event,
        targetRideId,
        Date.now()
      );
      if (!normalized) return;

      // Drop broadcasts for non-participants of the currently inspected ride.
      if (
        activeRideIdRef.current === targetRideId &&
        !activeParticipantIdsRef.current.has(normalized.userId)
      ) {
        return;
      }

      const existing = storeByRideRef.current[targetRideId] ?? EMPTY_LOCATIONS;
      const merged = mergeGroupRideLocations(existing, [normalized], targetRideId);
      if (!merged.changed) return;

      storeByRideRef.current[targetRideId] = merged.next;
      if (activeRideIdRef.current === targetRideId) {
        setLocationsByUserId(merged.next);
        setSyncStatus('live');
        setSyncError(null);
        setLastSyncedAtMs(Date.now());
      }
    },
    []
  );

  const upsertLocalFix = useCallback(
    (fix: {
      rideId: string;
      userId: string;
      latitude: number;
      longitude: number;
      accuracyMeters: number | null;
      headingDegrees: number | null;
      speedMps: number | null;
      timestampMs: number;
    }) => {
      const nowIso = new Date(fix.timestampMs).toISOString();
      const normalized = validateAndNormalizeGroupRideLocation(
        {
          ride_id: fix.rideId,
          user_id: fix.userId,
          latitude: fix.latitude,
          longitude: fix.longitude,
          accuracy_m: fix.accuracyMeters,
          heading: fix.headingDegrees,
          speed: fix.speedMps,
          captured_at: nowIso,
          updated_at: nowIso,
          server_now: new Date(Date.now()).toISOString(),
        },
        fix.rideId,
        Date.now()
      );
      if (!normalized) return;

      const existing = storeByRideRef.current[fix.rideId] ?? EMPTY_LOCATIONS;
      const merged = mergeGroupRideLocations(existing, [normalized], fix.rideId);
      if (!merged.changed) return;

      storeByRideRef.current[fix.rideId] = merged.next;
      if (activeRideIdRef.current === fix.rideId) {
        setLocationsByUserId(merged.next);
      }
    },
    []
  );

  const refreshNow = useCallback(async () => {
    if (!activeRideId) return;
    await fetchSnapshotForRide(activeRideId, false);
  }, [activeRideId, fetchSnapshotForRide]);

  return {
    locationsByUserId,
    syncStatus,
    syncError,
    nowMs,
    lastSyncedAtMs,
    handleLocationBroadcast,
    upsertLocalFix,
    refreshNow,
  };
}
