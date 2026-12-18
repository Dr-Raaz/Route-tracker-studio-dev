import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import type { AuthState } from '../services/auth/authState';
import { supabaseClient } from '../services/supabase/client';
import { requestPushNotification } from '../services/notifications/pushNotificationService';
import type {
  CreateGroupRideInput,
  GroupRideFriendInvitationItem,
  GroupRideJoinRequestItem,
  GroupRideJoiningMethod,
  GroupRideQrSecret,
  GroupRideSafePreview,
  GroupRideSession,
  MyGroupRideInvitationItem,
  MyGroupRideRequestItem,
} from '../features/groupRide/groupRideTypes';
import { isUserLeader } from '../features/groupRide/groupRideLogic';
import {
  checkGroupUsernameAvailability as checkGroupUsernameAvailabilityRpc,
  createGroupRide as createGroupRideRpc,
  endGroupRide as endGroupRideRpc,
  getGroupRideDetails as getGroupRideDetailsRpc,
  getGroupRideQrToken as getGroupRideQrTokenRpc,
  inviteFriendsToGroupRide as inviteFriendsToGroupRideRpc,
  leaveGroupRide as leaveGroupRideRpc,
  listGroupRideFriendInvitations as listGroupRideFriendInvitationsRpc,
  listGroupRideJoinRequests as listGroupRideJoinRequestsRpc,
  listMyGroupRideInvitations as listMyGroupRideInvitationsRpc,
  listMyGroupRideRequests as listMyGroupRideRequestsRpc,
  listMyGroupRides as listMyGroupRidesRpc,
  previewGroupRideByCredentials as previewGroupRideByCredentialsRpc,
  previewGroupRideByQr as previewGroupRideByQrRpc,
  regenerateGroupRideQrToken as regenerateGroupRideQrTokenRpc,
  removeGroupRideParticipant as removeGroupRideParticipantRpc,
  requestJoinGroupRide as requestJoinGroupRideRpc,
  respondGroupRideFriendInvitation as respondGroupRideFriendInvitationRpc,
  respondGroupRideJoinRequest as respondGroupRideJoinRequestRpc,
  revokeGroupRideQrToken as revokeGroupRideQrTokenRpc,
  setGroupRideReadiness as setGroupRideReadinessRpc,
  startGroupRide as startGroupRideRpc,
  toUserFacingGroupRideError,
  updateGroupRideCredentials as updateGroupRideCredentialsRpc,
  updateGroupRideJoiningSettings as updateGroupRideJoiningSettingsRpc,
  updateGroupRideRoles as updateGroupRideRolesRpc,
} from '../services/groupRide/groupRideService';
import {
  groupRideLocalHistoryStore,
  type GroupRideLocalRecord,
} from '../services/groupRide/groupRideLocalHistoryStore';

export interface GroupRideController {
  activeRides: GroupRideSession[];
  selectedRideId: string | null;
  selectedRide: GroupRideSession | null;
  joinRequests: GroupRideJoinRequestItem[];
  rideInvitations: GroupRideFriendInvitationItem[];
  leaderQrToken: GroupRideQrSecret | null;
  myJoinRequests: MyGroupRideRequestItem[];
  myInvitations: MyGroupRideInvitationItem[];
  localRideRecords: GroupRideLocalRecord[];
  localRecordingRideId: string | null;
  isLoadingRides: boolean;
  isLoadingLobbyDetails: boolean;
  isSubmitting: boolean;
  busyActionKey: string | null;
  error: string | null;
  selectRide: (rideId: string | null) => void;
  reconcile: () => void;
  refreshLocalHistory: () => Promise<void>;
  deleteLocalRideHistory: (rideId: string) => Promise<void>;
  checkUsernameAvailability: (username: string) => Promise<boolean>;
  createRide: (input: CreateGroupRideInput) => Promise<GroupRideSession>;
  startRide: (rideId: string) => Promise<GroupRideSession>;
  endRide: (rideId: string) => Promise<void>;
  leaveRide: (rideId: string) => Promise<void>;
  assignSweep: (rideId: string, sweepUserId: string | null) => Promise<void>;
  transferLeader: (rideId: string, newLeaderUserId: string) => Promise<void>;
  setReadiness: (rideId: string, readiness: 'waiting' | 'ready') => Promise<void>;
  removeParticipant: (rideId: string, targetUserId: string) => Promise<void>;
  previewByQr: (qrToken: string) => Promise<GroupRideSafePreview>;
  previewByCredentials: (username: string, password: string) => Promise<GroupRideSafePreview>;
  requestJoin: (params: {
    rideId: string;
    joinMethod: GroupRideJoiningMethod;
    secret: string;
  }) => Promise<{ outcome: 'created' | 'already_pending' }>;
  cancelMyJoinRequest: (requestId: string) => Promise<void>;
  respondToJoinRequest: (
    requestId: string,
    decision: 'approve' | 'reject'
  ) => Promise<void>;
  inviteFriends: (rideId: string, friendUserIds: string[]) => Promise<number>;
  cancelRideFriendInvitation: (invitationId: string) => Promise<void>;
  respondToFriendInvitation: (
    invitationId: string,
    decision: 'accept' | 'decline'
  ) => Promise<string | null>;
  regenerateQrCode: (rideId: string) => Promise<GroupRideQrSecret>;
  revokeQrCode: (rideId: string) => Promise<void>;
  updateJoiningSettings: (params: {
    rideId: string;
    allowQrJoining: boolean;
    allowCredentialJoining: boolean;
    allowFriendInvitations: boolean;
  }) => Promise<void>;
  updateCredentials: (params: {
    rideId: string;
    groupPassword: string;
    groupUsername?: string | null;
  }) => Promise<{ invalidatedRequestCount: number }>;
  clearError: () => void;
}

export function useGroupRide(auth: AuthState): GroupRideController {
  const userId = auth.phase === 'authenticated' ? auth.userId : null;
  const isAuthenticated = Boolean(userId && supabaseClient);

  const [activeRides, setActiveRides] = useState<GroupRideSession[]>([]);
  const [selectedRideId, setSelectedRideId] = useState<string | null>(null);
  const [joinRequests, setJoinRequests] = useState<GroupRideJoinRequestItem[]>([]);
  const [rideInvitations, setRideInvitations] = useState<GroupRideFriendInvitationItem[]>([]);
  const [leaderQrToken, setLeaderQrToken] = useState<GroupRideQrSecret | null>(null);
  const [myJoinRequests, setMyJoinRequests] = useState<MyGroupRideRequestItem[]>([]);
  const [myInvitations, setMyInvitations] = useState<MyGroupRideInvitationItem[]>([]);
  const [localRideRecords, setLocalRideRecords] = useState<GroupRideLocalRecord[]>([]);
  const [localRecordingRideId, setLocalRecordingRideId] = useState<string | null>(null);

  const [isLoadingRides, setIsLoadingRides] = useState(false);
  const [isLoadingLobbyDetails, setIsLoadingLobbyDetails] = useState(false);
  const [busyActionKey, setBusyActionKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const activeUserIdRef = useRef<string | null>(userId);
  activeUserIdRef.current = userId;
  const selectedRideIdRef = useRef<string | null>(selectedRideId);
  selectedRideIdRef.current = selectedRideId;
  const activeRecordingIdRef = useRef<string | null>(null);

  const refreshLocalHistory = useCallback(async () => {
    try {
      const records = await groupRideLocalHistoryStore.listRecords();
      setLocalRideRecords(records);
    } catch (err) {
      console.warn('[group-ride] Failed to load local ride history.', err);
    }
  }, []);

  useEffect(() => {
    void refreshLocalHistory();
  }, [refreshLocalHistory]);

  const deleteLocalRideHistory = useCallback(
    async (rideId: string) => {
      setBusyActionKey(`delete-local:${rideId}`);
      try {
        await groupRideLocalHistoryStore.deleteRecord(rideId);
        await refreshLocalHistory();
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : 'Could not delete local ride record.';
        setError(msg);
        throw new Error(msg);
      } finally {
        setBusyActionKey(null);
      }
    },
    [refreshLocalHistory]
  );

  const refreshLeaderArtifacts = useCallback(
    async (ride: GroupRideSession | null) => {
      const client = supabaseClient;
      const uid = activeUserIdRef.current;
      if (!client || !uid || !ride || !isUserLeader(ride, uid)) {
        setJoinRequests([]);
        setRideInvitations([]);
        setLeaderQrToken(null);
        setIsLoadingLobbyDetails(false);
        return;
      }

      setIsLoadingLobbyDetails(true);
      try {
        const [requestsList, invitationsList, qrSecret] = await Promise.all([
          listGroupRideJoinRequestsRpc(client, ride.id).catch(() => []),
          listGroupRideFriendInvitationsRpc(client, ride.id).catch(() => []),
          ride.allowQrJoining && ride.qrActive
            ? getGroupRideQrTokenRpc(client, ride.id).catch(() => null)
            : Promise.resolve(null),
        ]);
        if (activeUserIdRef.current !== uid || selectedRideIdRef.current !== ride.id) {
          return;
        }
        setJoinRequests(requestsList);
        setRideInvitations(invitationsList);
        setLeaderQrToken(qrSecret);
      } finally {
        if (activeUserIdRef.current === uid) {
          setIsLoadingLobbyDetails(false);
        }
      }
    },
    []
  );

  const refreshAll = useCallback(async () => {
    const client = supabaseClient;
    const uid = activeUserIdRef.current;
    if (!client || !uid) {
      setActiveRides([]);
      setMyJoinRequests([]);
      setMyInvitations([]);
      setJoinRequests([]);
      setRideInvitations([]);
      setLeaderQrToken(null);
      setIsLoadingRides(false);
      return;
    }

    setIsLoadingRides(true);
    try {
      const [rides, requests, invitations] = await Promise.all([
        listMyGroupRidesRpc(client, uid),
        listMyGroupRideRequestsRpc(client).catch(() => []),
        listMyGroupRideInvitationsRpc(client).catch(() => []),
      ]);
      if (activeUserIdRef.current !== uid) return;
      setActiveRides(rides);
      setMyJoinRequests(requests);
      setMyInvitations(invitations);
      setError(null);

      const currentSelectedId = selectedRideIdRef.current;
      const refreshedSelected = currentSelectedId
        ? rides.find((r) => r.id === currentSelectedId) ?? null
        : null;
      await refreshLeaderArtifacts(refreshedSelected);
    } catch (err) {
      if (activeUserIdRef.current === uid) {
        setError(toUserFacingGroupRideError(err));
      }
    } finally {
      if (activeUserIdRef.current === uid) {
        setIsLoadingRides(false);
      }
    }
  }, [refreshLeaderArtifacts]);

  useEffect(() => {
    if (!isAuthenticated) {
      setActiveRides([]);
      setSelectedRideId(null);
      setJoinRequests([]);
      setRideInvitations([]);
      setLeaderQrToken(null);
      setMyJoinRequests([]);
      setMyInvitations([]);
      setError(null);
      setBusyActionKey(null);
      return;
    }
    void refreshAll();
  }, [isAuthenticated, userId, refreshAll]);

  const selectedRide = useMemo(
    () => (selectedRideId ? activeRides.find((r) => r.id === selectedRideId) ?? null : null),
    [activeRides, selectedRideId]
  );

  useEffect(() => {
    if (!isAuthenticated || !selectedRide) {
      setJoinRequests([]);
      setRideInvitations([]);
      setLeaderQrToken(null);
      return;
    }
    void refreshLeaderArtifacts(selectedRide);
  }, [
    isAuthenticated,
    selectedRide?.id,
    selectedRide?.leaderUserId,
    selectedRide?.allowQrJoining,
    selectedRide?.qrActive,
    selectedRide?.qrTokenVersion,
    selectedRide?.pendingJoinRequestCount,
    selectedRide?.pendingFriendInviteCount,
    refreshLeaderArtifacts,
  ]);

  // Isolated Local Group Ride Recording Lifecycle (separate from solo TrackingEngine/Journey)
  const liveActiveRide = useMemo(
    () => activeRides.find((r) => r.status === 'active') ?? null,
    [activeRides]
  );

  useEffect(() => {
    let cancelled = false;
    let watchId: number | null = null;

    const syncLocalRecording = async () => {
      const prevRecordingId = activeRecordingIdRef.current;

      if (liveActiveRide && userId) {
        const myParticipant = liveActiveRide.participants.find((p) => p.userId === userId);
        const myRole =
          myParticipant?.role ??
          (liveActiveRide.leaderUserId === userId
            ? 'leader'
            : liveActiveRide.sweepUserId === userId
              ? 'sweep'
              : 'rider');
        const names = liveActiveRide.participants.map((p) => p.displayName);

        if (prevRecordingId && prevRecordingId !== liveActiveRide.id) {
          await groupRideLocalHistoryStore
            .finalizeRideRecording(prevRecordingId)
            .catch(() => null);
        }

        if (prevRecordingId !== liveActiveRide.id) {
          await groupRideLocalHistoryStore
            .startRecording({
              rideId: liveActiveRide.id,
              name: liveActiveRide.name,
              groupUsername: liveActiveRide.groupUsername ?? null,
              destination: liveActiveRide.destination ?? null,
              transportCategory: liveActiveRide.transportCategory,
              role: myRole,
              participantCount: Math.max(1, liveActiveRide.participants.length),
              participantNames: names,
              startedAtMs: liveActiveRide.startedAtIso
                ? Date.parse(liveActiveRide.startedAtIso) || Date.now()
                : Date.now(),
            })
            .catch((err) => console.warn('[group-ride] Local recording start failed.', err));
          activeRecordingIdRef.current = liveActiveRide.id;
          if (!cancelled) {
            setLocalRecordingRideId(liveActiveRide.id);
          }
        } else {
          await groupRideLocalHistoryStore
            .updateMetadata(liveActiveRide.id, {
              name: liveActiveRide.name,
              groupUsername: liveActiveRide.groupUsername ?? null,
              destination: liveActiveRide.destination ?? null,
              transportCategory: liveActiveRide.transportCategory,
              role: myRole,
              participantCount: Math.max(1, liveActiveRide.participants.length),
              participantNames: names,
            })
            .catch(() => undefined);
        }

        // On Web, mirror browser geolocation fixes directly into isolated wayline-group-ride-db.
        // On Android native, FusedLocationEngine persists via GROUP_RIDE_RECORDING consumer directly into Room v2.
        if (
          !cancelled &&
          !Capacitor.isNativePlatform() &&
          typeof navigator !== 'undefined' &&
          navigator.geolocation
        ) {
          watchId = navigator.geolocation.watchPosition(
            (pos) => {
              if (cancelled || activeRecordingIdRef.current !== liveActiveRide.id) return;
              void groupRideLocalHistoryStore
                .appendTrackPoint(liveActiveRide.id, {
                  latitude: pos.coords.latitude,
                  longitude: pos.coords.longitude,
                  timestampMs: pos.timestamp || Date.now(),
                  accuracyMeters: Number.isFinite(pos.coords.accuracy)
                    ? pos.coords.accuracy
                    : null,
                  speedMps:
                    pos.coords.speed !== null && Number.isFinite(pos.coords.speed)
                      ? pos.coords.speed
                      : null,
                  headingDegrees:
                    pos.coords.heading !== null && Number.isFinite(pos.coords.heading)
                      ? pos.coords.heading
                      : null,
                })
                .then(() => {
                  if (!cancelled) void refreshLocalHistory();
                })
                .catch(() => undefined);
            },
            () => undefined,
            { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 }
          );
        }
      } else if (prevRecordingId) {
        activeRecordingIdRef.current = null;
        if (!cancelled) {
          setLocalRecordingRideId(null);
        }
        await groupRideLocalHistoryStore
          .finalizeRideRecording(prevRecordingId)
          .catch(() => null);
        if (!cancelled) {
          await refreshLocalHistory();
        }
      }
    };

    void syncLocalRecording();

    return () => {
      cancelled = true;
      if (
        watchId !== null &&
        typeof navigator !== 'undefined' &&
        navigator.geolocation
      ) {
        navigator.geolocation.clearWatch(watchId);
      }
    };
  }, [
    liveActiveRide?.id,
    liveActiveRide?.name,
    liveActiveRide?.groupUsername,
    liveActiveRide?.destination,
    liveActiveRide?.transportCategory,
    liveActiveRide?.leaderUserId,
    liveActiveRide?.sweepUserId,
    liveActiveRide?.participants.length,
    userId,
    refreshLocalHistory,
  ]);

  const selectRide = useCallback((rideId: string | null) => {
    setSelectedRideId(rideId);
  }, []);

  const reconcile = useCallback(() => {
    void refreshAll();
  }, [refreshAll]);

  const checkUsernameAvailability = useCallback(async (username: string): Promise<boolean> => {
    const client = supabaseClient;
    if (!client) return false;
    return checkGroupUsernameAvailabilityRpc(client, username);
  }, []);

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

  const endRide = useCallback(
    async (rideId: string): Promise<void> => {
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
        if (activeRecordingIdRef.current === rideId) {
          activeRecordingIdRef.current = null;
          setLocalRecordingRideId(null);
        }
        await groupRideLocalHistoryStore
          .finalizeRideRecording(rideId, result.endedAtIso)
          .catch(() => null);
        await refreshLocalHistory();

        setActiveRides((prev) => prev.filter((r) => r.id !== rideId));
        setSelectedRideId((prev) => (prev === rideId ? null : prev));
      } catch (err) {
        const msg = toUserFacingGroupRideError(err);
        setError(msg);
        throw new Error(msg);
      } finally {
        setBusyActionKey(null);
      }
    },
    [refreshLocalHistory]
  );

  const leaveRide = useCallback(
    async (rideId: string): Promise<void> => {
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
        if (activeRecordingIdRef.current === rideId) {
          activeRecordingIdRef.current = null;
          setLocalRecordingRideId(null);
        }
        await groupRideLocalHistoryStore
          .finalizeRideRecording(rideId, result.leftAtIso)
          .catch(() => null);
        await refreshLocalHistory();

        setActiveRides((prev) => prev.filter((r) => r.id !== rideId));
        setSelectedRideId((prev) => (prev === rideId ? null : prev));
      } catch (err) {
        const msg = toUserFacingGroupRideError(err);
        setError(msg);
        throw new Error(msg);
      } finally {
        setBusyActionKey(null);
      }
    },
    [refreshLocalHistory]
  );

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

  const removeParticipant = useCallback(
    async (rideId: string, targetUserId: string): Promise<void> => {
      const client = supabaseClient;
      const uid = activeUserIdRef.current;
      if (!client || !uid) return;
      setBusyActionKey(`remove-participant:${targetUserId}`);
      setError(null);
      try {
        const result = await removeGroupRideParticipantRpc(client, rideId, targetUserId);
        if (result.eventId) {
          void requestPushNotification(client, {
            kind: 'group_ride_event',
            event_id: result.eventId,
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

  const previewByQr = useCallback(
    async (qrToken: string): Promise<GroupRideSafePreview> => {
      const client = supabaseClient;
      if (!client || !activeUserIdRef.current) {
        throw new Error('Sign in with your ChaTrack account to preview this Group Ride.');
      }
      setBusyActionKey('preview-qr');
      setError(null);
      try {
        return await previewGroupRideByQrRpc(client, qrToken);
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

  const previewByCredentials = useCallback(
    async (username: string, password: string): Promise<GroupRideSafePreview> => {
      const client = supabaseClient;
      if (!client || !activeUserIdRef.current) {
        throw new Error('Sign in with your ChaTrack account to verify Group Ride credentials.');
      }
      setBusyActionKey('preview-credentials');
      setError(null);
      try {
        return await previewGroupRideByCredentialsRpc(client, username, password);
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

  const requestJoin = useCallback(
    async (params: {
      rideId: string;
      joinMethod: GroupRideJoiningMethod;
      secret: string;
    }): Promise<{ outcome: 'created' | 'already_pending' }> => {
      const client = supabaseClient;
      if (!client || !activeUserIdRef.current) {
        throw new Error('Sign in required to send a Group Ride join request.');
      }
      setBusyActionKey(`request-join:${params.rideId}`);
      setError(null);
      try {
        const res = await requestJoinGroupRideRpc(client, params);
        if (res.eventId) {
          void requestPushNotification(client, {
            kind: 'group_ride_event',
            event_id: res.eventId,
          });
        }
        await refreshAll();
        return { outcome: res.outcome };
      } catch (err) {
        const msg = toUserFacingGroupRideError(err);
        setError(msg);
        throw new Error(msg);
      } finally {
        setBusyActionKey(null);
      }
    },
    [refreshAll]
  );

  const cancelMyJoinRequest = useCallback(
    async (requestId: string): Promise<void> => {
      const client = supabaseClient;
      if (!client || !activeUserIdRef.current) return;
      setBusyActionKey(`cancel-request:${requestId}`);
      setError(null);
      try {
        await respondGroupRideJoinRequestRpc(client, requestId, 'cancel');
        await refreshAll();
      } catch (err) {
        const msg = toUserFacingGroupRideError(err);
        setError(msg);
        throw new Error(msg);
      } finally {
        setBusyActionKey(null);
      }
    },
    [refreshAll]
  );

  const respondToJoinRequest = useCallback(
    async (requestId: string, decision: 'approve' | 'reject'): Promise<void> => {
      const client = supabaseClient;
      if (!client || !activeUserIdRef.current) return;
      setBusyActionKey(`join-request:${decision}:${requestId}`);
      setError(null);
      try {
        const res = await respondGroupRideJoinRequestRpc(client, requestId, decision);
        if (res.eventId) {
          void requestPushNotification(client, {
            kind: 'group_ride_event',
            event_id: res.eventId,
          });
        }
        await refreshAll();
      } catch (err) {
        const msg = toUserFacingGroupRideError(err);
        setError(msg);
        throw new Error(msg);
      } finally {
        setBusyActionKey(null);
      }
    },
    [refreshAll]
  );

  const inviteFriends = useCallback(
    async (rideId: string, friendUserIds: string[]): Promise<number> => {
      const client = supabaseClient;
      if (!client || !activeUserIdRef.current || friendUserIds.length === 0) return 0;
      setBusyActionKey(`invite-friends:${rideId}`);
      setError(null);
      try {
        const results = await inviteFriendsToGroupRideRpc(client, rideId, friendUserIds);
        for (const item of results) {
          if (item.outcome === 'created' && item.eventId) {
            void requestPushNotification(client, {
              kind: 'group_ride_event',
              event_id: item.eventId,
            });
          }
        }
        await refreshAll();
        return results.filter((r) => r.outcome === 'created').length;
      } catch (err) {
        const msg = toUserFacingGroupRideError(err);
        setError(msg);
        throw new Error(msg);
      } finally {
        setBusyActionKey(null);
      }
    },
    [refreshAll]
  );

  const cancelRideFriendInvitation = useCallback(
    async (invitationId: string): Promise<void> => {
      const client = supabaseClient;
      if (!client || !activeUserIdRef.current) return;
      setBusyActionKey(`cancel-invite:${invitationId}`);
      setError(null);
      try {
        await respondGroupRideFriendInvitationRpc(client, invitationId, 'cancel');
        await refreshAll();
      } catch (err) {
        const msg = toUserFacingGroupRideError(err);
        setError(msg);
        throw new Error(msg);
      } finally {
        setBusyActionKey(null);
      }
    },
    [refreshAll]
  );

  const respondToFriendInvitation = useCallback(
    async (
      invitationId: string,
      decision: 'accept' | 'decline'
    ): Promise<string | null> => {
      const client = supabaseClient;
      if (!client || !activeUserIdRef.current) return null;
      setBusyActionKey(`friend-invite:${decision}:${invitationId}`);
      setError(null);
      try {
        const res = await respondGroupRideFriendInvitationRpc(
          client,
          invitationId,
          decision
        );
        if (res.eventId) {
          void requestPushNotification(client, {
            kind: 'group_ride_event',
            event_id: res.eventId,
          });
        }
        await refreshAll();
        if (decision === 'accept') {
          setSelectedRideId(res.rideId);
          return res.rideId;
        }
        return null;
      } catch (err) {
        const msg = toUserFacingGroupRideError(err);
        setError(msg);
        throw new Error(msg);
      } finally {
        setBusyActionKey(null);
      }
    },
    [refreshAll]
  );

  const regenerateQrCode = useCallback(
    async (rideId: string): Promise<GroupRideQrSecret> => {
      const client = supabaseClient;
      const uid = activeUserIdRef.current;
      if (!client || !uid) {
        throw new Error('Sign in required to regenerate QR code.');
      }
      setBusyActionKey(`qr-regenerate:${rideId}`);
      setError(null);
      try {
        const minted = await regenerateGroupRideQrTokenRpc(client, rideId);
        setLeaderQrToken(minted);
        const refreshed = await getGroupRideDetailsRpc(client, rideId, uid);
        if (refreshed) {
          setActiveRides((prev) =>
            prev.map((r) => (r.id === refreshed.id ? refreshed : r))
          );
        }
        return minted;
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

  const revokeQrCode = useCallback(async (rideId: string): Promise<void> => {
    const client = supabaseClient;
    const uid = activeUserIdRef.current;
    if (!client || !uid) return;
    setBusyActionKey(`qr-revoke:${rideId}`);
    setError(null);
    try {
      await revokeGroupRideQrTokenRpc(client, rideId);
      setLeaderQrToken(null);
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
  }, []);

  const updateJoiningSettings = useCallback(
    async (params: {
      rideId: string;
      allowQrJoining: boolean;
      allowCredentialJoining: boolean;
      allowFriendInvitations: boolean;
    }): Promise<void> => {
      const client = supabaseClient;
      const uid = activeUserIdRef.current;
      if (!client || !uid) return;
      setBusyActionKey(`settings:${params.rideId}`);
      setError(null);
      try {
        await updateGroupRideJoiningSettingsRpc(client, params);
        const refreshed = await getGroupRideDetailsRpc(client, params.rideId, uid);
        if (refreshed) {
          setActiveRides((prev) =>
            prev.map((r) => (r.id === refreshed.id ? refreshed : r))
          );
          await refreshLeaderArtifacts(refreshed);
        }
      } catch (err) {
        const msg = toUserFacingGroupRideError(err);
        setError(msg);
        throw new Error(msg);
      } finally {
        setBusyActionKey(null);
      }
    },
    [refreshLeaderArtifacts]
  );

  const updateCredentials = useCallback(
    async (params: {
      rideId: string;
      groupPassword: string;
      groupUsername?: string | null;
    }): Promise<{ invalidatedRequestCount: number }> => {
      const client = supabaseClient;
      const uid = activeUserIdRef.current;
      if (!client || !uid) {
        throw new Error('Sign in required to update Group Ride credentials.');
      }
      setBusyActionKey(`credentials:${params.rideId}`);
      setError(null);
      try {
        const res = await updateGroupRideCredentialsRpc(client, params);
        const refreshed = await getGroupRideDetailsRpc(client, params.rideId, uid);
        if (refreshed) {
          setActiveRides((prev) =>
            prev.map((r) => (r.id === refreshed.id ? refreshed : r))
          );
        }
        return { invalidatedRequestCount: res.invalidatedRequestCount };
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
    joinRequests,
    rideInvitations,
    leaderQrToken,
    myJoinRequests,
    myInvitations,
    localRideRecords,
    localRecordingRideId,
    isLoadingRides,
    isLoadingLobbyDetails,
    isSubmitting: busyActionKey !== null,
    busyActionKey,
    error,
    selectRide,
    reconcile,
    refreshLocalHistory,
    deleteLocalRideHistory,
    checkUsernameAvailability,
    createRide,
    startRide,
    endRide,
    leaveRide,
    assignSweep,
    transferLeader,
    setReadiness,
    removeParticipant,
    previewByQr,
    previewByCredentials,
    requestJoin,
    cancelMyJoinRequest,
    respondToJoinRequest,
    inviteFriends,
    cancelRideFriendInvitation,
    respondToFriendInvitation,
    regenerateQrCode,
    revokeQrCode,
    updateJoiningSettings,
    updateCredentials,
    clearError,
  };
}
