import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AuthState } from '../services/auth/authState';
import { supabaseClient } from '../services/supabase/client';
import { requestPushNotification } from '../services/notifications/pushNotificationService';
import type {
  CreateGroupRideInput,
  GroupRideSession,
} from '../features/groupRide/groupRideTypes';
import {
  createGroupRide as createGroupRideRpc,
  endGroupRide as endGroupRideRpc,
  getGroupRideDetails as getGroupRideDetailsRpc,
  leaveGroupRide as leaveGroupRideRpc,
  listMyGroupRides as listMyGroupRidesRpc,
  setGroupRideReadiness as setGroupRideReadinessRpc,
  startGroupRide as startGroupRideRpc,
  toUserFacingGroupRideError,
  updateGroupRideRoles as updateGroupRideRolesRpc,
} from '../services/groupRide/groupRideService';

export interface GroupRideController {
  activeRides: GroupRideSession[];
  selectedRideId: string | null;
  selectedRide: GroupRideSession | null;
  isLoadingRides: boolean;
  isSubmitting: boolean;
  busyActionKey: string | null;
  error: string | null;
  selectRide: (rideId: string | null) => void;
  reconcile: () => void;
  createRide: (input: CreateGroupRideInput) => Promise<GroupRideSession>;
  startRide: (rideId: string) => Promise<GroupRideSession>;
  endRide: (rideId: string) => Promise<void>;
  leaveRide: (rideId: string) => Promise<void>;
  assignSweep: (rideId: string, sweepUserId: string | null) => Promise<void>;
  transferLeader: (rideId: string, newLeaderUserId: string) => Promise<void>;
  setReadiness: (rideId: string, readiness: 'waiting' | 'ready') => Promise<void>;
  clearError: () => void;
}

export function useGroupRide(auth: AuthState): GroupRideController {
  const userId = auth.phase === 'authenticated' ? auth.userId : null;
  const isAuthenticated = Boolean(userId && supabaseClient);

  const [activeRides, setActiveRides] = useState<GroupRideSession[]>([]);
  const [selectedRideId, setSelectedRideId] = useState<string | null>(null);
  const [isLoadingRides, setIsLoadingRides] = useState(false);
  const [busyActionKey, setBusyActionKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const activeUserIdRef = useRef<string | null>(userId);
  activeUserIdRef.current = userId;

  const refreshAll = useCallback(async () => {
    const client = supabaseClient;
    const uid = activeUserIdRef.current;
    if (!client || !uid) {
      setActiveRides([]);
      setIsLoadingRides(false);
      return;
    }

    setIsLoadingRides(true);
    try {
      const rides = await listMyGroupRidesRpc(client, uid);
      if (activeUserIdRef.current !== uid) return;
      setActiveRides(rides);
      setError(null);
    } catch (err) {
      if (activeUserIdRef.current === uid) {
        setError(toUserFacingGroupRideError(err));
      }
    } finally {
      if (activeUserIdRef.current === uid) {
        setIsLoadingRides(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!isAuthenticated) {
      setActiveRides([]);
      setSelectedRideId(null);
      setError(null);
      setBusyActionKey(null);
      return;
    }
    void refreshAll();
  }, [isAuthenticated, userId, refreshAll]);

  const selectRide = useCallback((rideId: string | null) => {
    setSelectedRideId(rideId);
  }, []);

  const reconcile = useCallback(() => {
    void refreshAll();
  }, [refreshAll]);

  const selectedRide = useMemo(
    () => (selectedRideId ? activeRides.find((r) => r.id === selectedRideId) ?? null : null),
    [activeRides, selectedRideId]
  );

  const createRide = useCallback(
    async (input: CreateGroupRideInput): Promise<GroupRideSession> => {
      const client = supabaseClient;
      const uid = activeUserIdRef.current;
      if (!client || !uid) {
        throw new Error('Sign in with your ChaTrack account to create a Group Ride.');
      }
      setBusyActionKey('create-ride');
      setError(null);
      try {
        const created = await createGroupRideRpc(client, input, uid);
        setActiveRides((prev) => [created, ...prev.filter((r) => r.id !== created.id)]);
        setSelectedRideId(created.id);
        return created;
      } catch (err) {
        const msg = toUserFacingGroupRideError(err);
        setError(msg);
        throw new Error(msg);
      } finally {
        setBusyActionKey(null);
      }
    },
    []
  );

  const startRide = useCallback(async (rideId: string): Promise<GroupRideSession> => {
    const client = supabaseClient;
    const uid = activeUserIdRef.current;
    if (!client || !uid) {
      throw new Error('Sign in required to start the Group Ride.');
    }
    setBusyActionKey(`start-ride:${rideId}`);
    setError(null);
    try {
      const result = await startGroupRideRpc(client, rideId);
      if (result.eventId) {
        void requestPushNotification(client, {
          kind: 'group_ride_event',
          event_id: result.eventId,
        });
      }
      const updated = await getGroupRideDetailsRpc(client, rideId, uid);
      if (updated) {
        setActiveRides((prev) =>
          prev.map((r) => (r.id === updated.id ? updated : r))
        );
        return updated;
      }
      throw new Error('Ride started, but could not refresh updated ride details.');
    } catch (err) {
      const msg = toUserFacingGroupRideError(err);
      setError(msg);
      throw new Error(msg);
    } finally {
      setBusyActionKey(null);
    }
  }, []);

  const endRide = useCallback(async (rideId: string): Promise<void> => {
    const client = supabaseClient;
    const uid = activeUserIdRef.current;
    if (!client || !uid) return;
    setBusyActionKey(`end-ride:${rideId}`);
    setError(null);
    try {
      const result = await endGroupRideRpc(client, rideId);
      if (result.eventId) {
        void requestPushNotification(client, {
          kind: 'group_ride_event',
          event_id: result.eventId,
        });
      }
      setActiveRides((prev) => prev.filter((r) => r.id !== rideId));
      setSelectedRideId((prev) => (prev === rideId ? null : prev));
    } catch (err) {
      const msg = toUserFacingGroupRideError(err);
      setError(msg);
      throw new Error(msg);
    } finally {
      setBusyActionKey(null);
    }
  }, []);

  const leaveRide = useCallback(async (rideId: string): Promise<void> => {
    const client = supabaseClient;
    const uid = activeUserIdRef.current;
    if (!client || !uid) return;
    setBusyActionKey(`leave-ride:${rideId}`);
    setError(null);
    try {
      const result = await leaveGroupRideRpc(client, rideId);
      if (result.eventId) {
        void requestPushNotification(client, {
          kind: 'group_ride_event',
          event_id: result.eventId,
        });
      }
      setActiveRides((prev) => prev.filter((r) => r.id !== rideId));
      setSelectedRideId((prev) => (prev === rideId ? null : prev));
    } catch (err) {
      const msg = toUserFacingGroupRideError(err);
      setError(msg);
      throw new Error(msg);
    } finally {
      setBusyActionKey(null);
    }
  }, []);

  const assignSweep = useCallback(
    async (rideId: string, sweepUserId: string | null): Promise<void> => {
      const client = supabaseClient;
      const uid = activeUserIdRef.current;
      if (!client || !uid) return;
      setBusyActionKey(`sweep:${rideId}`);
      setError(null);
      try {
        const result = await updateGroupRideRolesRpc(client, {
          rideId,
          sweepUserId: sweepUserId ?? null,
          clearSweep: sweepUserId === null,
        });
        if (result.latestEventId) {
          void requestPushNotification(client, {
            kind: 'group_ride_event',
            event_id: result.latestEventId,
          });
        }
        const refreshed = await getGroupRideDetailsRpc(client, rideId, uid);
        if (refreshed) {
          setActiveRides((prev) =>
            prev.map((r) => (r.id === refreshed.id ? refreshed : r))
          );
        }
      } catch (err) {
        const msg = toUserFacingGroupRideError(err);
        setError(msg);
        throw new Error(msg);
      } finally {
        setBusyActionKey(null);
      }
    },
    []
  );

  const transferLeader = useCallback(
    async (rideId: string, newLeaderUserId: string): Promise<void> => {
      const client = supabaseClient;
      const uid = activeUserIdRef.current;
      if (!client || !uid) return;
      setBusyActionKey(`leader:${rideId}`);
      setError(null);
      try {
        const result = await updateGroupRideRolesRpc(client, {
          rideId,
          newLeaderUserId,
        });
        if (result.latestEventId) {
          void requestPushNotification(client, {
            kind: 'group_ride_event',
            event_id: result.latestEventId,
          });
        }
        const refreshed = await getGroupRideDetailsRpc(client, rideId, uid);
        if (refreshed) {
          setActiveRides((prev) =>
            prev.map((r) => (r.id === refreshed.id ? refreshed : r))
          );
        }
      } catch (err) {
        const msg = toUserFacingGroupRideError(err);
        setError(msg);
        throw new Error(msg);
      } finally {
        setBusyActionKey(null);
      }
    },
    []
  );

  const setReadiness = useCallback(
    async (rideId: string, readiness: 'waiting' | 'ready'): Promise<void> => {
      const client = supabaseClient;
      const uid = activeUserIdRef.current;
      if (!client || !uid) return;
      setBusyActionKey(`readiness:${rideId}`);
      setError(null);
      try {
        await setGroupRideReadinessRpc(client, rideId, readiness);
        const refreshed = await getGroupRideDetailsRpc(client, rideId, uid);
        if (refreshed) {
          setActiveRides((prev) =>
            prev.map((r) => (r.id === refreshed.id ? refreshed : r))
          );
        }
      } catch (err) {
        const msg = toUserFacingGroupRideError(err);
        setError(msg);
        throw new Error(msg);
      } finally {
        setBusyActionKey(null);
      }
    },
    []
  );

  const clearError = useCallback(() => setError(null), []);

  return {
    activeRides,
    selectedRideId,
    selectedRide,
    isLoadingRides,
    isSubmitting: busyActionKey !== null,
    busyActionKey,
    error,
    selectRide,
    reconcile,
    createRide,
    startRide,
    endRide,
    leaveRide,
    assignSweep,
    transferLeader,
    setReadiness,
    clearError,
  };
}
