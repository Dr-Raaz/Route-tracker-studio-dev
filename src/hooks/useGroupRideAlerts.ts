import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { App as CapacitorApp } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import {
  createAlertClientRequestId,
  GROUP_RIDE_ALERT_META,
  mergeGroupRideAlerts,
  selectFreshAlertLocation,
} from '../features/groupRide/groupRideAlertLogic';
import type { GroupRideParticipantLocation } from '../features/groupRide/groupRideLiveLocationLogic';
import type {
  GroupRideAlertItem,
  GroupRideAlertKind,
  GroupRideSession,
} from '../features/groupRide/groupRideTypes';
import {
  acknowledgeGroupRideAlert,
  listGroupRideAlerts,
  resolveGroupRideSos,
  sendGroupRideAlert,
  toUserFacingGroupRideError,
} from '../services/groupRide/groupRideService';
import {
  buildGroupRideAlertVoiceEventId,
  buildRideStartedVoiceEventId,
} from '../features/groupRide/groupRideVoiceLogic';
import { getSharedGroupRideVoiceCoordinator } from '../services/groupRide/groupRideVoiceService';
import { requestPushNotification } from '../services/notifications/pushNotificationService';
import { playNotificationSound } from '../services/notifications/notificationSoundService';
import type { GroupRideAlertUpdatedEvent } from '../services/realtime/userRealtimeChannel';
import { supabaseClient } from '../services/supabase/client';

export interface UseGroupRideAlertsParams {
  ride: GroupRideSession | null;
  currentUserId: string | null;
  isAuthenticated: boolean;
  realtimeReconnectVersion: number;
  muteNotificationSounds: boolean;
  /** Latest known live locations keyed by userId; only fresh valid fixes are attached. */
  participantLocations: Readonly<Record<string, GroupRideParticipantLocation>>;
}

export interface GroupRideAlertSendResult {
  ok: boolean;
  alert?: GroupRideAlertItem;
  error?: string;
}

export interface GroupRideAlertActionState {
  sendingKind: GroupRideAlertKind | null;
  acknowledgingIds: ReadonlySet<string>;
  resolvingIds: ReadonlySet<string>;
  lastError: string | null;
  lastErrorKind: GroupRideAlertKind | null;
  lastFeedback: string | null;
  isLoadingAlerts: boolean;
  syncError: string | null;
}

export interface UseGroupRideAlertsReturn extends GroupRideAlertActionState {
  alerts: GroupRideAlertItem[];
  dismissedAlertIds: ReadonlySet<string>;
  focusedAlertId: string | null;
  nowMs: number;
  refreshNow: () => Promise<void>;
  handleAlertBroadcast: (event: GroupRideAlertUpdatedEvent) => void;
  sendAlert: (kind: GroupRideAlertKind) => Promise<GroupRideAlertSendResult>;
  retryLastFailedSend: () => Promise<GroupRideAlertSendResult | null>;
  acknowledgeAlert: (alertId: string) => Promise<{ ok: boolean; error?: string }>;
  resolveSos: (alertId: string) => Promise<{ ok: boolean; error?: string }>;
  /** Hides an incoming alert banner locally ONLY. Never marks acknowledged or resolved. */
  dismissAlertBanner: (alertId: string) => void;
  focusAlert: (alertId: string | null) => void;
  clearFeedback: () => void;
  clearError: () => void;
}

const EMPTY_SET: ReadonlySet<string> = new Set();

export function useGroupRideAlerts({
  ride,
  currentUserId,
  isAuthenticated,
  realtimeReconnectVersion,
  muteNotificationSounds,
  participantLocations,
}: UseGroupRideAlertsParams): UseGroupRideAlertsReturn {
  const activeRideId =
    isAuthenticated && ride?.isServerBacked && ride.status === 'active' ? ride.id : null;

  const [alerts, setAlerts] = useState<GroupRideAlertItem[]>([]);
  const [isLoadingAlerts, setIsLoadingAlerts] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [sendingKind, setSendingKind] = useState<GroupRideAlertKind | null>(null);
  const [acknowledgingIds, setAcknowledgingIds] = useState<Set<string>>(() => new Set());
  const [resolvingIds, setResolvingIds] = useState<Set<string>>(() => new Set());
  const [lastError, setLastError] = useState<string | null>(null);
  const [lastErrorKind, setLastErrorKind] = useState<GroupRideAlertKind | null>(null);
  const [lastFeedback, setLastFeedback] = useState<string | null>(null);
  const [dismissedAlertIds, setDismissedAlertIds] = useState<Set<string>>(() => new Set());
  const [focusedAlertId, setFocusedAlertId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const activeRideIdRef = useRef<string | null>(activeRideId);
  activeRideIdRef.current = activeRideId;

  const mutedRef = useRef(muteNotificationSounds);
  mutedRef.current = muteNotificationSounds;

  const locationsRef = useRef(participantLocations);
  locationsRef.current = participantLocations;

  const currentUserIdRef = useRef(currentUserId);
  currentUserIdRef.current = currentUserId;

  const fetchInFlightRef = useRef(false);
  const fetchQueuedRef = useRef(false);
  const sendingKindRef = useRef<GroupRideAlertKind | null>(null);
  const pendingRetryRef = useRef<{ rideId: string; kind: GroupRideAlertKind; clientRequestId: string } | null>(null);
  const seenAlertIdsRef = useRef<Set<string>>(new Set());
  const hasHydratedRideRef = useRef<string | null>(null);
  const previousRideStateRef = useRef<{ id: string; status: GroupRideSession['status'] } | null>(null);

  const activeParticipantIds = useMemo(
    () => new Set((ride?.participants ?? []).map((participant) => participant.userId)),
    [ride?.participants]
  );

  // Keep centralized voice announcement context synchronized with ride lifecycle and membership.
  useEffect(() => {
    const coordinator = getSharedGroupRideVoiceCoordinator();
    const mappedStatus =
      ride?.status === 'completed'
        ? 'ended'
        : ride?.status === 'cancelled'
          ? 'cancelled'
          : ride?.status === 'active'
            ? 'active'
            : ride?.status === 'lobby'
              ? 'lobby'
              : null;

    coordinator.setActiveRideContext({
      rideId: isAuthenticated && ride?.isServerBacked ? ride.id : null,
      status: isAuthenticated && ride?.isServerBacked ? mappedStatus : null,
      currentUserId,
      activeParticipantIds,
    });

    const prev = previousRideStateRef.current;
    if (
      isAuthenticated &&
      ride?.isServerBacked &&
      prev &&
      prev.id === ride.id &&
      prev.status === 'lobby' &&
      ride.status === 'active' &&
      ride.participants.length >= 1
    ) {
      void coordinator.announce({
        eventId: buildRideStartedVoiceEventId(ride.id),
        rideId: ride.id,
        kind: 'ride_started',
        riderCount: ride.participants.length,
        createdAtMs: Date.now(),
        allowSelf: true,
      });
    }

    previousRideStateRef.current =
      isAuthenticated && ride?.isServerBacked ? { id: ride.id, status: ride.status } : null;
  }, [activeParticipantIds, currentUserId, isAuthenticated, ride]);

  // Reset ride-scoped alert state strictly when switching rides or signing out.
  useEffect(() => {
    setAlerts([]);
    setSyncError(null);
    setLastError(null);
    setLastErrorKind(null);
    setLastFeedback(null);
    setSendingKind(null);
    setAcknowledgingIds(new Set());
    setResolvingIds(new Set());
    setDismissedAlertIds(new Set());
    setFocusedAlertId(null);
    sendingKindRef.current = null;
    pendingRetryRef.current = null;
    fetchInFlightRef.current = false;
    fetchQueuedRef.current = false;
    seenAlertIdsRef.current = new Set();
    hasHydratedRideRef.current = null;
  }, [activeRideId, currentUserId]);

  // Periodically tick relative timestamp display for incoming alert banners/history.
  useEffect(() => {
    if (!activeRideId) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 10_000);
    return () => window.clearInterval(timer);
  }, [activeRideId]);

  const fetchAlerts = useCallback(
    async (options?: { playSoundForNew?: boolean }) => {
      const targetRideId = activeRideIdRef.current;
      const client = supabaseClient;
      if (!targetRideId || !client) return;

      if (fetchInFlightRef.current) {
        fetchQueuedRef.current = true;
        return;
      }

      fetchInFlightRef.current = true;
      setIsLoadingAlerts(hasHydratedRideRef.current !== targetRideId);

      try {
        const fetched = await listGroupRideAlerts(client, targetRideId);
        if (activeRideIdRef.current !== targetRideId) return;

        const isFirstHydration = hasHydratedRideRef.current !== targetRideId;
        hasHydratedRideRef.current = targetRideId;

        const voiceCoordinator = getSharedGroupRideVoiceCoordinator();
        let highestNewPriorityKind: GroupRideAlertKind | null = null;
        for (const alert of fetched) {
          const wasSeen = seenAlertIdsRef.current.has(alert.id);
          seenAlertIdsRef.current.add(alert.id);
          const voiceEventId = buildGroupRideAlertVoiceEventId(targetRideId, alert.id);
          // Adjust server timestamp into the local clock and round to exact integer ms.
          const localCreatedAtMs = Math.round(alert.createdAtMs - (alert.serverClockOffsetMs || 0));

          if (alert.status !== 'active') {
            // Remove resolved/cancelled alerts from pending/active speech without touching others.
            void voiceCoordinator.cancelEvent(voiceEventId);
            continue;
          }

          if (isFirstHydration) {
            // Seed dedup cache during initial hydration so reconnects never replay old alerts.
            voiceCoordinator.markEventAnnounced(voiceEventId, targetRideId, localCreatedAtMs);
            continue;
          }

          if (
            !wasSeen &&
            options?.playSoundForNew !== false &&
            alert.status === 'active' &&
            alert.senderUserId !== currentUserIdRef.current
          ) {
            if (
              !highestNewPriorityKind ||
              GROUP_RIDE_ALERT_META[alert.kind].priority >
                GROUP_RIDE_ALERT_META[highestNewPriorityKind].priority
            ) {
              highestNewPriorityKind = alert.kind;
            }

            void voiceCoordinator.announce({
              eventId: voiceEventId,
              rideId: targetRideId,
              kind: alert.kind,
              subjectUserId: alert.senderUserId,
              riderName: alert.senderDisplayName,
              status: alert.status,
              createdAtMs: localCreatedAtMs,
            });
          }
        }

        if (highestNewPriorityKind) {
          playNotificationSound(
            highestNewPriorityKind === 'sos'
              ? 'group_ride_sos'
              : highestNewPriorityKind === 'help'
                ? 'group_ride_help'
                : 'group_ride_alert',
            { muted: mutedRef.current }
          );
        }

        setAlerts((prev) => mergeGroupRideAlerts(prev, fetched, targetRideId));
        setSyncError(null);
      } catch (err) {
        if (activeRideIdRef.current !== targetRideId) return;
        setSyncError(toUserFacingGroupRideError(err));
      } finally {
        fetchInFlightRef.current = false;
        setIsLoadingAlerts(false);
        if (fetchQueuedRef.current && activeRideIdRef.current === targetRideId) {
          fetchQueuedRef.current = false;
          void fetchAlerts({ playSoundForNew: true });
        }
      }
    },
    []
  );

  // Initial authoritative hydration when entering an active ride.
  useEffect(() => {
    if (!activeRideId) return;
    void fetchAlerts({ playSoundForNew: false });
  }, [activeRideId, fetchAlerts]);

  // Re-sync after Realtime reconnects, returning online, foregrounding, or native resume.
  useEffect(() => {
    if (!activeRideId || realtimeReconnectVersion === 0) return;
    void fetchAlerts({ playSoundForNew: true });
  }, [activeRideId, realtimeReconnectVersion, fetchAlerts]);

  useEffect(() => {
    if (!activeRideId) return;

    const handleOnline = () => {
      void fetchAlerts({ playSoundForNew: true });
    };
    const handleVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        void fetchAlerts({ playSoundForNew: true });
      }
    };

    window.addEventListener('online', handleOnline);
    document.addEventListener('visibilitychange', handleVisibility);

    let appStateHandle: { remove: () => Promise<void> } | null = null;
    let disposed = false;
    if (Capacitor.isNativePlatform()) {
      void CapacitorApp.addListener('appStateChange', ({ isActive }) => {
        if (isActive) void fetchAlerts({ playSoundForNew: true });
      })
        .then((handle) => {
          if (disposed) void handle.remove();
          else appStateHandle = handle;
        })
        .catch(() => {
          // Ignore optional native listener registration failures.
        });
    }

    return () => {
      disposed = true;
      window.removeEventListener('online', handleOnline);
      document.removeEventListener('visibilitychange', handleVisibility);
      if (appStateHandle) void appStateHandle.remove();
    };
  }, [activeRideId, fetchAlerts]);

  const handleAlertBroadcast = useCallback(
    (event: GroupRideAlertUpdatedEvent) => {
      if (!activeRideIdRef.current || event.rideId !== activeRideIdRef.current) return;
      if (event.status === 'resolved' || event.status === 'cancelled') {
        void getSharedGroupRideVoiceCoordinator().cancelEvent(
          buildGroupRideAlertVoiceEventId(event.rideId, event.alertId)
        );
      }
      // Metadata-only invalidation: hydrate authoritative alert details via RPC.
      void fetchAlerts({ playSoundForNew: true });
    },
    [fetchAlerts]
  );

  const sendAlert = useCallback(
    async (kind: GroupRideAlertKind): Promise<GroupRideAlertSendResult> => {
      const targetRideId = activeRideIdRef.current;
      const client = supabaseClient;
      const uid = currentUserIdRef.current;

      if (!targetRideId || !client || !uid) {
        const error = 'Alerts are only available while signed in to an active Group Ride.';
        setLastError(error);
        setLastErrorKind(kind);
        return { ok: false, error };
      }

      if (sendingKindRef.current) {
        return { ok: false, error: 'An alert is already being sent.' };
      }

      // Reuse clientRequestId when retrying the exact same failed alert kind so
      // network retries cannot create duplicate alerts server-side.
      const clientRequestId =
        pendingRetryRef.current &&
        pendingRetryRef.current.rideId === targetRideId &&
        pendingRetryRef.current.kind === kind
          ? pendingRetryRef.current.clientRequestId
          : createAlertClientRequestId();

      pendingRetryRef.current = { rideId: targetRideId, kind, clientRequestId };
      sendingKindRef.current = kind;
      setSendingKind(kind);
      setLastError(null);
      setLastErrorKind(null);
      setLastFeedback(null);

      try {
        // Attach coordinates only when valid and sufficiently recent.
        // Missing/stale GPS never blocks sending an alert (especially SOS).
        const freshLocation = selectFreshAlertLocation(locationsRef.current[uid], Date.now());
        const saved = await sendGroupRideAlert(client, {
          rideId: targetRideId,
          kind,
          clientRequestId,
          location: freshLocation,
        });

        if (activeRideIdRef.current !== targetRideId) {
          return { ok: true, alert: saved };
        }

        pendingRetryRef.current = null;
        seenAlertIdsRef.current.add(saved.id);
        getSharedGroupRideVoiceCoordinator().markEventAnnounced(
          buildGroupRideAlertVoiceEventId(targetRideId, saved.id),
          targetRideId,
          Math.round(saved.createdAtMs - (saved.serverClockOffsetMs || 0))
        );
        setAlerts((prev) => mergeGroupRideAlerts(prev, [saved], targetRideId));
        setLastFeedback(GROUP_RIDE_ALERT_META[kind].sentConfirmation);

        // Best-effort push delivery is strictly decoupled from server-accepted alert creation.
        if (!saved.deduplicated) {
          void requestPushNotification(client, {
            kind: 'group_ride_alert',
            alert_id: saved.id,
          });
        }

        return { ok: true, alert: saved };
      } catch (err) {
        const message = toUserFacingGroupRideError(err);
        if (activeRideIdRef.current === targetRideId) {
          setLastError(message);
          setLastErrorKind(kind);
        }
        return { ok: false, error: message };
      } finally {
        sendingKindRef.current = null;
        setSendingKind(null);
      }
    },
    []
  );

  const retryLastFailedSend = useCallback(async () => {
    if (!lastErrorKind) return null;
    return sendAlert(lastErrorKind);
  }, [lastErrorKind, sendAlert]);

  const acknowledgeAlert = useCallback(async (alertId: string) => {
    const targetRideId = activeRideIdRef.current;
    const client = supabaseClient;
    if (!targetRideId || !client) {
      return { ok: false, error: 'Alerts are only available while the Group Ride is active.' };
    }

    setAcknowledgingIds((prev) => {
      const next = new Set(prev);
      next.add(alertId);
      return next;
    });
    setLastError(null);
    setLastErrorKind(null);

    try {
      const updated = await acknowledgeGroupRideAlert(client, alertId, targetRideId);
      if (activeRideIdRef.current === targetRideId) {
        seenAlertIdsRef.current.add(updated.id);
        setAlerts((prev) => mergeGroupRideAlerts(prev, [updated], targetRideId));
        setLastFeedback('Alert acknowledged.');
      }
      return { ok: true };
    } catch (err) {
      const message = toUserFacingGroupRideError(err);
      if (activeRideIdRef.current === targetRideId) {
        setLastError(message);
      }
      return { ok: false, error: message };
    } finally {
      setAcknowledgingIds((prev) => {
        if (!prev.has(alertId)) return prev;
        const next = new Set(prev);
        next.delete(alertId);
        return next;
      });
    }
  }, []);

  const resolveSos = useCallback(async (alertId: string) => {
    const targetRideId = activeRideIdRef.current;
    const client = supabaseClient;
    if (!targetRideId || !client) {
      return { ok: false, error: 'SOS alerts can only be resolved while the Group Ride is active.' };
    }

    setResolvingIds((prev) => {
      const next = new Set(prev);
      next.add(alertId);
      return next;
    });
    setLastError(null);
    setLastErrorKind(null);

    try {
      const updated = await resolveGroupRideSos(client, alertId, targetRideId);
      void getSharedGroupRideVoiceCoordinator().cancelEvent(
        buildGroupRideAlertVoiceEventId(targetRideId, alertId)
      );
      if (activeRideIdRef.current === targetRideId) {
        seenAlertIdsRef.current.add(updated.id);
        setAlerts((prev) => mergeGroupRideAlerts(prev, [updated], targetRideId));
        setDismissedAlertIds((prev) => {
          if (!prev.has(alertId)) return prev;
          const next = new Set(prev);
          next.delete(alertId);
          return next;
        });
        setFocusedAlertId((prev) => (prev === alertId ? null : prev));
        setLastFeedback('SOS emergency marked as resolved.');
      }
      return { ok: true };
    } catch (err) {
      const message = toUserFacingGroupRideError(err);
      if (activeRideIdRef.current === targetRideId) {
        setLastError(message);
      }
      return { ok: false, error: message };
    } finally {
      setResolvingIds((prev) => {
        if (!prev.has(alertId)) return prev;
        const next = new Set(prev);
        next.delete(alertId);
        return next;
      });
    }
  }, []);

  const dismissAlertBanner = useCallback((alertId: string) => {
    setDismissedAlertIds((prev) => {
      if (prev.has(alertId)) return prev;
      const next = new Set(prev);
      next.add(alertId);
      return next;
    });
    setFocusedAlertId((prev) => (prev === alertId ? null : prev));
  }, []);

  const clearFeedback = useCallback(() => setLastFeedback(null), []);
  const clearError = useCallback(() => {
    setLastError(null);
    setLastErrorKind(null);
  }, []);

  const safeDismissed = useMemo(
    () => (dismissedAlertIds.size > 0 ? dismissedAlertIds : EMPTY_SET),
    [dismissedAlertIds]
  );

  return {
    alerts,
    dismissedAlertIds: safeDismissed,
    focusedAlertId,
    nowMs,
    sendingKind,
    acknowledgingIds,
    resolvingIds,
    lastError,
    lastErrorKind,
    lastFeedback,
    isLoadingAlerts,
    syncError,
    refreshNow: () => fetchAlerts({ playSoundForNew: false }),
    handleAlertBroadcast,
    sendAlert,
    retryLastFailedSend,
    acknowledgeAlert,
    resolveSos,
    dismissAlertBanner,
    focusAlert: setFocusedAlertId,
    clearFeedback,
    clearError,
  };
}
