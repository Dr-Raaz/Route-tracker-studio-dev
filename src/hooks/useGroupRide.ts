import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { App as CapacitorApp } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import type { AuthState } from '../services/auth/authState';
import { supabaseClient, supabaseConfiguration } from '../services/supabase/client';
import { requestPushNotification } from '../services/notifications/pushNotificationService';
import type {
  CreateGroupRideInput,
  GroupRideFriendInvitationItem,
  GroupRideJoinRequestItem,
  GroupRideJoiningMethod,
  GroupRideSafePreview,
  GroupRideSession,
  MyGroupRideInvitationItem,
  MyGroupRideRequestItem,
} from '../features/groupRide/groupRideTypes';
import { isUserLeader } from '../features/groupRide/groupRideLogic';
import {
  createGroupRideRecordingSyncController,
  classifyGeolocationError,
  INITIAL_GROUP_RIDE_TRACKING_STATUS,
  type GroupRideTrackingStatus,
} from '../features/groupRide/groupRideRecordingSync';
import {
  evaluateGroupRidePublishSample,
  type GroupRidePublishState,
} from '../features/groupRide/groupRideLiveLocationLogic';
import { isTerminalRideError } from '../features/groupRide/groupRideHistoryLogic';
import { getSharedGroupRideVoiceCoordinator } from '../services/groupRide/groupRideVoiceService';
import { WaylineTracking } from '../services/gps/WaylineTrackingPlugin';
import {
  checkGroupUsernameAvailability as checkGroupUsernameAvailabilityRpc,
  createGroupRide as createGroupRideRpc,
  endGroupRide as endGroupRideRpc,
  getGroupRideDetails as getGroupRideDetailsRpc,
  inviteFriendsToGroupRide as inviteFriendsToGroupRideRpc,
  leaveGroupRide as leaveGroupRideRpc,
  listGroupRideFriendInvitations as listGroupRideFriendInvitationsRpc,
  listGroupRideJoinRequests as listGroupRideJoinRequestsRpc,
  listMyGroupRideInvitations as listMyGroupRideInvitationsRpc,
  listMyGroupRideRequests as listMyGroupRideRequestsRpc,
  listMyGroupRides as listMyGroupRidesRpc,
  previewGroupRideByCredentials as previewGroupRideByCredentialsRpc,
  publishGroupRideLocation as publishGroupRideLocationRpc,
  removeGroupRideParticipant as removeGroupRideParticipantRpc,
  requestJoinGroupRide as requestJoinGroupRideRpc,
  respondGroupRideFriendInvitation as respondGroupRideFriendInvitationRpc,
  respondGroupRideJoinRequest as respondGroupRideJoinRequestRpc,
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
  type GroupRideNativeAuthCredentials,
} from '../services/groupRide/groupRideLocalHistoryStore';

async function readNativeAuthCredentials(): Promise<GroupRideNativeAuthCredentials | null> {
  if (!supabaseClient || !supabaseConfiguration) return null;
  try {
    const { data } = await supabaseClient.auth.getSession();
    const session = data.session;
    if (!session?.access_token || !session?.refresh_token) return null;
    return {
      supabaseUrl: supabaseConfiguration.url,
      publishableKey: supabaseConfiguration.publishableKey,
      accessToken: session.access_token,
      refreshToken: session.refresh_token,
    };
  } catch {
    return null;
  }
}

export interface GroupRideController {
  activeRides: GroupRideSession[];
  selectedRideId: string | null;
  selectedRide: GroupRideSession | null;
  joinRequests: GroupRideJoinRequestItem[];
  rideInvitations: GroupRideFriendInvitationItem[];
  myJoinRequests: MyGroupRideRequestItem[];
  myInvitations: MyGroupRideInvitationItem[];
  localRideRecords: GroupRideLocalRecord[];
  isLoadingLocalHistory: boolean;
  localHistoryError: string | null;
  localRecordingRideId: string | null;
  recordingError: string | null;
  trackingStatus: GroupRideTrackingStatus;
  isLoadingRides: boolean;
  isLoadingLobbyDetails: boolean;
  isSubmitting: boolean;
  busyActionKey: string | null;
  error: string | null;
  selectRide: (rideId: string | null) => void;
  enterTrackingExperience: (rideId: string | null) => void;
  requestLocationPermissionAndRetry: () => Promise<void>;
  reconcile: () => void;
  refreshLocalHistory: () => Promise<void>;
  retryLocalRecording: () => Promise<void>;
  clearRecordingError: () => void;
  finalizeInterruptedLocalRide: (rideId: string) => Promise<void>;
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
  updateJoiningSettings: (params: {
    rideId: string;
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

export interface GroupRideLocalFixPayload {
  rideId: string;
  userId: string;
  latitude: number;
  longitude: number;
  accuracyMeters: number | null;
  headingDegrees: number | null;
  speedMps: number | null;
  timestampMs: number;
}

export interface UseGroupRideOptions {
  onLocalFix?: (fix: GroupRideLocalFixPayload) => void;
}

export function useGroupRide(
  auth: AuthState,
  options?: UseGroupRideOptions
): GroupRideController {
  const userId = auth.phase === 'authenticated' ? auth.userId : null;
  const isAuthenticated = Boolean(userId && supabaseClient);

  const [activeRides, setActiveRides] = useState<GroupRideSession[]>([]);
  const [selectedRideId, setSelectedRideId] = useState<string | null>(null);
  const [joinRequests, setJoinRequests] = useState<GroupRideJoinRequestItem[]>([]);
  const [rideInvitations, setRideInvitations] = useState<GroupRideFriendInvitationItem[]>([]);
  const [myJoinRequests, setMyJoinRequests] = useState<MyGroupRideRequestItem[]>([]);
  const [myInvitations, setMyInvitations] = useState<MyGroupRideInvitationItem[]>([]);
  const [localRideRecords, setLocalRideRecords] = useState<GroupRideLocalRecord[]>([]);
  const [localHistoryLoaded, setLocalHistoryLoaded] = useState(false);
  const [isLoadingLocalHistory, setIsLoadingLocalHistory] = useState(false);
  const [localHistoryError, setLocalHistoryError] = useState<string | null>(null);
  const [localRecordingRideId, setLocalRecordingRideId] = useState<string | null>(null);
  const [recordingError, setRecordingError] = useState<string | null>(null);
  const [trackingExperienceRideId, setTrackingExperienceRideId] = useState<string | null>(null);
  const [trackingStatus, setTrackingStatus] = useState<GroupRideTrackingStatus>(
    INITIAL_GROUP_RIDE_TRACKING_STATUS
  );
  const [geoRetryNonce, setGeoRetryNonce] = useState(0);

  const [isLoadingRides, setIsLoadingRides] = useState(false);
  const [isLoadingLobbyDetails, setIsLoadingLobbyDetails] = useState(false);
  const [busyActionKey, setBusyActionKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const activeUserIdRef = useRef<string | null>(userId);
  activeUserIdRef.current = userId;
  const selectedRideIdRef = useRef<string | null>(selectedRideId);
  selectedRideIdRef.current = selectedRideId;
  const recordingSyncRef = useRef(
    createGroupRideRecordingSyncController(groupRideLocalHistoryStore)
  );
  const onLocalFixRef = useRef(options?.onLocalFix);
  onLocalFixRef.current = options?.onLocalFix;
  const livePublishStateByRideRef = useRef<Record<string, GroupRidePublishState>>({});
  const publishInFlightByRideRef = useRef<Set<string>>(new Set());
  const completionInFlightByRideRef = useRef<Set<string>>(new Set());

  const refreshLocalHistory = useCallback(async () => {
    const uid = activeUserIdRef.current;
    if (!uid) {
      setLocalRideRecords([]);
      setLocalHistoryError(null);
      setIsLoadingLocalHistory(false);
      setLocalHistoryLoaded(true);
      return;
    }
    setIsLoadingLocalHistory(true);
    try {
      const records = await groupRideLocalHistoryStore.listRecords(uid);
      if (activeUserIdRef.current === uid) {
        setLocalRideRecords(records);
        setLocalHistoryError(null);
      }
    } catch (err) {
      console.warn('[group-ride] Failed to load local ride history.', err);
      if (activeUserIdRef.current === uid) {
        setLocalHistoryError(
          err instanceof Error && err.message.trim().length > 0
            ? err.message.trim()
            : 'Could not load saved Group Ride history from this device.'
        );
      }
    } finally {
      if (activeUserIdRef.current === uid) {
        setIsLoadingLocalHistory(false);
        setLocalHistoryLoaded(true);
      }
    }
  }, []);

  useEffect(() => {
    setLocalRideRecords([]);
    setLocalHistoryError(null);
    setLocalHistoryLoaded(false);
    void refreshLocalHistory();
  }, [userId, refreshLocalHistory]);

  const finalizeInterruptedLocalRide = useCallback(
    async (rideId: string) => {
      const uid = activeUserIdRef.current;
      if (!uid) return;
      setBusyActionKey(`finalize-local:${rideId}`);
      try {
        const activeId = recordingSyncRef.current.getState().activeRecordingId;
        await groupRideLocalHistoryStore.finalizeInterruptedRecord(rideId, uid, activeId);
        await refreshLocalHistory();
      } catch (err) {
        const msg =
          err instanceof Error && err.message.trim().length > 0
            ? err.message.trim()
            : 'Could not finalize this interrupted local recording.';
        setLocalHistoryError(msg);
        throw new Error(msg);
      } finally {
        setBusyActionKey(null);
      }
    },
    [refreshLocalHistory]
  );

  const deleteLocalRideHistory = useCallback(
    async (rideId: string) => {
      const uid = activeUserIdRef.current;
      if (!uid) return;
      setBusyActionKey(`delete-local:${rideId}`);
      try {
        await groupRideLocalHistoryStore.deleteRecord(rideId, uid);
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
        setIsLoadingLobbyDetails(false);
        return;
      }

      setIsLoadingLobbyDetails(true);
      try {
        const [requestsList, invitationsList] = await Promise.all([
          listGroupRideJoinRequestsRpc(client, ride.id).catch(() => []),
          listGroupRideFriendInvitationsRpc(client, ride.id).catch(() => []),
        ]);
        if (activeUserIdRef.current !== uid || selectedRideIdRef.current !== ride.id) {
          return;
        }
        setJoinRequests(requestsList);
        setRideInvitations(invitationsList);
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
      setMyJoinRequests([]);
      setMyInvitations([]);
      setError(null);
      setRecordingError(null);
      setTrackingExperienceRideId(null);
      setTrackingStatus(INITIAL_GROUP_RIDE_TRACKING_STATUS);
      setLocalRideRecords([]);
      setLocalRecordingRideId(null);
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
      return;
    }
    void refreshLeaderArtifacts(selectedRide);
  }, [
    isAuthenticated,
    selectedRide?.id,
    selectedRide?.leaderUserId,
    selectedRide?.pendingJoinRequestCount,
    selectedRide?.pendingFriendInviteCount,
    refreshLeaderArtifacts,
  ]);

  // Isolated Local Group Ride Recording Lifecycle (separate from solo TrackingEngine/Journey)
  const liveActiveRide = useMemo(
    () => activeRides.find((r) => r.status === 'active') ?? null,
    [activeRides]
  );

  const existingLocalRecordingForLiveRide = useMemo(() => {
    if (!liveActiveRide || !userId) return null;
    return (
      localRideRecords.find(
        (r) =>
          r.rideId === liveActiveRide.id &&
          r.participantUserId === userId &&
          r.status === 'recording'
      ) ?? null
    );
  }, [localRideRecords, liveActiveRide?.id, userId]);

  const hasExistingLocalRecordingForLiveRide = Boolean(existingLocalRecordingForLiveRide);

  const enterTrackingExperience = useCallback((rideId: string | null) => {
    setTrackingExperienceRideId(rideId);
  }, []);

  const runRecordingSync = useCallback(
    async (
      ride: GroupRideSession | null,
      forceRetry = false,
      shouldStartNew = false,
      hasExistingLocalRecording = false
    ) => {
      const nativeAuth = ride && userId ? await readNativeAuthCredentials() : null;
      const outcome = await recordingSyncRef.current.sync({
        liveActiveRide: ride,
        userId,
        auth: nativeAuth,
        forceRetry,
        shouldStartNew,
        hasExistingLocalRecording,
        existingLocalRecordId: existingLocalRecordingForLiveRide?.localRecordId ?? null,
        existingTrackingSessionId: existingLocalRecordingForLiveRide?.trackingSessionId ?? null,
      });
      setLocalRecordingRideId(outcome.activeRecordingId);
      setRecordingError(outcome.recordingError);
      if (outcome.recordingError && !outcome.isRecordingActive) {
        const lower = outcome.recordingError.toLowerCase();
        const errorPhase = lower.includes('permission')
          ? 'permission_missing'
          : lower.includes('location service') || lower.includes('turn on device location')
            ? 'location_disabled'
            : 'error';
        setTrackingStatus((prev) => ({
          ...prev,
          phase: errorPhase,
          isLocationAvailable: errorPhase !== 'permission_missing' && errorPhase !== 'location_disabled',
          locationServicesEnabled: errorPhase !== 'location_disabled',
          lastError: outcome.recordingError,
        }));
      } else if (outcome.startedNow) {
        setTrackingStatus((prev) => ({
          ...prev,
          phase: prev.sampleCount > 0 ? 'active' : 'acquiring',
          lastError: null,
        }));
      } else if (!ride) {
        setTrackingStatus(INITIAL_GROUP_RIDE_TRACKING_STATUS);
      }
      return outcome;
    },
    [
      userId,
      existingLocalRecordingForLiveRide?.localRecordId,
      existingLocalRecordingForLiveRide?.trackingSessionId,
    ]
  );

  useEffect(() => {
    if (!localHistoryLoaded) return;
    let cancelled = false;
    let watchId: number | null = null;

    const shouldStartNew =
      Boolean(liveActiveRide && trackingExperienceRideId === liveActiveRide.id);

    const syncLocalRecording = async () => {
      const outcome = await runRecordingSync(
        liveActiveRide,
        false,
        shouldStartNew,
        hasExistingLocalRecordingForLiveRide
      );
      if (cancelled) return;

      if (outcome.startedNow || !liveActiveRide) {
        await refreshLocalHistory();
      }

      // On Web, mirror browser geolocation fixes directly into isolated wayline-group-ride-db.
      // On Android native, FusedLocationEngine persists via GROUP_RIDE_RECORDING consumer directly into Room v2.
      if (
        !cancelled &&
        liveActiveRide &&
        outcome.isRecordingActive &&
        !Capacitor.isNativePlatform()
      ) {
        if (typeof navigator === 'undefined' || !navigator.geolocation) {
          setTrackingStatus((prev) => ({
            ...prev,
            phase: 'location_disabled',
            isLocationAvailable: false,
            locationServicesEnabled: false,
            lastError: 'Location services are unavailable in this browser.',
          }));
          return;
        }
        setTrackingStatus((prev) =>
          prev.phase === 'active'
            ? prev
            : {
                ...prev,
                phase: 'acquiring',
                locationServicesEnabled: true,
                lastError: null,
              }
        );
        watchId = navigator.geolocation.watchPosition(
          (pos) => {
            if (
              cancelled ||
              recordingSyncRef.current.getState().activeRecordingId !== liveActiveRide.id
            ) {
              return;
            }
            const fixTs = pos.timestamp || Date.now();
            const accuracyMeters = Number.isFinite(pos.coords.accuracy)
              ? pos.coords.accuracy
              : null;
            const speedMps =
              pos.coords.speed !== null && Number.isFinite(pos.coords.speed)
                ? pos.coords.speed
                : null;
            const headingDegrees =
              pos.coords.heading !== null && Number.isFinite(pos.coords.heading)
                ? pos.coords.heading
                : null;
            const activeLocalId = recordingSyncRef.current.getState().activeLocalRecordId;

            // Update local map marker immediately (decoupled from remote publish outcome).
            const fixUserId = activeUserIdRef.current;
            if (fixUserId && accuracyMeters !== null && accuracyMeters >= 0 && accuracyMeters <= 5_000) {
              onLocalFixRef.current?.({
                rideId: liveActiveRide.id,
                userId: fixUserId,
                latitude: pos.coords.latitude,
                longitude: pos.coords.longitude,
                accuracyMeters,
                headingDegrees:
                  headingDegrees !== null && headingDegrees >= 0 && headingDegrees <= 360
                    ? headingDegrees
                    : null,
                speedMps: speedMps !== null && speedMps >= 0 ? speedMps : null,
                timestampMs: fixTs,
              });
            }

            // Decoupled remote publish for active server-backed Group Rides (failures never stop local recording).
            if (
              liveActiveRide.isServerBacked &&
              supabaseClient &&
              !publishInFlightByRideRef.current.has(liveActiveRide.id) &&
              (typeof navigator === 'undefined' || navigator.onLine !== false)
            ) {
              const nowMs = Date.now();
              const prevPublishState = livePublishStateByRideRef.current[liveActiveRide.id] ?? null;
              const decision = evaluateGroupRidePublishSample(
                {
                  latitude: pos.coords.latitude,
                  longitude: pos.coords.longitude,
                  timestamp: fixTs,
                  accuracy: accuracyMeters ?? -1,
                  altitude: null,
                  speed: speedMps,
                  heading: headingDegrees,
                },
                prevPublishState,
                nowMs
              );
              if (decision.shouldPublish) {
                const targetRideId = liveActiveRide.id;
                publishInFlightByRideRef.current.add(targetRideId);
                void publishGroupRideLocationRpc(supabaseClient, {
                  rideId: targetRideId,
                  latitude: decision.clampedSample.latitude,
                  longitude: decision.clampedSample.longitude,
                  accuracyMeters: decision.clampedSample.accuracy,
                  headingDegrees: decision.clampedSample.heading,
                  speedMps: decision.clampedSample.speed,
                  capturedAtIso: new Date(decision.clampedSample.timestamp).toISOString(),
                })
                  .then(() => {
                    livePublishStateByRideRef.current[targetRideId] = {
                      lastPublishedAtMs: nowMs,
                      lastPublishedCapturedMs: decision.clampedSample.timestamp,
                      lastLatitude: decision.clampedSample.latitude,
                      lastLongitude: decision.clampedSample.longitude,
                    };
                  })
                  .catch((publishErr) => {
                    console.warn('[group-ride] Remote live location publish failed.', publishErr);
                  })
                  .finally(() => {
                    publishInFlightByRideRef.current.delete(targetRideId);
                  });
              }
            }

            void groupRideLocalHistoryStore
              .appendTrackPoint(
                liveActiveRide.id,
                {
                  latitude: pos.coords.latitude,
                  longitude: pos.coords.longitude,
                  timestampMs: fixTs,
                  accuracyMeters,
                  speedMps,
                  headingDegrees,
                },
                userId,
                activeLocalId
              )
              .then(async () => {
                if (cancelled) return;
                const updated = await groupRideLocalHistoryStore.getRecord(
                  liveActiveRide.id,
                  userId
                );
                if (!cancelled) {
                  setTrackingStatus({
                    phase: 'active',
                    sampleCount: updated?.sampleCount ?? 0,
                    lastSampleTimestampMs: fixTs,
                    isLocationAvailable: true,
                    locationServicesEnabled: true,
                    lastError: null,
                  });
                  void refreshLocalHistory();
                }
              })
              .catch(() => {
                if (!cancelled) {
                  setTrackingStatus((prev) => ({
                    ...prev,
                    lastError: 'Could not save the latest GPS point locally.',
                  }));
                }
              });
          },
          (geoErr) => {
            if (cancelled) return;
            const classified = classifyGeolocationError(geoErr);
            setTrackingStatus((prev) => ({
              ...prev,
              phase: classified.phase,
              isLocationAvailable: classified.isLocationAvailable,
              lastError: classified.message,
            }));
          },
          { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 }
        );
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
    localHistoryLoaded,
    liveActiveRide?.id,
    liveActiveRide?.name,
    liveActiveRide?.groupUsername,
    liveActiveRide?.destination,
    liveActiveRide?.transportCategory,
    liveActiveRide?.leaderUserId,
    liveActiveRide?.sweepUserId,
    liveActiveRide?.participants.length,
    trackingExperienceRideId,
    hasExistingLocalRecordingForLiveRide,
    geoRetryNonce,
    userId,
    runRecordingSync,
    refreshLocalHistory,
  ]);

  // On Android native, poll lightweight recording status for honest UI display only.
  // Background GPS recording itself runs exclusively in Kotlin WaylineLocationForegroundService.
  useEffect(() => {
    if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') return;
    if (!trackingExperienceRideId && !localRecordingRideId) return;

    let cancelled = false;
    const poll = async () => {
      const uid = activeUserIdRef.current;
      if (!uid) return;
      const snapshot = await groupRideLocalHistoryStore.getRecordingStatus(uid);
      if (cancelled || !snapshot) return;
      const matchingRideId = trackingExperienceRideId ?? localRecordingRideId;
      if (snapshot.activeRideId && matchingRideId && snapshot.activeRideId !== matchingRideId) {
        return;
      }
      if (snapshot.activeParticipantUserId && snapshot.activeParticipantUserId !== uid) {
        return;
      }
      setTrackingStatus({
        phase: snapshot.phase,
        sampleCount: snapshot.sampleCount,
        lastSampleTimestampMs: snapshot.lastSampleTimestampMs,
        isLocationAvailable: snapshot.isLocationAvailable,
        locationServicesEnabled: snapshot.locationServicesEnabled,
        lastError: snapshot.lastError,
      });
      if (snapshot.lastError && snapshot.phase !== 'active' && snapshot.phase !== 'acquiring') {
        setRecordingError(snapshot.lastError);
      } else if (snapshot.phase === 'active' || snapshot.phase === 'acquiring') {
        setRecordingError(null);
      }
    };

    void poll();
    const timer = window.setInterval(() => void poll(), 3000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [trackingExperienceRideId, localRecordingRideId, userId]);

  const retryLocalRecording = useCallback(async () => {
    setBusyActionKey('retry-recording');
    try {
      const outcome = await runRecordingSync(
        liveActiveRide,
        true,
        true,
        hasExistingLocalRecordingForLiveRide
      );
      if (outcome.isRecordingActive) {
        setGeoRetryNonce((n) => n + 1);
        await refreshLocalHistory();
      }
    } finally {
      setBusyActionKey(null);
    }
  }, [liveActiveRide, hasExistingLocalRecordingForLiveRide, runRecordingSync, refreshLocalHistory]);

  const requestLocationPermissionAndRetry = useCallback(async () => {
    setBusyActionKey('request-location-permission');
    try {
      if (Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android') {
        const permStatus = await WaylineTracking.requestPermissions({
          permissions: ['location', 'notifications'],
        });
        const granted =
          permStatus.fineLocation === 'granted' || permStatus.coarseLocation === 'granted';
        if (!granted) {
          const msg = 'Location permission was denied. Enable Location for ChaTrack in Android Settings to record this ride.';
          setRecordingError(msg);
          setTrackingStatus((prev) => ({
            ...prev,
            phase: 'permission_missing',
            isLocationAvailable: false,
            lastError: msg,
          }));
          return;
        }
      }
      const outcome = await runRecordingSync(
        liveActiveRide,
        true,
        true,
        hasExistingLocalRecordingForLiveRide
      );
      if (outcome.isRecordingActive) {
        setGeoRetryNonce((n) => n + 1);
        await refreshLocalHistory();
      }
    } catch (err) {
      const msg =
        err instanceof Error && err.message.trim().length > 0
          ? err.message.trim()
          : 'Could not request location permission right now.';
      setRecordingError(msg);
    } finally {
      setBusyActionKey(null);
    }
  }, [liveActiveRide, hasExistingLocalRecordingForLiveRide, runRecordingSync, refreshLocalHistory]);

  const clearRecordingError = useCallback(() => {
    recordingSyncRef.current.clearError();
    setRecordingError(null);
  }, []);

  const selectRide = useCallback((rideId: string | null) => {
    setSelectedRideId(rideId);
  }, []);

  const reconcile = useCallback(() => {
    void refreshAll();
    const uid = activeUserIdRef.current;
    if (!uid) return;
    void readNativeAuthCredentials()
      .then((creds) => groupRideLocalHistoryStore.reconcileRemoteRecording(creds, uid))
      .then(() => refreshLocalHistory())
      .catch(() => undefined);
  }, [refreshAll, refreshLocalHistory]);

  useEffect(() => {
    if (!isAuthenticated) return;
    const handleOnlineOrResume = () => {
      reconcile();
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        reconcile();
      }
    };
    window.addEventListener('online', handleOnlineOrResume);
    document.addEventListener('visibilitychange', handleVisibility);
    let appStateHandle: { remove: () => Promise<void> } | null = null;
    if (Capacitor.isNativePlatform()) {
      void CapacitorApp.addListener('appStateChange', (state) => {
        if (state.isActive) {
          reconcile();
        }
      })
        .then((handle) => {
          appStateHandle = handle;
        })
        .catch(() => undefined);
    }
    return () => {
      window.removeEventListener('online', handleOnlineOrResume);
      document.removeEventListener('visibilitychange', handleVisibility);
      if (appStateHandle) {
        void appStateHandle.remove().catch(() => undefined);
      }
    };
  }, [isAuthenticated, reconcile]);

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

  const finalizeLocalRideClosure = useCallback(
    async (rideId: string, uid: string, endedAtIso?: string) => {
      delete livePublishStateByRideRef.current[rideId];
      publishInFlightByRideRef.current.delete(rideId);
      setTrackingExperienceRideId((prev) => (prev === rideId ? null : prev));
      const outcome = await recordingSyncRef.current.finalizeExplicitly(
        rideId,
        endedAtIso,
        uid
      );
      setLocalRecordingRideId(recordingSyncRef.current.getState().activeRecordingId);
      setRecordingError(outcome.error);
      await refreshLocalHistory();
      setActiveRides((prev) => prev.filter((r) => r.id !== rideId));
      setSelectedRideId((prev) => (prev === rideId ? null : prev));
    },
    [refreshLocalHistory]
  );

  const endRide = useCallback(
    async (rideId: string): Promise<void> => {
      const client = supabaseClient;
      const uid = activeUserIdRef.current;
      if (!client || !uid) return;
      if (completionInFlightByRideRef.current.has(rideId)) return;

      completionInFlightByRideRef.current.add(rideId);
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
        await finalizeLocalRideClosure(rideId, uid, result.endedAtIso);
        void getSharedGroupRideVoiceCoordinator().markRideEnded(rideId);
      } catch (err) {
        if (isTerminalRideError(err)) {
          await finalizeLocalRideClosure(rideId, uid);
          void getSharedGroupRideVoiceCoordinator().markRideEnded(rideId);
          return;
        }
        const msg = toUserFacingGroupRideError(err);
        setError(msg);
        throw new Error(msg);
      } finally {
        completionInFlightByRideRef.current.delete(rideId);
        setBusyActionKey(null);
      }
    },
    [finalizeLocalRideClosure]
  );

  const leaveRide = useCallback(
    async (rideId: string): Promise<void> => {
      const client = supabaseClient;
      const uid = activeUserIdRef.current;
      if (!client || !uid) return;
      if (completionInFlightByRideRef.current.has(rideId)) return;

      completionInFlightByRideRef.current.add(rideId);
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
        await finalizeLocalRideClosure(rideId, uid, result.leftAtIso);
        void getSharedGroupRideVoiceCoordinator().markRideEnded(rideId);
      } catch (err) {
        if (isTerminalRideError(err)) {
          await finalizeLocalRideClosure(rideId, uid);
          void getSharedGroupRideVoiceCoordinator().markRideEnded(rideId);
          return;
        }
        const msg = toUserFacingGroupRideError(err);
        setError(msg);
        throw new Error(msg);
      } finally {
        completionInFlightByRideRef.current.delete(rideId);
        setBusyActionKey(null);
      }
    },
    [finalizeLocalRideClosure]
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
        if (decision === 'accept' && res.eventId) {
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

  const updateJoiningSettings = useCallback(
    async (params: {
      rideId: string;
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
    myJoinRequests,
    myInvitations,
    localRideRecords,
    isLoadingLocalHistory,
    localHistoryError,
    localRecordingRideId,
    recordingError,
    trackingStatus,
    isLoadingRides,
    isLoadingLobbyDetails,
    isSubmitting: busyActionKey !== null,
    busyActionKey,
    error,
    selectRide,
    enterTrackingExperience,
    requestLocationPermissionAndRetry,
    reconcile,
    refreshLocalHistory,
    retryLocalRecording,
    clearRecordingError,
    finalizeInterruptedLocalRide,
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
    previewByCredentials,
    requestJoin,
    cancelMyJoinRequest,
    respondToJoinRequest,
    inviteFriends,
    cancelRideFriendInvitation,
    respondToFriendInvitation,
    updateJoiningSettings,
    updateCredentials,
    clearError,
  };
}
