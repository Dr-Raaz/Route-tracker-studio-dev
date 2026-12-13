import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import type { AuthState } from '../services/auth/authState';
import {
  buildFamilyPeerLookup,
  canUseFamily,
  classifyFamilyLocationStatus,
  type FamilyLocationClassification,
  type FamilyPeerRelationship,
} from '../services/family/familyLogic';
import {
  createOrGetMyFamilyGroup,
  getFamilyMemberLocation,
  getMyFamilyGroup,
  inviteFamilyMember,
  listFamilyInvitations,
  listFamilyMemberships,
  lookupFamilyInviteCandidate,
  publishFamilyLiveLocation,
  removeFamilyMember,
  respondFamilyInvitation,
  setFamilyMemberLocationPaused,
  toUserFacingFamilyError,
  type FamilyGroup,
  type FamilyInvitation,
  type FamilyInviteCandidate,
  type FamilyMemberLocationSnapshot,
  type FamilyMembership,
} from '../services/family/familyService';
import { platformSharedLocationProvider } from '../services/gps/GpsProvider';
import {
  createWaylineListenerRegistry,
  mapWaylinePermissionStatus,
  WaylineTracking,
} from '../services/gps/WaylineTrackingPlugin';
import {
  createPublishSampleTrackerState,
  evaluatePublishSample,
  LIVE_LOCATION_VIEWER_POLL_INTERVAL_MS,
  recordPublishedSample,
} from './sharedLocationLogic';
import {
  createSerializedAsyncQueue,
  ensureNativeShareLocationPermission,
  mapNativeStartErrorToFamilyState,
  mapNativeStatusToFamilyState,
  resolveNativeSupabaseCredentials,
  shouldStartNativeFamilyLiveShare,
  type FamilyPublisherGpsStage,
} from './nativeLiveShareLogic';
import { supabaseClient } from '../services/supabase/client';
import type { GpsError, GpsPermissionStatus, GpsSample } from '../types/gps';
import { subscribeAppForegroundResume } from '../utils/platform';

export type { FamilyPublisherGpsStage };

export type FamilyFeedback = {
  tone: 'success' | 'error';
  message: string;
} | null;

export interface ViewerLocalPosition {
  latitude: number;
  longitude: number;
  accuracyMeters: number | null;
  capturedAt: string;
}

export interface FamilyViewerState {
  viewedMemberUserId: string | null;
  viewedMember: FamilyMembership | null;
  snapshot: FamilyMemberLocationSnapshot | null;
  classification: FamilyLocationClassification;
  isLoading: boolean;
  error: string | null;
  isViewerOnline: boolean;
  viewerLocalPosition: ViewerLocalPosition | null;
}

export interface UseFamilyResult {
  canUseFamily: boolean;
  group: FamilyGroup | null;
  invitations: FamilyInvitation[];
  incomingInvitations: FamilyInvitation[];
  outgoingInvitations: FamilyInvitation[];
  memberships: FamilyMembership[];
  parentMemberships: FamilyMembership[];
  kidMemberships: FamilyMembership[];
  familyPeerLookup: Record<string, FamilyPeerRelationship>;
  familyPeerIds: string[];
  hasActiveOutgoingFamilyShare: boolean;
  isLoadingLists: boolean;
  hasLoadedLists: boolean;
  searchResult: FamilyInviteCandidate | null;
  lastSearchedUsername: string;
  isSearching: boolean;
  searchError: string | null;
  busyActionKey: string | null;
  feedback: FamilyFeedback;
  isPublishing: boolean;
  publisherGpsStage: FamilyPublisherGpsStage;
  permissionStatus: GpsPermissionStatus;
  lastPublishedAt: string | null;
  publisherError: string | null;
  publisherRetrying: boolean;
  viewer: FamilyViewerState;
  createOrRenameGroup: (name?: string) => Promise<FamilyGroup | null>;
  searchCandidate: (username: string) => Promise<void>;
  clearSearch: () => void;
  sendInvite: (targetUserId: string) => Promise<boolean>;
  cancelInvite: (invitationId: string) => Promise<boolean>;
  acceptInviteWithConsent: (invitationId: string, consentAccepted: boolean) => Promise<boolean>;
  declineInvite: (invitationId: string) => Promise<boolean>;
  removeOrLeaveMember: (membershipId: string, mode: 'remove' | 'leave') => Promise<boolean>;
  setMemberLocationPaused: (membershipId: string, paused: boolean) => Promise<boolean>;
  openFamilyMap: (memberUserId: string) => void;
  closeFamilyMap: () => void;
  refreshViewedMemberLocation: () => Promise<void>;
  reconcile: () => void;
  clearFeedback: () => void;
}

export function useFamily(auth: AuthState): UseFamilyResult {
  const eligible = canUseFamily(auth) && supabaseClient !== null;
  const activeUserId = eligible ? auth.userId : null;

  const [group, setGroup] = useState<FamilyGroup | null>(null);
  const [invitations, setInvitations] = useState<FamilyInvitation[]>([]);
  const [memberships, setMemberships] = useState<FamilyMembership[]>([]);
  const [isLoadingLists, setIsLoadingLists] = useState(false);
  const [loadedForUserId, setLoadedForUserId] = useState<string | null>(null);
  const hasLoadedLists = activeUserId !== null && loadedForUserId === activeUserId;

  const [searchResult, setSearchResult] = useState<FamilyInviteCandidate | null>(null);
  const [lastSearchedUsername, setLastSearchedUsername] = useState('');
  const [isSearching, setIsSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [busyActionKey, setBusyActionKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<FamilyFeedback>(null);

  // Kid foreground/background GPS publisher state
  const [isPublishing, setIsPublishing] = useState(false);
  const [publisherGpsStage, setPublisherGpsStage] = useState<FamilyPublisherGpsStage>('idle');
  const [permissionStatus, setPermissionStatus] = useState<GpsPermissionStatus>('unknown');
  const [locationServicesEnabled, setLocationServicesEnabled] = useState(true);
  const [nativeResumeVersion, setNativeResumeVersion] = useState(0);
  const [webRetryRevision, setWebRetryRevision] = useState(0);
  const [lastPublishedAt, setLastPublishedAt] = useState<string | null>(null);
  const [publisherError, setPublisherError] = useState<string | null>(null);
  const [publisherRetrying, setPublisherRetrying] = useState(false);

  // Parent live map viewer state
  const [viewedMemberUserId, setViewedMemberUserId] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<FamilyMemberLocationSnapshot | null>(null);
  const [fetchedAtClientMs, setFetchedAtClientMs] = useState<number | null>(null);
  const [isLoadingSnapshot, setIsLoadingSnapshot] = useState(false);
  const [snapshotError, setSnapshotError] = useState<string | null>(null);
  const [viewerLocalPosition, setViewerLocalPosition] = useState<ViewerLocalPosition | null>(null);
  const [isViewerOnline, setIsViewerOnline] = useState(() =>
    typeof navigator === 'undefined' ? true : navigator.onLine
  );
  const [isPageVisible, setIsPageVisible] = useState(() =>
    typeof document === 'undefined' ? true : document.visibilityState !== 'hidden'
  );
  const [freshnessTickNowMs, setFreshnessTickNowMs] = useState(() => Date.now());

  const generationRef = useRef(0);
  const searchGenerationRef = useRef(0);
  const busyRef = useRef(false);
  const publishTrackerRef = useRef(createPublishSampleTrackerState());
  const publishInFlightRef = useRef(false);
  const viewerInFlightRef = useRef(false);
  const hasSnapshotRef = useRef(false);
  hasSnapshotRef.current = snapshot !== null;
  const permissionStatusRef = useRef<GpsPermissionStatus>('unknown');
  permissionStatusRef.current = permissionStatus;
  const nativeFamilyQueueRef = useRef(createSerializedAsyncQueue());
  const nativeFamilyGenRef = useRef(0);
  const hasActiveFamilyShareRef = useRef(false);
  const nativeFamilyWasBlockedRef = useRef(false);
  const activeUserIdRef = useRef<string | null>(null);
  activeUserIdRef.current = activeUserId;
  const lastRevocationRefreshAtRef = useRef(0);

  const refreshLists = useCallback(async () => {
    const client = supabaseClient;
    if (!eligible || !client || !activeUserId) return;

    const generation = generationRef.current;
    const [nextGroup, nextInvitations, nextMemberships] = await Promise.all([
      getMyFamilyGroup(client),
      listFamilyInvitations(client),
      listFamilyMemberships(client),
    ]);

    if (generation !== generationRef.current) return;
    setGroup(nextGroup);
    setInvitations(nextInvitations);
    setMemberships(nextMemberships);
    setLoadedForUserId(activeUserId);
  }, [activeUserId, eligible]);

  useEffect(() => {
    generationRef.current += 1;
    searchGenerationRef.current += 1;
    busyRef.current = false;

    setGroup(null);
    setInvitations([]);
    setMemberships([]);
    setLoadedForUserId(null);
    setSearchResult(null);
    setLastSearchedUsername('');
    setIsSearching(false);
    setSearchError(null);
    setBusyActionKey(null);
    setFeedback(null);
    setIsPublishing(false);
    setPublisherGpsStage('idle');
    setPermissionStatus('unknown');
    setLocationServicesEnabled(true);
    nativeFamilyWasBlockedRef.current = false;
    setLastPublishedAt(null);
    setPublisherError(null);
    setPublisherRetrying(false);
    setViewedMemberUserId(null);
    setSnapshot(null);
    setFetchedAtClientMs(null);
    setIsLoadingSnapshot(false);
    setSnapshotError(null);
    setViewerLocalPosition(null);

    if (!eligible || !supabaseClient || !activeUserId) {
      setIsLoadingLists(false);
      return;
    }

    const generation = generationRef.current;
    setIsLoadingLists(true);

    void (async () => {
      try {
        await refreshLists();
      } catch (err) {
        if (generation !== generationRef.current) return;
        setFeedback({ tone: 'error', message: toUserFacingFamilyError(err) });
      } finally {
        if (generation === generationRef.current) {
          setIsLoadingLists(false);
        }
      }
    })();
  }, [activeUserId, eligible, refreshLists]);

  useEffect(() => {
    if (typeof document !== 'undefined') {
      const handleVisibility = () => {
        setIsPageVisible(document.visibilityState !== 'hidden');
      };
      document.addEventListener('visibilitychange', handleVisibility);
      return () => document.removeEventListener('visibilitychange', handleVisibility);
    }
    return undefined;
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const handleOnline = () => setIsViewerOnline(true);
    const handleOffline = () => setIsViewerOnline(false);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  const incomingInvitations = useMemo(
    () => invitations.filter((item) => item.direction === 'incoming'),
    [invitations]
  );

  const outgoingInvitations = useMemo(
    () => invitations.filter((item) => item.direction === 'outgoing'),
    [invitations]
  );

  const parentMemberships = useMemo(
    () => memberships.filter((item) => item.myRole === 'organizer'),
    [memberships]
  );

  const kidMemberships = useMemo(
    () => memberships.filter((item) => item.myRole === 'member'),
    [memberships]
  );

  const familyPeerLookup = useMemo(
    () => buildFamilyPeerLookup(memberships),
    [memberships]
  );

  const familyPeerIds = useMemo(
    () => [...new Set(memberships.map((item) => item.peerUserId).filter(Boolean))],
    [memberships]
  );

  const hasActiveOutgoingFamilyShare = useMemo(
    () => memberships.some((item) => item.isSharingWithPeer && !item.isLocationPaused),
    [memberships]
  );

  const hasPausedOnlyOutgoingFamilyShare = useMemo(
    () =>
      !hasActiveOutgoingFamilyShare &&
      memberships.some((item) => item.isSharingWithPeer && item.isLocationPaused),
    [hasActiveOutgoingFamilyShare, memberships]
  );

  const activeShareResumeKey = useMemo(
    () =>
      memberships
        .filter((item) => item.isSharingWithPeer && !item.isLocationPaused)
        .map((item) => `${item.membershipId}:${item.locationResumedAt ?? ''}`)
        .sort()
        .join('|'),
    [memberships]
  );

  const viewedMember = useMemo(
    () =>
      viewedMemberUserId
        ? memberships.find(
            (item) => item.peerUserId === viewedMemberUserId && item.canViewPeerLocation
          ) ?? null
        : null,
    [memberships, viewedMemberUserId]
  );

  // If access is revoked while viewing, immediately drop cached coordinates.
  useEffect(() => {
    if (viewedMemberUserId && hasLoadedLists && !viewedMember) {
      setSnapshot(null);
      setFetchedAtClientMs(null);
      setSnapshotError('Family access for this member is no longer active.');
    }
  }, [hasLoadedLists, viewedMember, viewedMemberUserId]);

  // If the viewed child is paused, immediately purge any cached coordinates in memory.
  useEffect(() => {
    if (viewedMember?.isLocationPaused || snapshot?.isLocationPaused) {
      setSnapshot((prev) =>
        prev && (prev.latitude !== null || prev.longitude !== null || prev.capturedAt !== null)
          ? {
              ...prev,
              latitude: null,
              longitude: null,
              accuracyMeters: null,
              heading: null,
              speedMetersPerSecond: null,
              capturedAt: null,
              updatedAt: null,
              isLocationPaused: true,
              locationPausedAt: viewedMember?.locationPausedAt ?? prev.locationPausedAt ?? null,
              locationResumedAt: viewedMember?.locationResumedAt ?? prev.locationResumedAt ?? null,
            }
          : prev
      );
    }
  }, [
    snapshot?.isLocationPaused,
    viewedMember?.isLocationPaused,
    viewedMember?.locationPausedAt,
    viewedMember?.locationResumedAt,
  ]);

  // Lightweight safety reconcile while child is foregrounded with paused-only sharing,
  // ensuring resume recovers promptly even if a realtime broadcast was missed.
  useEffect(() => {
    if (
      !eligible ||
      !supabaseClient ||
      !activeUserId ||
      !hasPausedOnlyOutgoingFamilyShare ||
      !isPageVisible ||
      !isViewerOnline
    ) {
      return undefined;
    }

    const timer = window.setInterval(() => {
      void refreshLists().catch(() => undefined);
    }, 45_000);

    return () => {
      window.clearInterval(timer);
    };
  }, [
    activeUserId,
    eligible,
    hasPausedOnlyOutgoingFamilyShare,
    isPageVisible,
    isViewerOnline,
    refreshLists,
  ]);

  hasActiveFamilyShareRef.current = Boolean(
    eligible && supabaseClient && activeUserId && hasActiveOutgoingFamilyShare
  );

  // Observe native foreground-service Family live-sharing stage & token rotation on Android.
  useEffect(() => {
    if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') return;
    let active = true;
    const listeners = createWaylineListenerRegistry();

    void listeners.register('liveShareStatusChanged', () =>
      WaylineTracking.addListener('liveShareStatusChanged', (snapshot) => {
        if (!active || !activeUserIdRef.current) return;
        if (typeof snapshot.locationServicesEnabled === 'boolean') {
          setLocationServicesEnabled(snapshot.locationServicesEnabled);
        }
        if (snapshot.locationPrecision === 'coarse') {
          setPermissionStatus('approximate');
        } else if (snapshot.locationPrecision === 'fine') {
          setPermissionStatus('granted');
        } else if (snapshot.gpsStage === 'permission_denied') {
          setPermissionStatus('denied');
        }
        if (!hasActiveFamilyShareRef.current) return;
        const mapped = mapNativeStatusToFamilyState({
          snapshot,
          hasActiveFamilyShare: true,
        });
        if (mapped.familyRevokedDetected) {
          const now = Date.now();
          if (now - lastRevocationRefreshAtRef.current >= 5000) {
            lastRevocationRefreshAtRef.current = now;
            void refreshLists().catch(() => undefined);
          }
        }
        const terminalFailure =
          mapped.familyRevokedDetected ||
          (snapshot.gpsStage === 'signal_unavailable' && !snapshot.familyEnabled);
        setIsPublishing(mapped.publisherGpsStage !== 'permission_denied' && !terminalFailure);
        setPublisherGpsStage(mapped.publisherGpsStage);
        if (mapped.lastPublishedAt) {
          setLastPublishedAt(mapped.lastPublishedAt);
        }
        setPublisherError(mapped.publisherError);
        setPublisherRetrying(mapped.publisherRetrying);
      })
    );

    return () => {
      active = false;
      void listeners.removeAll();
    };
  }, [refreshLists]);

  // Refresh permissions, OS Location services, memberships, and native status when returning from OS Settings or connectivity recovery.
  useEffect(() => {
    if (!eligible || !supabaseClient || !activeUserId) return;
    let active = true;
    const expectedUid = activeUserId;
    const expectedGen = generationRef.current;
    const isStale = () =>
      !active || activeUserIdRef.current !== expectedUid || generationRef.current !== expectedGen;

    const syncNativeStatusSnapshot = () => {
      void WaylineTracking.getLiveSharingStatus()
        .then((snapshot) => {
          if (isStale()) return;
          if (typeof snapshot.locationServicesEnabled === 'boolean') {
            setLocationServicesEnabled(snapshot.locationServicesEnabled);
          }
          if (hasActiveFamilyShareRef.current) {
            const mapped = mapNativeStatusToFamilyState({
              snapshot,
              hasActiveFamilyShare: true,
            });
            const terminalFailure =
              mapped.familyRevokedDetected ||
              (snapshot.gpsStage === 'signal_unavailable' && !snapshot.familyEnabled);
            setIsPublishing(mapped.publisherGpsStage !== 'permission_denied' && !terminalFailure);
            setPublisherGpsStage(mapped.publisherGpsStage);
            if (mapped.lastPublishedAt) {
              setLastPublishedAt(mapped.lastPublishedAt);
            }
            setPublisherError(mapped.publisherError);
            setPublisherRetrying(mapped.publisherRetrying);
            if (mapped.familyRevokedDetected) {
              const now = Date.now();
              if (now - lastRevocationRefreshAtRef.current >= 5000) {
                lastRevocationRefreshAtRef.current = now;
                void refreshLists().catch(() => undefined);
              }
            }
          }
        })
        .catch(() => undefined);
    };

    const handleAndroidOnline = () => {
      if (isStale()) return;
      if (Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android') {
        syncNativeStatusSnapshot();
        setNativeResumeVersion((value) => value + 1);
      }
      void refreshLists().catch(() => undefined);
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('online', handleAndroidOnline);
    }

    const unsubscribe = subscribeAppForegroundResume(() => {
      if (isStale()) return;
      if (Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android') {
        void WaylineTracking.checkPermissions()
          .then((nativePerm) => {
            if (isStale()) return;
            setPermissionStatus(mapWaylinePermissionStatus(nativePerm));
            setLocationServicesEnabled(nativePerm.locationServicesEnabled);
            setNativeResumeVersion((value) => value + 1);
          })
          .catch(() => {
            if (!isStale()) setNativeResumeVersion((value) => value + 1);
          });
        syncNativeStatusSnapshot();
      } else {
        void platformSharedLocationProvider
          .checkPermission()
          .then((status) => {
            if (isStale()) return;
            const prev = permissionStatusRef.current;
            setPermissionStatus(status);
            if (
              (prev === 'denied' || prev === 'unknown') &&
              (status === 'granted' || status === 'approximate')
            ) {
              setWebRetryRevision((value) => value + 1);
            }
          })
          .catch(() => undefined);
      }
      void refreshLists().catch(() => undefined);
    });

    return () => {
      active = false;
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', handleAndroidOnline);
      }
      unsubscribe();
    };
  }, [activeUserId, eligible, refreshLists]);

  // Continuous Kid/member Family live location publisher (foreground & background)
  useEffect(() => {
    if (Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android') {
      let active = true;
      const gen = ++nativeFamilyGenRef.current;
      const expectedUid = activeUserId;
      const expectedUserGen = generationRef.current;
      const isStale = () =>
        !active ||
        gen !== nativeFamilyGenRef.current ||
        activeUserIdRef.current !== expectedUid ||
        generationRef.current !== expectedUserGen;

      if (!eligible || !supabaseClient || !activeUserId) {
        nativeFamilyWasBlockedRef.current = false;
        setIsPublishing(false);
        setPublisherGpsStage('idle');
        setPublisherError(null);
        setPublisherRetrying(false);
        return () => {
          active = false;
        };
      }

      if (!hasLoadedLists) {
        // Avoid tearing down an already-running native Family foreground share before memberships load.
        return () => {
          active = false;
        };
      }

      if (!hasActiveOutgoingFamilyShare) {
        nativeFamilyWasBlockedRef.current = false;
        setIsPublishing(false);
        setPublisherGpsStage('idle');
        setPublisherError(null);
        setPublisherRetrying(false);
        void nativeFamilyQueueRef.current.enqueue(async () => {
          if (gen !== nativeFamilyGenRef.current) return;
          await WaylineTracking.stopFamilyLiveSharing().catch(() => undefined);
        });
        return () => {
          active = false;
        };
      }

      void nativeFamilyQueueRef.current.enqueue(async () => {
        try {
          if (isStale()) return;

          const existingStatus = await WaylineTracking.getLiveSharingStatus().catch(() => null);
          if (isStale()) return;

          const perm = await ensureNativeShareLocationPermission(WaylineTracking);
          if (isStale()) return;
          const permDetail = await WaylineTracking.checkPermissions().catch(() => null);
          if (isStale()) return;

          const effectiveLocationServicesEnabled =
            permDetail?.locationServicesEnabled ??
            existingStatus?.locationServicesEnabled ??
            locationServicesEnabled;
          setPermissionStatus(perm.status);
          setLocationServicesEnabled(effectiveLocationServicesEnabled);

          if (!perm.granted) {
            nativeFamilyWasBlockedRef.current = true;
            await WaylineTracking.stopFamilyLiveSharing().catch(() => undefined);
            if (isStale()) return;
            setIsPublishing(false);
            setPublisherGpsStage('permission_denied');
            setPublisherError('Location permission is needed to update your Family location.');
            setPublisherRetrying(false);
            return;
          }

          const shouldStart = shouldStartNativeFamilyLiveShare({
            hasActiveFamilyShare: true,
            permissionGranted: perm.granted,
            locationServicesEnabled: effectiveLocationServicesEnabled,
            snapshot: existingStatus,
            previouslyBlocked: nativeFamilyWasBlockedRef.current,
          });

          if (shouldStart) {
            const authBundle = await resolveNativeSupabaseCredentials({
              client: supabaseClient!,
              plugin: WaylineTracking,
              supabaseUrl: import.meta.env.VITE_SUPABASE_URL,
              publishableKey: import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY,
              expectedUserId: expectedUid,
            });
            if (isStale()) return;

            await WaylineTracking.startFamilyLiveSharing(authBundle);
            if (isStale()) return;
          }

          const statusSnapshot = await WaylineTracking.getLiveSharingStatus().catch(() => existingStatus);
          if (isStale() || !statusSnapshot) return;

          if (typeof statusSnapshot.locationServicesEnabled === 'boolean') {
            setLocationServicesEnabled(statusSnapshot.locationServicesEnabled);
          }
          nativeFamilyWasBlockedRef.current =
            !perm.granted ||
            statusSnapshot.gpsStage === 'permission_denied' ||
            statusSnapshot.gpsStage === 'location_services_disabled' ||
            statusSnapshot.gpsStage === 'signal_unavailable' ||
            !effectiveLocationServicesEnabled;

          const mapped = mapNativeStatusToFamilyState({
            snapshot: statusSnapshot,
            hasActiveFamilyShare: true,
          });
          const terminalFailure =
            mapped.familyRevokedDetected ||
            (statusSnapshot.gpsStage === 'signal_unavailable' && !statusSnapshot.familyEnabled);
          setIsPublishing(mapped.publisherGpsStage !== 'permission_denied' && !terminalFailure);
          setPublisherGpsStage(mapped.publisherGpsStage);
          if (mapped.lastPublishedAt) {
            setLastPublishedAt(mapped.lastPublishedAt);
          }
          setPublisherError(mapped.publisherError);
          setPublisherRetrying(mapped.publisherRetrying);
          if (mapped.familyRevokedDetected) {
            const now = Date.now();
            if (now - lastRevocationRefreshAtRef.current >= 5000) {
              lastRevocationRefreshAtRef.current = now;
              void refreshLists().catch(() => undefined);
            }
          }
        } catch (err) {
          if (isStale()) return;
          nativeFamilyWasBlockedRef.current = true;
          const mappedError = mapNativeStartErrorToFamilyState(err, toUserFacingFamilyError(err));
          if (mappedError.permissionStatusUpdate) {
            setPermissionStatus(mappedError.permissionStatusUpdate);
          }
          setIsPublishing(mappedError.isPublishing);
          setPublisherGpsStage(mappedError.publisherGpsStage);
          setPublisherError(mappedError.publisherError);
          setPublisherRetrying(mappedError.publisherRetrying);
        }
      });

      return () => {
        active = false;
      };
    }

    setIsPublishing(false);
    setPublisherError(null);
    publishTrackerRef.current = createPublishSampleTrackerState();
    publishInFlightRef.current = false;

    if (!eligible || !supabaseClient || !activeUserId || !hasActiveOutgoingFamilyShare) {
      setPublisherGpsStage('idle');
      return;
    }

    let active = true;
    let hasReceivedSample = false;
    let latestSample: GpsSample | null = null;
    setIsPublishing(true);
    setPublisherGpsStage('acquiring');

    void platformSharedLocationProvider
      .checkPermission()
      .then((status) => {
        if (active) setPermissionStatus(status);
      })
      .catch(() => {
        if (active) setPermissionStatus('unknown');
      });

    const syncPermissionIfStale = () => {
      if (permissionStatusRef.current === 'granted') return;
      void platformSharedLocationProvider
        .checkPermission()
        .then((status) => {
          if (active) setPermissionStatus(status);
        })
        .catch(() => {});
    };

    const publishSample = async (sample: GpsSample) => {
      if (!active || !supabaseClient) return;
      latestSample = sample;
      if (publishInFlightRef.current) return;

      const now = Date.now();
      const decision = evaluatePublishSample(publishTrackerRef.current, sample, now);
      if (decision.kind === 'invalid') {
        setPublisherGpsStage('signal_unavailable');
        setPublisherError(decision.error);
        return;
      }

      setPublisherGpsStage('active');
      if (decision.kind === 'drop') return;

      publishInFlightRef.current = true;
      try {
        await publishFamilyLiveLocation(supabaseClient, {
          latitude: decision.normalizedSample.latitude,
          longitude: decision.normalizedSample.longitude,
          accuracy: Number.isFinite(decision.normalizedSample.accuracy)
            ? decision.normalizedSample.accuracy
            : null,
          heading: decision.normalizedSample.heading,
          speed: decision.normalizedSample.speed,
          capturedAt: decision.capturedAtIso,
        });
        if (!active) return;
        recordPublishedSample(publishTrackerRef.current, sample, decision.normalizedSample, now);
        setLastPublishedAt(decision.capturedAtIso);
        setPublisherError(null);
        syncPermissionIfStale();
      } catch (err) {
        if (active) {
          setPublisherError(toUserFacingFamilyError(err));
        }
      } finally {
        publishInFlightRef.current = false;
      }
    };

    const stopWatching = platformSharedLocationProvider.startWatching(
      {
        targetIntervalMs: 8000,
        highAccuracy: true,
        background: platformSharedLocationProvider.supportsReliableBackgroundTracking,
        backgroundTitle: 'ChaTrack Family location sharing active',
        backgroundMessage:
          'Your live location is being shared with your Family organizer. Open ChaTrack Family settings to review.',
        distanceFilterMeters: 0,
      },
      {
        onSample: (sample) => {
          hasReceivedSample = true;
          syncPermissionIfStale();
          void publishSample(sample);
        },
        onError: (err: GpsError) => {
          if (!active) return;
          syncPermissionIfStale();
          setPublisherGpsStage(
            err.code === 'PERMISSION_DENIED' ? 'permission_denied' : 'signal_unavailable'
          );
          setPublisherError(
            err.code === 'PERMISSION_DENIED'
              ? 'Location permission is needed to update your Family location.'
              : err.message || 'Waiting for GPS signal to update Family location.'
          );
        },
      }
    );

    const initialFixTimer = window.setTimeout(() => {
      if (!active || hasReceivedSample) return;
      void platformSharedLocationProvider
        .requestInitialPosition()
        .then((sample) => {
          if (!active || hasReceivedSample) return;
          hasReceivedSample = true;
          syncPermissionIfStale();
          void publishSample(sample);
        })
        .catch(() => {});
    }, 250);

    const handleOnline = () => {
      if (!active) return;
      if (latestSample) {
        void publishSample(latestSample);
      } else {
        void platformSharedLocationProvider
          .requestInitialPosition()
          .then((sample) => {
            if (active) void publishSample(sample);
          })
          .catch(() => {});
      }
    };

    window.addEventListener('online', handleOnline);

    return () => {
      active = false;
      window.clearTimeout(initialFixTimer);
      window.removeEventListener('online', handleOnline);
      stopWatching();
    };
  }, [
    activeShareResumeKey,
    activeUserId,
    eligible,
    hasActiveOutgoingFamilyShare,
    hasLoadedLists,
    locationServicesEnabled,
    nativeResumeVersion,
    permissionStatus,
    webRetryRevision,
  ]);

  const fetchViewedLocationOnce = useCallback(async () => {
    const client = supabaseClient;
    if (!eligible || !client || !viewedMemberUserId) return;
    if (viewerInFlightRef.current) return;

    viewerInFlightRef.current = true;
    const generation = generationRef.current;
    const targetUserId = viewedMemberUserId;

    setIsLoadingSnapshot((current) => current || !hasSnapshotRef.current);

    try {
      const next = await getFamilyMemberLocation(client, targetUserId);
      if (generation !== generationRef.current || targetUserId !== viewedMemberUserId) return;
      setSnapshot((prev) => {
        if (!next || !prev || prev.subjectUserId !== next.subjectUserId) return next;
        if (next.latitude === null || next.longitude === null) return next;
        if (prev.latitude === null || prev.longitude === null) return next;
        const nextTime = next.capturedAt ? Date.parse(next.capturedAt) : Number.NaN;
        const prevTime = prev.capturedAt ? Date.parse(prev.capturedAt) : Number.NaN;
        if (Number.isFinite(prevTime) && Number.isFinite(nextTime) && nextTime < prevTime) {
          return prev;
        }
        return next;
      });
      setFetchedAtClientMs(Date.now());
      setSnapshotError(null);
    } catch (err) {
      if (generation !== generationRef.current || targetUserId !== viewedMemberUserId) return;
      setSnapshotError(toUserFacingFamilyError(err));
    } finally {
      viewerInFlightRef.current = false;
      if (generation === generationRef.current) {
        setIsLoadingSnapshot(false);
      }
    }
  }, [eligible, viewedMemberUserId]);

  // Poll Parent's viewed Family member location while the map is open
  useEffect(() => {
    if (!eligible || !supabaseClient || !viewedMemberUserId) {
      setSnapshot(null);
      setFetchedAtClientMs(null);
      setIsLoadingSnapshot(false);
      setSnapshotError(null);
      setViewerLocalPosition(null);
      return;
    }

    let active = true;
    setSnapshot(null);
    setFetchedAtClientMs(null);
    setSnapshotError(null);
    setIsLoadingSnapshot(true);

    // Optional local-only viewer position for Parent distance/route reference (never uploaded)
    void platformSharedLocationProvider
      .requestInitialPosition()
      .then((sample) => {
        if (!active) return;
        setViewerLocalPosition({
          latitude: sample.latitude,
          longitude: sample.longitude,
          accuracyMeters: Number.isFinite(sample.accuracy) ? sample.accuracy : null,
          capturedAt: new Date(sample.timestamp).toISOString(),
        });
      })
      .catch(() => {});

    void fetchViewedLocationOnce();

    if (!isPageVisible) {
      return () => {
        active = false;
      };
    }

    const pollId = window.setInterval(() => {
      if (typeof navigator === 'undefined' || navigator.onLine) {
        void fetchViewedLocationOnce();
      }
    }, LIVE_LOCATION_VIEWER_POLL_INTERVAL_MS);

    const freshnessTickId = window.setInterval(() => {
      setFreshnessTickNowMs(Date.now());
    }, 15_000);

    const handleOnline = () => {
      void fetchViewedLocationOnce();
    };
    window.addEventListener('online', handleOnline);

    return () => {
      active = false;
      window.clearInterval(pollId);
      window.clearInterval(freshnessTickId);
      window.removeEventListener('online', handleOnline);
    };
  }, [eligible, isPageVisible, viewedMemberUserId]);

  const classification = useMemo(
    () =>
      classifyFamilyLocationStatus({
        snapshot,
        fetchedAtClientMs,
        isViewerOnline,
        isLoading: isLoadingSnapshot,
        error: snapshotError,
        nowMs: freshnessTickNowMs,
        isPaused: viewedMember?.isLocationPaused,
        pausedAt: viewedMember?.locationPausedAt,
        resumedAt: viewedMember?.locationResumedAt,
      }),
    [
      fetchedAtClientMs,
      freshnessTickNowMs,
      isLoadingSnapshot,
      isViewerOnline,
      snapshot,
      snapshotError,
      viewedMember?.isLocationPaused,
      viewedMember?.locationPausedAt,
      viewedMember?.locationResumedAt,
    ]
  );

  const createOrRenameGroup = useCallback(
    async (name?: string): Promise<FamilyGroup | null> => {
      const client = supabaseClient;
      if (!eligible || !client || busyRef.current) return null;

      busyRef.current = true;
      setBusyActionKey('group');
      setFeedback(null);
      const generation = generationRef.current;

      try {
        const created = await createOrGetMyFamilyGroup(client, name);
        if (generation !== generationRef.current) return null;
        setGroup(created);
        setFeedback({
          tone: 'success',
          message: `Family group "${created.name}" is ready.`,
        });
        return created;
      } catch (err) {
        if (generation === generationRef.current) {
          setFeedback({ tone: 'error', message: toUserFacingFamilyError(err) });
        }
        return null;
      } finally {
        busyRef.current = false;
        if (generation === generationRef.current) {
          setBusyActionKey(null);
        }
      }
    },
    [eligible]
  );

  const searchCandidate = useCallback(
    async (username: string): Promise<void> => {
      const client = supabaseClient;
      if (!eligible || !client) return;

      const trimmed = username.trim().replace(/^@/, '');
      const searchGen = ++searchGenerationRef.current;
      const authGen = generationRef.current;

      setIsSearching(true);
      setSearchError(null);
      setSearchResult(null);
      setLastSearchedUsername(trimmed);

      try {
        const result = await lookupFamilyInviteCandidate(client, trimmed);
        if (searchGen !== searchGenerationRef.current || authGen !== generationRef.current) return;
        setSearchResult(result);
      } catch (err) {
        if (searchGen !== searchGenerationRef.current || authGen !== generationRef.current) return;
        setSearchError(toUserFacingFamilyError(err));
      } finally {
        if (searchGen === searchGenerationRef.current && authGen === generationRef.current) {
          setIsSearching(false);
        }
      }
    },
    [eligible]
  );

  const sendInvite = useCallback(
    async (targetUserId: string): Promise<boolean> => {
      const client = supabaseClient;
      if (!eligible || !client || busyRef.current) return false;

      busyRef.current = true;
      setBusyActionKey(`invite:${targetUserId}`);
      setFeedback(null);
      const generation = generationRef.current;

      try {
        const result = await inviteFamilyMember(client, targetUserId);
        if (generation !== generationRef.current) return false;
        await refreshLists();
        setSearchResult((prev) =>
          prev && prev.userId === targetUserId
            ? {
                ...prev,
                inviteStatus: 'pending_invited',
                pendingInvitationId: result.invitationId,
              }
            : prev
        );
        setFeedback({
          tone: 'success',
          message:
            result.outcome === 'already_pending'
              ? 'A Family invitation is already pending for this account.'
              : 'Family invitation sent. They must review and accept the consent screen before sharing starts.',
        });
        return true;
      } catch (err) {
        if (generation === generationRef.current) {
          setFeedback({ tone: 'error', message: toUserFacingFamilyError(err) });
        }
        return false;
      } finally {
        busyRef.current = false;
        if (generation === generationRef.current) {
          setBusyActionKey(null);
        }
      }
    },
    [eligible, refreshLists]
  );

  const cancelInvite = useCallback(
    async (invitationId: string): Promise<boolean> => {
      const client = supabaseClient;
      if (!eligible || !client || busyRef.current) return false;

      busyRef.current = true;
      setBusyActionKey(`cancel:${invitationId}`);
      setFeedback(null);
      const generation = generationRef.current;

      try {
        await respondFamilyInvitation(client, {
          invitationId,
          decision: 'cancel',
        });
        if (generation !== generationRef.current) return false;
        await refreshLists();
        setFeedback({ tone: 'success', message: 'Family invitation canceled.' });
        return true;
      } catch (err) {
        if (generation === generationRef.current) {
          setFeedback({ tone: 'error', message: toUserFacingFamilyError(err) });
        }
        return false;
      } finally {
        busyRef.current = false;
        if (generation === generationRef.current) {
          setBusyActionKey(null);
        }
      }
    },
    [eligible, refreshLists]
  );

  const acceptInviteWithConsent = useCallback(
    async (invitationId: string, consentAccepted: boolean): Promise<boolean> => {
      const client = supabaseClient;
      if (!eligible || !client || busyRef.current) return false;

      busyRef.current = true;
      setBusyActionKey(`accept:${invitationId}`);
      setFeedback(null);
      const generation = generationRef.current;

      try {
        await respondFamilyInvitation(client, {
          invitationId,
          decision: 'accept',
          consentAccepted,
        });
        if (generation !== generationRef.current) return false;
        await refreshLists();
        setFeedback({
          tone: 'success',
          message:
            'You joined the Family group. One-way location sharing to the organizer is now active.',
        });
        return true;
      } catch (err) {
        if (generation === generationRef.current) {
          setFeedback({ tone: 'error', message: toUserFacingFamilyError(err) });
        }
        return false;
      } finally {
        busyRef.current = false;
        if (generation === generationRef.current) {
          setBusyActionKey(null);
        }
      }
    },
    [eligible, refreshLists]
  );

  const declineInvite = useCallback(
    async (invitationId: string): Promise<boolean> => {
      const client = supabaseClient;
      if (!eligible || !client || busyRef.current) return false;

      busyRef.current = true;
      setBusyActionKey(`decline:${invitationId}`);
      setFeedback(null);
      const generation = generationRef.current;

      try {
        await respondFamilyInvitation(client, {
          invitationId,
          decision: 'decline',
        });
        if (generation !== generationRef.current) return false;
        await refreshLists();
        setFeedback({ tone: 'success', message: 'Family invitation declined.' });
        return true;
      } catch (err) {
        if (generation === generationRef.current) {
          setFeedback({ tone: 'error', message: toUserFacingFamilyError(err) });
        }
        return false;
      } finally {
        busyRef.current = false;
        if (generation === generationRef.current) {
          setBusyActionKey(null);
        }
      }
    },
    [eligible, refreshLists]
  );

  const removeOrLeaveMember = useCallback(
    async (membershipId: string, mode: 'remove' | 'leave'): Promise<boolean> => {
      const client = supabaseClient;
      if (!eligible || !client || busyRef.current) return false;

      busyRef.current = true;
      setBusyActionKey(`member:${membershipId}`);
      setFeedback(null);
      const generation = generationRef.current;

      try {
        await removeFamilyMember(client, membershipId);
        if (generation !== generationRef.current) return false;
        await refreshLists();
        setFeedback({
          tone: 'success',
          message:
            mode === 'leave'
              ? 'You left this Family group and stopped sharing your Family location.'
              : 'Family member removed and live location access revoked.',
        });
        return true;
      } catch (err) {
        if (generation === generationRef.current) {
          setFeedback({ tone: 'error', message: toUserFacingFamilyError(err) });
        }
        return false;
      } finally {
        busyRef.current = false;
        if (generation === generationRef.current) {
          setBusyActionKey(null);
        }
      }
    },
    [eligible, refreshLists]
  );

  const setMemberLocationPaused = useCallback(
    async (membershipId: string, paused: boolean): Promise<boolean> => {
      const client = supabaseClient;
      if (!eligible || !client || busyRef.current) return false;

      busyRef.current = true;
      setBusyActionKey(`pause:${membershipId}`);
      setFeedback(null);
      const generation = generationRef.current;

      const targetMembership = memberships.find((item) => item.membershipId === membershipId) ?? null;
      const memberLabel =
        targetMembership?.peerDisplayName?.trim() ||
        (targetMembership ? `@${targetMembership.peerUsername}` : 'this Family member');

      try {
        const result = await setFamilyMemberLocationPaused(client, membershipId, paused);
        if (generation !== generationRef.current) return false;

        setMemberships((prev) =>
          prev.map((item) =>
            item.membershipId === membershipId
              ? {
                  ...item,
                  isLocationPaused: result.isLocationPaused,
                  locationPausedAt: result.locationPausedAt,
                  locationResumedAt: result.locationResumedAt,
                }
              : item
          )
        );

        if (targetMembership && targetMembership.peerUserId === viewedMemberUserId) {
          setSnapshot((prev) =>
            prev
              ? {
                  ...prev,
                  latitude: null,
                  longitude: null,
                  accuracyMeters: null,
                  heading: null,
                  speedMetersPerSecond: null,
                  capturedAt: null,
                  updatedAt: null,
                  isLocationPaused: result.isLocationPaused,
                  locationPausedAt: result.locationPausedAt,
                  locationResumedAt: result.locationResumedAt,
                }
              : null
          );
          setFetchedAtClientMs(null);
          setSnapshotError(null);
        }

        await refreshLists().catch(() => undefined);
        if (targetMembership && targetMembership.peerUserId === viewedMemberUserId) {
          void fetchViewedLocationOnce().catch(() => undefined);
        }

        setFeedback({
          tone: 'success',
          message: paused
            ? `Family location updates paused for ${memberLabel}.`
            : `Family location updates resumed for ${memberLabel}. Waiting for a fresh location update.`,
        });
        return true;
      } catch (err) {
        if (generation === generationRef.current) {
          setFeedback({ tone: 'error', message: toUserFacingFamilyError(err) });
        }
        return false;
      } finally {
        busyRef.current = false;
        if (generation === generationRef.current) {
          setBusyActionKey(null);
        }
      }
    },
    [eligible, fetchViewedLocationOnce, memberships, refreshLists, viewedMemberUserId]
  );

  const reconcile = useCallback(() => {
    if (!eligible || !supabaseClient || !activeUserId) return;
    void refreshLists().catch(() => undefined);
    if (viewedMemberUserId) {
      void fetchViewedLocationOnce().catch(() => undefined);
    }
  }, [activeUserId, eligible, fetchViewedLocationOnce, refreshLists, viewedMemberUserId]);

  const openFamilyMap = useCallback((memberUserId: string) => {
    setViewedMemberUserId(memberUserId);
  }, []);

  const closeFamilyMap = useCallback(() => {
    setViewedMemberUserId(null);
  }, []);

  const clearSearch = useCallback(() => {
    searchGenerationRef.current += 1;
    setSearchResult(null);
    setLastSearchedUsername('');
    setSearchError(null);
    setIsSearching(false);
  }, []);

  const clearFeedback = useCallback(() => {
    setFeedback(null);
  }, []);

  return {
    canUseFamily: eligible,
    group,
    invitations,
    incomingInvitations,
    outgoingInvitations,
    memberships,
    parentMemberships,
    kidMemberships,
    familyPeerLookup,
    familyPeerIds,
    hasActiveOutgoingFamilyShare,
    isLoadingLists,
    hasLoadedLists,
    searchResult,
    lastSearchedUsername,
    isSearching,
    searchError,
    busyActionKey,
    feedback,
    isPublishing,
    publisherGpsStage,
    permissionStatus,
    lastPublishedAt,
    publisherError,
    publisherRetrying,
    viewer: {
      viewedMemberUserId,
      viewedMember,
      snapshot,
      classification,
      isLoading: isLoadingSnapshot,
      error: snapshotError,
      isViewerOnline,
      viewerLocalPosition,
    },
    createOrRenameGroup,
    searchCandidate,
    clearSearch,
    sendInvite,
    cancelInvite,
    acceptInviteWithConsent,
    declineInvite,
    removeOrLeaveMember,
    setMemberLocationPaused,
    openFamilyMap,
    closeFamilyMap,
    refreshViewedMemberLocation: fetchViewedLocationOnce,
    reconcile,
    clearFeedback,
  };
}
