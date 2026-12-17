import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AuthState } from '../services/auth/authState';
import { supabaseClient } from '../services/supabase/client';
import { requestPushNotification } from '../services/notifications/pushNotificationService';
import type {
  CreateGroupRideInput,
  GroupRideInvitationMetadata,
  GroupRideSession,
  IssuedGroupRideInvitation,
} from '../features/groupRide/groupRideTypes';
import {
  createGroupRide as createGroupRideRpc,
  createGroupRideInvitation as createGroupRideInvitationRpc,
  endGroupRide as endGroupRideRpc,
  getGroupRideDetails as getGroupRideDetailsRpc,
  leaveGroupRide as leaveGroupRideRpc,
  listGroupRideInvitations as listGroupRideInvitationsRpc,
  listMyGroupRides as listMyGroupRidesRpc,
  redeemGroupRideInvitation as redeemGroupRideInvitationRpc,
  revokeGroupRideInvitation as revokeGroupRideInvitationRpc,
  setGroupRideReadiness as setGroupRideReadinessRpc,
  startGroupRide as startGroupRideRpc,
  toUserFacingGroupRideError,
  updateGroupRideRoles as updateGroupRideRolesRpc,
} from '../services/groupRide/groupRideService';

export interface GroupRideController {
  activeRides: GroupRideSession[];
  selectedRideId: string | null;
  selectedRide: GroupRideSession | null;
  invitations: GroupRideInvitationMetadata[];
  latestIssuedInvitation: IssuedGroupRideInvitation | null;
  isLoadingRides: boolean;
  isLoadingInvitations: boolean;
  isSubmitting: boolean;
  busyActionKey: string | null;
  error: string | null;
  selectRide: (rideId: string | null) => void;
  reconcile: () => void;
  refreshInvitations: (rideId: string) => Promise<void>;
  createRide: (input: CreateGroupRideInput) => Promise<GroupRideSession>;
  redeemInvitation: (tokenOrCode: string) => Promise<GroupRideSession>;
  createInvitation: (params: {
    rideId: string;
    expiresInHours?: number;
    maxUses?: number;
    label?: string;
  }) => Promise<IssuedGroupRideInvitation>;
  revokeInvitation: (rideId: string, invitationId: string) => Promise<void>;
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
  const [invitations, setInvitations] = useState<GroupRideInvitationMetadata[]>([]);
  const [issuedByRideId, setIssuedByRideId] = useState<
    Record<string, IssuedGroupRideInvitation>
  >({});
  const [isLoadingRides, setIsLoadingRides] = useState(false);
  const [isLoadingInvitations, setIsLoadingInvitations] = useState(false);
  const [busyActionKey, setBusyActionKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const activeUserIdRef = useRef<string | null>(userId);
  activeUserIdRef.current = userId;

  const selectedRideIdRef = useRef<string | null>(selectedRideId);
  selectedRideIdRef.current = selectedRideId;

  const refreshAll = useCallback(async () => {
    const client = supabaseClient;
    const uid = activeUserIdRef.current;
    if (!client || !uid) {
      setActiveRides([]);
      setInvitations([]);
      setIsLoadingRides(false);
      return;
    }

    setIsLoadingRides(true);
    try {
      const rides = await listMyGroupRidesRpc(client, uid);
      if (activeUserIdRef.current !== uid) return;
      setActiveRides(rides);
      setError(null);

      const currentSelectedId = selectedRideIdRef.current;
      if (currentSelectedId) {
        const selected = rides.find((r) => r.id === currentSelectedId) ?? null;
        if (!selected) {
          setInvitations([]);
        } else if (selected.leaderUserId === uid) {
          try {
            const invs = await listGroupRideInvitationsRpc(client, selected.id);
            if (activeUserIdRef.current === uid) {
              setInvitations(invs);
            }
          } catch {
            // Preserve rides state if leader changed concurrently.
          }
        }
      }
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
      setInvitations([]);
      setIssuedByRideId({});
      setError(null);
      setBusyActionKey(null);
      return;
    }
    void refreshAll();
  }, [isAuthenticated, userId, refreshAll]);

  const refreshInvitations = useCallback(async (rideId: string) => {
    const client = supabaseClient;
    const uid = activeUserIdRef.current;
    if (!client || !uid) return;
    setIsLoadingInvitations(true);
    try {
      const rows = await listGroupRideInvitationsRpc(client, rideId);
      if (activeUserIdRef.current === uid) {
        setInvitations(rows);
      }
    } catch (err) {
      if (activeUserIdRef.current === uid) {
        setError(toUserFacingGroupRideError(err));
      }
    } finally {
      if (activeUserIdRef.current === uid) {
        setIsLoadingInvitations(false);
      }
    }
  }, []);

  const selectRide = useCallback(
    (rideId: string | null) => {
      setSelectedRideId(rideId);
      setInvitations([]);
      if (!rideId || !supabaseClient || !activeUserIdRef.current) return;
      const matched = activeRides.find((r) => r.id === rideId);
      if (matched && matched.leaderUserId === activeUserIdRef.current) {
        void refreshInvitations(rideId);
      }
    },
    [activeRides, refreshInvitations]
  );

  const reconcile = useCallback(() => {
    void refreshAll();
  }, [refreshAll]);

  const selectedRide = useMemo(
    () => (selectedRideId ? activeRides.find((r) => r.id === selectedRideId) ?? null : null),
    [activeRides, selectedRideId]
  );

  const latestIssuedInvitation = useMemo(() => {
    if (!selectedRideId) return null;
    const issued = issuedByRideId[selectedRideId] ?? null;
    if (!issued) return null;
    const serverInv = invitations.find((i) => i.invitationId === issued.invitationId);
    if (serverInv && serverInv.status !== 'active') {
      return null;
    }
    return issued;
  }, [invitations, issuedByRideId, selectedRideId]);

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
        setInvitations([]);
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

  const redeemInvitation = useCallback(async (tokenOrCode: string): Promise<GroupRideSession> => {
    const client = supabaseClient;
    const uid = activeUserIdRef.current;
    if (!client || !uid) {
      throw new Error('Sign in with your ChaTrack account before redeeming an invitation.');
    }
    setBusyActionKey('redeem-invite');
    setError(null);
    try {
      const { ride, joinedEventId } = await redeemGroupRideInvitationRpc(
        client,
        tokenOrCode,
        uid
      );
      setActiveRides((prev) => [ride, ...prev.filter((r) => r.id !== ride.id)]);
      setSelectedRideId(ride.id);
      if (joinedEventId) {
        void requestPushNotification(client, {
          kind: 'group_ride_event',
          event_id: joinedEventId,
        });
      }
      return ride;
    } catch (err) {
      const msg = toUserFacingGroupRideError(err);
      setError(msg);
      throw new Error(msg);
    } finally {
      setBusyActionKey(null);
    }
  }, []);

  const createInvitation = useCallback(
    async (params: {
      rideId: string;
      expiresInHours?: number;
      maxUses?: number;
      label?: string;
    }): Promise<IssuedGroupRideInvitation> => {
      const client = supabaseClient;
      const uid = activeUserIdRef.current;
      if (!client || !uid) {
        throw new Error('Sign in required to generate invitations.');
      }
      setBusyActionKey(`create-invite:${params.rideId}`);
      setError(null);
      try {
        const issued = await createGroupRideInvitationRpc(client, params);
        setIssuedByRideId((prev) => ({
          ...prev,
          [params.rideId]: issued,
        }));
        await refreshInvitations(params.rideId);
        return issued;
      } catch (err) {
        const msg = toUserFacingGroupRideError(err);
        setError(msg);
        throw new Error(msg);
      } finally {
        setBusyActionKey(null);
      }
    },
    [refreshInvitations]
  );

  const revokeInvitation = useCallback(
    async (rideId: string, invitationId: string): Promise<void> => {
      const client = supabaseClient;
      const uid = activeUserIdRef.current;
      if (!client || !uid) return;
      setBusyActionKey(`revoke-invite:${invitationId}`);
      setError(null);
      try {
        await revokeGroupRideInvitationRpc(client, invitationId);
        setIssuedByRideId((prev) => {
          if (prev[rideId]?.invitationId !== invitationId) return prev;
          const next = { ...prev };
          delete next[rideId];
          return next;
        });
        await refreshInvitations(rideId);
      } catch (err) {
        const msg = toUserFacingGroupRideError(err);
        setError(msg);
        throw new Error(msg);
      } finally {
        setBusyActionKey(null);
      }
    },
    [refreshInvitations]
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
      setInvitations([]);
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
      setInvitations([]);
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
          if (refreshed.leaderUserId !== uid) {
            setInvitations([]);
          }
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
    invitations,
    latestIssuedInvitation,
    isLoadingRides,
    isLoadingInvitations,
    isSubmitting: busyActionKey !== null,
    busyActionKey,
    error,
    selectRide,
    reconcile,
    refreshInvitations,
    createRide,
    redeemInvitation,
    createInvitation,
    revokeInvitation,
    startRide,
    endRide,
    leaveRide,
    assignSweep,
    transferLeader,
    setReadiness,
    clearError,
  };
}
