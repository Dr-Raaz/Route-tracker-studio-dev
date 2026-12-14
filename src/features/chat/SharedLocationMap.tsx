import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ArrowLeft, Crosshair, Loader2, MapPin, WifiOff, Route, MessageCircle, Send, X, Pause, Play, RefreshCw } from 'lucide-react';
import { MESSAGE_MAX_LENGTH, type ChatMessage } from '../../services/chat/chatService';
import {
  Map as MapLibreMap,
  Marker,
  setWorkerUrl,
  type GeoJSONSource,
  type LngLatBoundsLike,
} from 'maplibre-gl';
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import type { ThemeMode } from '../../types/settings';
import type { GpsPermissionStatus } from '../../types/gps';
import type { LiveLocation, LocationShareSession } from '../../services/locationSharing/locationSharingService';
import {
  formatExactTimestamp,
  formatRelativeAgeLabel,
  type FamilyLocationClassification,
} from '../../services/family/familyLogic';
import {
  deriveSharedLocationOverlayNotice,
  INITIAL_SHARED_LOCATION_DIAGNOSTICS,
  type SharedLocationDiagnostics,
} from '../../hooks/sharedLocationLogic';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import {
  formatLocationFreshnessLabel,
  getLocationFreshnessRefreshDelayMs,
  type LocationFreshnessOptions,
} from './sharedLocationFreshness';
import {
  computeOverlappingMarkerOffsets,
  computeSharedMapBounds,
  decideSharedMapAutoFit,
  distanceBetweenCoordsMeters,
  isValidCoordinatePair,
  hasSharedMarkerOffsetChanged,
} from './sharedLocationMapHelpers';
import {
  SharedMarkerMotionCoordinator,
  type KeyedSmoothMarkerTarget,
  type SmoothMarkerFrame,
} from '../../utils/markerMotion';
import {
  clearFamilyMarkerSource,
  ensureFamilyLabelBadgeImages,
  FAMILY_MARKERS_SOURCE_ID,
  installFamilyMarkerLayers,
  reconcileFamilyMarkerSource,
  resolveFamilyMarkerDescriptors,
} from './familyMapMarkers';
import {
  ACCURACY_FILL_PAINT,
  ACCURACY_STROKE_PAINT,
  DEFAULT_ACCURACY_STALE_AGE_MS,
  reconcileAccuracyCircleSource,
  resolveSharedParticipantAccuracyCircles,
  type SharedAccuracyParticipantInput,
} from '../map/accuracyVisualization';

setWorkerUrl(maplibreWorkerUrl);

export interface SharedLocationMapFamilyMode {
  membershipId?: string;
  peerUserId: string;
  peerUsername: string;
  peerDisplayName: string | null;
  groupName: string;
  classification: FamilyLocationClassification;
  isRefreshing: boolean;
  isLocationPaused?: boolean;
  isTogglingPause?: boolean;
  onRefresh: () => void;
  onTogglePause?: (paused: boolean) => Promise<boolean> | void;
  normalLocationShare?: {
    session: LocationShareSession;
    isEnding: boolean;
    onEnd: (sessionId: string) => Promise<unknown>;
  };
}

export interface SharedLocationMapProps {
  theme: ThemeMode;
  currentUserId: string;
  session?: LocationShareSession;
  familyMode?: SharedLocationMapFamilyMode;
  locations: readonly LiveLocation[];
  isLoading: boolean;
  isPublishing: boolean;
  permissionStatus?: GpsPermissionStatus;
  error: string | null;
  diagnostics?: SharedLocationDiagnostics;
  isEnding?: boolean;
  onEndLocationShare?: (sessionId: string) => Promise<unknown>;
  pauseStates?: Record<string, boolean>;
  isOwnLocationPaused?: boolean;
  onSetLocationPaused?: (paused: boolean) => Promise<boolean>;
  messages?: readonly ChatMessage[];
  isSending?: boolean;
  onSendMessage?: (body: string, replyToMessageId?: string | null) => Promise<boolean>;
  onDeleteMessage?: (messageId: string, forBoth: boolean) => Promise<boolean>;
  currentConversationId: string;
  onBack: () => void;
  renderChatContent?: (onClose: () => void) => ReactNode;
  onChatPopupOpenChange?: (open: boolean) => void;
}



function LocationFreshnessText({
  capturedAt,
  pausedText,
  fallbackText,
  freshnessOptions,
  className,
}: {
  capturedAt: string | undefined;
  pausedText?: string;
  fallbackText: string;
  freshnessOptions?: LocationFreshnessOptions;
  className: string;
}) {
  const [, setTick] = useState(0);

  useEffect(() => {
    if (pausedText || !capturedAt) return;
    let timerId: number | null = null;
    let active = true;

    const scheduleNext = () => {
      if (!active) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      const delayMs = getLocationFreshnessRefreshDelayMs(capturedAt, Date.now());
      if (delayMs === null) return;
      timerId = window.setTimeout(() => {
        if (!active) return;
        setTick((value) => (value + 1) & 0x7fffffff);
        scheduleNext();
      }, delayMs);
    };

    const handleVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        if (timerId !== null) {
          window.clearTimeout(timerId);
          timerId = null;
        }
        setTick((value) => (value + 1) & 0x7fffffff);
        scheduleNext();
      } else if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }
    };

    scheduleNext();
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }

    return () => {
      active = false;
      if (timerId !== null) window.clearTimeout(timerId);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
    };
  }, [capturedAt, pausedText]);

  const text = pausedText
    ? pausedText
    : capturedAt
      ? formatLocationFreshnessLabel(capturedAt, Date.now(), freshnessOptions)
      : fallbackText;

  return <p className={className}>{text}</p>;
}

export function SharedLocationMap({
  theme,
  currentUserId,
  session,
  familyMode,
  locations,
  isLoading,
  isPublishing,
  permissionStatus = 'unknown',
  error,
  diagnostics = INITIAL_SHARED_LOCATION_DIAGNOSTICS,
  isEnding = false,
  onEndLocationShare,
  pauseStates = {},
  isOwnLocationPaused = false,
  onSetLocationPaused,
  messages = [],
  isSending = false,
  onSendMessage,
  onDeleteMessage,
  currentConversationId,
  onBack,
  renderChatContent,
  onChatPopupOpenChange,
}: SharedLocationMapProps) {
  const isFamilyMode = Boolean(familyMode);
  const isFamilyModeRef = useRef(isFamilyMode);
  isFamilyModeRef.current = isFamilyMode;
  const familyModeRef = useRef(familyMode);
  familyModeRef.current = familyMode;
  const currentUserIdRef = useRef(currentUserId);
  currentUserIdRef.current = currentUserId;
  const mapElementRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const markersRef = useRef<Map<string, Marker>>(new Map());
  const markerHeadingElsRef = useRef<Map<string, HTMLElement>>(new Map());
  const motionCoordinatorRef = useRef<SharedMarkerMotionCoordinator>(new SharedMarkerMotionCoordinator());
  const markerRafIdRef = useRef<number | null>(null);
  const latestTargetsRef = useRef<KeyedSmoothMarkerTarget[]>([]);
  const latestValidLocationsRef = useRef<LiveLocation[]>([]);
  const latestFamilyFramesRef = useRef<Map<string, SmoothMarkerFrame>>(new Map());
  const lastFamilyMarkersRenderKeyRef = useRef<string>('empty');
  const latestAccuracyParticipantsRef = useRef<SharedAccuracyParticipantInput[]>([]);
  const lastAccuracyRenderKeyRef = useRef<string>('');
  const accuracyExpiryTimerRef = useRef<number | null>(null);
  const autoFitCountRef = useRef(0);
  const userInteractedRef = useRef(false);
  const [tilesUnavailable, setTilesUnavailable] = useState(false);
  const [isOffline, setIsOffline] = useState(() =>
    typeof navigator !== 'undefined' ? !navigator.onLine : false
  );
  const [showRoute, setShowRoute] = useState(false);
  const [routeLoading, setRouteLoading] = useState(false);
  const [routeError, setRouteError] = useState<string | null>(null);
  const [routeSummary, setRouteSummary] = useState<string | null>(null);
  const [chatOpen, setChatOpen] = useState(false);
  const [unreadChatCount, setUnreadChatCount] = useState(0);
  const [chatDraft, setChatDraft] = useState('');
  const [replyTarget, setReplyTarget] = useState<ChatMessage | null>(null);
  const [, setActiveMessageId] = useState<string | null>(null);
  const [, setSwipeDrag] = useState<{ messageId: string; offsetX: number } | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<
    | { kind: 'end_sharing' }
    | { kind: 'family_pause'; peerLabel: string }
    | { kind: 'family_end_normal_share'; sessionId: string; peerLabel: string }
    | { kind: 'delete_message'; messageId: string; forBoth: boolean }
    | null
  >(null);
  const routeRequestRef = useRef<AbortController | null>(null);
  const roadRouteCoordsRef = useRef<[number, number][] | null>(null);
  const lastRouteRequestRef = useRef<{ ownLat: number; ownLng: number; peerLat: number; peerLng: number; at: number } | null>(null);
  const chatListRef = useRef<HTMLDivElement | null>(null);
  const hasSeededChatMessagesRef = useRef(false);
  const seenChatMessageIdsRef = useRef(new Set<string>());

  const syncFamilyLocationMarkers = (frames?: ReadonlyMap<string, SmoothMarkerFrame>) => {
    const map = mapRef.current;
    if (!map) return;

    const activeFamilyMode = familyModeRef.current;
    if (!activeFamilyMode) {
      if (lastFamilyMarkersRenderKeyRef.current !== 'empty') {
        clearFamilyMarkerSource(map);
        lastFamilyMarkersRenderKeyRef.current = 'empty';
      }
      return;
    }

    let source = map.getSource(FAMILY_MARKERS_SOURCE_ID) as GeoJSONSource | undefined;
    if (!source) {
      if (!map.isStyleLoaded()) return;
      installFamilyMarkerLayers(map);
      lastFamilyMarkersRenderKeyRef.current = 'empty';
      source = map.getSource(FAMILY_MARKERS_SOURCE_ID) as GeoJSONSource | undefined;
      if (!source) return;
    }

    const resolvedFrames = frames ?? latestFamilyFramesRef.current;
    const peerLabel =
      activeFamilyMode.peerDisplayName || `@${activeFamilyMode.peerUsername || 'member'}`;
    const isPeerPaused = Boolean(
      activeFamilyMode.isLocationPaused ?? activeFamilyMode.classification.status === 'paused'
    );
    const descriptors = resolveFamilyMarkerDescriptors({
      locations: latestValidLocationsRef.current,
      frames: resolvedFrames,
      currentUserId: currentUserIdRef.current,
      peerUserId: activeFamilyMode.peerUserId,
      peerLabel,
      isPeerPaused,
    });
    ensureFamilyLabelBadgeImages(map, descriptors);
    const { nextRenderKey } = reconcileFamilyMarkerSource({
      source,
      previousRenderKey: lastFamilyMarkersRenderKeyRef.current,
      descriptors,
    });
    lastFamilyMarkersRenderKeyRef.current = nextRenderKey;
  };

  const syncSharedAccuracyCircles = () => {
    const map = mapRef.current;
    if (!map) return;
    const accSrc = map.getSource('shared-accuracy-circles') as GeoJSONSource | undefined;
    if (!accSrc) return;

    const specs = resolveSharedParticipantAccuracyCircles({
      participants: latestAccuracyParticipantsRef.current,
      nowMs: Date.now(),
    });
    const { nextRenderKey } = reconcileAccuracyCircleSource({
      source: accSrc,
      previousRenderKey: lastAccuracyRenderKeyRef.current,
      specs,
    });
    lastAccuracyRenderKeyRef.current = nextRenderKey;
  };

  useEffect(() => {
    setPendingConfirm(null);
    autoFitCountRef.current = 0;
    userInteractedRef.current = false;
    roadRouteCoordsRef.current = null;
    if (markerRafIdRef.current !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(markerRafIdRef.current);
      markerRafIdRef.current = null;
    }
    if (accuracyExpiryTimerRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(accuracyExpiryTimerRef.current);
      accuracyExpiryTimerRef.current = null;
    }
    motionCoordinatorRef.current.resetAll();
    latestValidLocationsRef.current = [];
    latestFamilyFramesRef.current = new Map();
    lastFamilyMarkersRenderKeyRef.current = 'empty';
    latestAccuracyParticipantsRef.current = [];
    const map = mapRef.current;
    if (map) {
      clearFamilyMarkerSource(map);
      const accSrc = map.getSource('shared-accuracy-circles') as GeoJSONSource | undefined;
      const { nextRenderKey } = reconcileAccuracyCircleSource({
        source: accSrc,
        previousRenderKey: lastAccuracyRenderKeyRef.current,
        specs: [],
      });
      lastAccuracyRenderKeyRef.current = nextRenderKey;
    } else {
      lastAccuracyRenderKeyRef.current = 'empty';
    }
  }, [session?.sessionId, familyMode?.peerUserId]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleOnline = () => {
      setIsOffline(false);
      setTilesUnavailable(false);
    };
    const handleOffline = () => {
      setIsOffline(true);
    };
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);
  const conversationMessages = useMemo(
    () => messages
      .filter((message) => message.conversationId === currentConversationId)
      .slice()
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)),
    [messages, currentConversationId]
  );

  useEffect(() => {
    if (!hasSeededChatMessagesRef.current) {
      conversationMessages.forEach((message) => seenChatMessageIdsRef.current.add(message.id));
      hasSeededChatMessagesRef.current = true;
      return;
    }

    const incomingMessages = conversationMessages.filter(
      (message) => message.senderId !== currentUserId && !seenChatMessageIdsRef.current.has(message.id)
    );
    conversationMessages.forEach((message) => seenChatMessageIdsRef.current.add(message.id));

    if (chatOpen) {
      setUnreadChatCount(0);
    } else if (incomingMessages.length > 0) {
      setUnreadChatCount((count) => count + incomingMessages.length);
    }
  }, [conversationMessages, chatOpen, currentUserId]);

  useEffect(() => {
    if (!chatOpen || !chatListRef.current) return;
    chatListRef.current.scrollTo({ top: chatListRef.current.scrollHeight, behavior: 'smooth' });
  }, [chatOpen, conversationMessages.length]);

  useEffect(() => {
    onChatPopupOpenChange?.(chatOpen);
  }, [chatOpen, onChatPopupOpenChange]);

  useEffect(() => () => {
    onChatPopupOpenChange?.(false);
  }, [onChatPopupOpenChange]);

  const openMapChat = () => {
    conversationMessages.forEach((message) => seenChatMessageIdsRef.current.add(message.id));
    setUnreadChatCount(0);
    setChatOpen(true);
  };

  useEffect(() => {
    const container = mapElementRef.current;
    if (!container) return;
    const map = new MapLibreMap({
      container,
      center: [0, 20],
      zoom: 2,
      attributionControl: { compact: true },
      style: {
        version: 8,
        sources: {
          osm: {
            type: 'raster',
            tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
            tileSize: 256,
            attribution: '© OpenStreetMap contributors',
          },
        },
        layers: [{
          id: 'osm-base',
          type: 'raster',
          source: 'osm',
          paint: theme === 'dark'
            ? { 'raster-brightness-min': 0.02, 'raster-brightness-max': 0.34, 'raster-contrast': 0.35, 'raster-saturation': -0.65 }
            : { 'raster-brightness-min': 0, 'raster-brightness-max': 1, 'raster-contrast': 0, 'raster-saturation': 0 },
        }],
      },
    });
    mapRef.current = map;
    (container as HTMLDivElement & { __maplibreMap?: MapLibreMap }).__maplibreMap = map;
    map.once('load', () => {
      map.resize();
    });
    map.on('dragstart', () => {
      userInteractedRef.current = true;
    });
    map.on('zoomstart', (event) => {
      if ((event as { originalEvent?: unknown }).originalEvent) {
        userInteractedRef.current = true;
      }
    });
    map.on('error', (event) => {
      if ((event as { sourceId?: string }).sourceId === 'osm') setTilesUnavailable(true);
    });
    map.on('sourcedata', (event) => {
      if (event.sourceId === 'osm' && event.isSourceLoaded) setTilesUnavailable(false);
    });

    const rafId = window.requestAnimationFrame(() => {
      map.resize();
    });
    const resizeObserver =
      typeof ResizeObserver === 'function'
        ? new ResizeObserver(() => {
            map.resize();
          })
        : null;
    resizeObserver?.observe(container);

    return () => {
      if (markerRafIdRef.current !== null && typeof window !== 'undefined') {
        window.cancelAnimationFrame(markerRafIdRef.current);
        markerRafIdRef.current = null;
      }
      if (accuracyExpiryTimerRef.current !== null && typeof window !== 'undefined') {
        window.clearTimeout(accuracyExpiryTimerRef.current);
        accuracyExpiryTimerRef.current = null;
      }
      motionCoordinatorRef.current.resetAll();
      latestValidLocationsRef.current = [];
      latestFamilyFramesRef.current = new Map();
      lastFamilyMarkersRenderKeyRef.current = 'empty';
      markerHeadingElsRef.current.clear();
      window.cancelAnimationFrame(rafId);
      resizeObserver?.disconnect();
      markersRef.current.forEach((marker) => marker.remove());
      markersRef.current.clear();
      delete (container as HTMLDivElement & { __maplibreMap?: MapLibreMap }).__maplibreMap;
      map.remove();
      mapRef.current = null;
    };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const applyTheme = () => {
      if (!map.getLayer('osm-base')) return;
      map.setPaintProperty('osm-base', 'raster-brightness-min', theme === 'dark' ? 0.02 : 0);
      map.setPaintProperty('osm-base', 'raster-brightness-max', theme === 'dark' ? 0.34 : 1);
      map.setPaintProperty('osm-base', 'raster-contrast', theme === 'dark' ? 0.35 : 0);
      map.setPaintProperty('osm-base', 'raster-saturation', theme === 'dark' ? -0.65 : 0);
    };
    if (map.isStyleLoaded()) applyTheme();
    else map.once('load', applyTheme);
  }, [theme]);

  const applySharedMarkerFrames = (frames: Map<string, SmoothMarkerFrame>) => {
    if (isFamilyModeRef.current) {
      latestFamilyFramesRef.current = new Map(frames);
      syncFamilyLocationMarkers(frames);
      return;
    }

    frames.forEach((frame, userId) => {
      const marker = markersRef.current.get(userId);
      if (marker) {
        const current = marker.getLngLat();
        if (current.lat !== frame.latitude || current.lng !== frame.longitude) {
          marker.setLngLat([frame.longitude, frame.latitude]);
        }
      }
      const headingEl = markerHeadingElsRef.current.get(userId);
      if (headingEl) {
        if (frame.hasHeading && frame.headingDegrees !== null) {
          headingEl.style.opacity = '1';
          headingEl.style.transform = `rotate(${frame.headingDegrees.toFixed(1)}deg)`;
        } else {
          headingEl.style.opacity = '0';
        }
      }
    });
  };

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const handleVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return;
      if (markerRafIdRef.current !== null && typeof window !== 'undefined') {
        window.cancelAnimationFrame(markerRafIdRef.current);
        markerRafIdRef.current = null;
      }
      const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
      motionCoordinatorRef.current.reconcileOnResume(latestTargetsRef.current, nowMs);
      const { frames } = motionCoordinatorRef.current.stepAll(nowMs);
      applySharedMarkerFrames(frames);
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    const rawValidLocations = locations.filter((location) =>
      isValidCoordinatePair(location.latitude, location.longitude)
    );
    let validLocations = rawValidLocations;

    if (isFamilyMode) {
      if (markersRef.current.size > 0) {
        markersRef.current.forEach((marker) => marker.remove());
        markersRef.current.clear();
        markerHeadingElsRef.current.clear();
      }
      const allowedFamilyIds = new Set<string>();
      if (currentUserId) allowedFamilyIds.add(currentUserId);
      if (familyMode?.peerUserId) allowedFamilyIds.add(familyMode.peerUserId);
      validLocations = rawValidLocations.filter((location) => {
        const keep = allowedFamilyIds.has(location.userId);
        if (!keep) {
          motionCoordinatorRef.current.removeUser(location.userId);
        }
        return keep;
      });
    } else {
      const visibleIds = new Set(validLocations.map((location) => location.userId));
      markersRef.current.forEach((marker, userId) => {
        if (!visibleIds.has(userId)) {
          marker.remove();
          markersRef.current.delete(userId);
          markerHeadingElsRef.current.delete(userId);
          motionCoordinatorRef.current.removeUser(userId);
        }
      });
    }
    latestValidLocationsRef.current = validLocations;

    const accuracyParticipants: SharedAccuracyParticipantInput[] = [];
    const targets: KeyedSmoothMarkerTarget[] = validLocations.map((location) => {
      const parsedCaptured = Date.parse(location.capturedAt);
      const parsedUpdated = Date.parse(location.updatedAt);
      const authoritativeTimestampMs =
        Number.isFinite(parsedCaptured) && parsedCaptured > 0
          ? parsedCaptured
          : Number.isFinite(parsedUpdated) && parsedUpdated > 0
            ? parsedUpdated
            : null;
      const timestampMs = authoritativeTimestampMs ?? Date.now();
      const userPaused = familyMode
        ? location.userId !== currentUserId &&
          Boolean(familyMode.isLocationPaused ?? familyMode.classification.status === 'paused')
        : Boolean(
            (location.userId === currentUserId && isOwnLocationPaused) ||
              (session && pauseStates[`${session.sessionId}:${location.userId}`])
          );
      const participantStatus =
        familyMode && location.userId !== currentUserId
          ? familyMode.classification.status
          : null;
      accuracyParticipants.push({
        userId: location.userId,
        isOwn: location.userId === currentUserId,
        latitude: location.latitude,
        longitude: location.longitude,
        accuracyMeters: location.accuracyMeters,
        timestampMs: authoritativeTimestampMs,
        isPaused: userPaused,
        status: participantStatus,
      });
      return {
        userId: location.userId,
        latitude: location.latitude,
        longitude: location.longitude,
        accuracyMeters: location.accuracyMeters,
        headingDegrees: location.heading,
        speedMps: location.speedMetersPerSecond,
        timestampMs,
        isPaused: userPaused,
      };
    });
    latestTargetsRef.current = targets;
    latestAccuracyParticipantsRef.current = accuracyParticipants;
    syncSharedAccuracyCircles();

    if (accuracyExpiryTimerRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(accuracyExpiryTimerRef.current);
      accuracyExpiryTimerRef.current = null;
    }
    const wallNowMs = Date.now();
    let earliestExpiryDelayMs: number | null = null;
    for (const participant of accuracyParticipants) {
      if (
        !participant.isPaused &&
        typeof participant.timestampMs === 'number' &&
        participant.timestampMs > 0
      ) {
        const delayMs = participant.timestampMs + DEFAULT_ACCURACY_STALE_AGE_MS - wallNowMs;
        if (delayMs > 0 && (earliestExpiryDelayMs === null || delayMs < earliestExpiryDelayMs)) {
          earliestExpiryDelayMs = delayMs;
        }
      }
    }
    if (earliestExpiryDelayMs !== null && typeof window !== 'undefined') {
      accuracyExpiryTimerRef.current = window.setTimeout(() => {
        accuracyExpiryTimerRef.current = null;
        syncSharedAccuracyCircles();
      }, earliestExpiryDelayMs + 50);
    }

    const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    motionCoordinatorRef.current.updateUsers(targets, nowMs);
    const initialStep = motionCoordinatorRef.current.stepAll(nowMs);

    if (!isFamilyMode) {
      const currentOwn = validLocations.find((item) => item.userId === currentUserId);
      const currentPeer = validLocations.find((item) => item.userId !== currentUserId);
      const offsets = computeOverlappingMarkerOffsets(currentOwn, currentPeer);

      validLocations.forEach((location) => {
        const own = location.userId === currentUserId;
        const peerLabel = session?.peerDisplayName || `@${session?.peerUsername ?? 'peer'}`;
        const labelText = own ? 'You' : peerLabel;
        const offset = own ? offsets.own : offsets.peer;
        const frame = initialStep.frames.get(location.userId);
        const initialLng = frame ? frame.longitude : location.longitude;
        const initialLat = frame ? frame.latitude : location.latitude;

        let marker = markersRef.current.get(location.userId);
        if (!marker) {
          const element = document.createElement('div');
          element.className = 'w-6 h-6 flex items-center justify-center pointer-events-none relative';
          element.dataset.testid = own ? 'shared-map-marker-own' : 'shared-map-marker-peer';

          const headingRing = document.createElement('div');
          headingRing.dataset.role = 'marker-heading';
          headingRing.className = 'absolute inset-0 flex items-start justify-center transition-opacity duration-150';
          headingRing.style.opacity = '0';
          const arrow = document.createElement('div');
          arrow.className = `w-0 h-0 -mt-2 border-l-[5px] border-r-[5px] border-b-[8px] border-l-transparent border-r-transparent ${own ? 'border-b-blue-600' : 'border-b-emerald-500'} drop-shadow`;
          headingRing.appendChild(arrow);

          const pin = document.createElement('div');
          pin.className = `w-5 h-5 rounded-full border-[3px] border-white shadow-lg relative z-[1] ${own ? 'bg-blue-600' : 'bg-emerald-500'}`;
          const label = document.createElement('span');
          label.className = 'absolute top-full mt-1 left-1/2 -translate-x-1/2 px-2 py-0.5 rounded-lg text-[11px] font-semibold text-white bg-slate-950/85 whitespace-nowrap shadow-md';
          label.dataset.role = 'marker-label';
          label.textContent = labelText;
          element.append(headingRing, pin, label);
          marker = new Marker({ element, anchor: 'center', offset })
            .setLngLat([initialLng, initialLat])
            .addTo(map);
          marker.getElement().style.zIndex = own ? '2' : '1';
          markersRef.current.set(location.userId, marker);
          markerHeadingElsRef.current.set(location.userId, headingRing);
        } else {
          const labelEl = marker.getElement().querySelector('[data-role="marker-label"]');
          if (labelEl && labelEl.textContent !== labelText) {
            labelEl.textContent = labelText;
          }
          const markerOffset = marker.getOffset();
          if (hasSharedMarkerOffsetChanged(markerOffset, offset)) {
            marker.setOffset(offset);
          }
        }
      });
    }

    applySharedMarkerFrames(initialStep.frames);

    if (initialStep.hasActiveAnimations && markerRafIdRef.current === null && typeof window !== 'undefined') {
      const tick = (frameNow: number) => {
        const nowMs = typeof performance !== 'undefined' ? performance.now() : frameNow;
        const stepped = motionCoordinatorRef.current.stepAll(nowMs);
        applySharedMarkerFrames(stepped.frames);
        if (stepped.hasActiveAnimations) {
          markerRafIdRef.current = window.requestAnimationFrame(tick);
        } else {
          markerRafIdRef.current = null;
        }
      };
      markerRafIdRef.current = window.requestAnimationFrame(tick);
    }

    const autoFit = decideSharedMapAutoFit({
      previousFittedCount: autoFitCountRef.current,
      locations: validLocations,
      userInteracted: userInteractedRef.current,
    });
    autoFitCountRef.current = autoFit.nextFittedCount;
    if (autoFit.decision.kind === 'single') {
      map.easeTo({
        center: autoFit.decision.center,
        zoom: autoFit.decision.zoom,
        duration: 450,
      });
    } else if (autoFit.decision.kind === 'bounds') {
      map.fitBounds(autoFit.decision.bounds, {
        padding: 90,
        maxZoom: 15,
        duration: 500,
      });
    }
  }, [
    currentUserId,
    familyMode?.classification.status,
    familyMode?.isLocationPaused,
    familyMode?.peerDisplayName,
    familyMode?.peerUserId,
    familyMode?.peerUsername,
    isFamilyMode,
    isOwnLocationPaused,
    locations,
    pauseStates,
    session?.peerDisplayName,
    session?.peerUsername,
    session?.sessionId,
  ]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const installSharedOverlays = () => {
      if (!map.getSource('shared-accuracy-circles')) {
        map.addSource('shared-accuracy-circles', {
          type: 'geojson',
          data: { type: 'FeatureCollection', features: [] },
        });
        map.addLayer({
          id: 'shared-accuracy-fill',
          type: 'fill',
          source: 'shared-accuracy-circles',
          paint: ACCURACY_FILL_PAINT,
        });
        map.addLayer({
          id: 'shared-accuracy-stroke',
          type: 'line',
          source: 'shared-accuracy-circles',
          paint: ACCURACY_STROKE_PAINT,
        });
        lastAccuracyRenderKeyRef.current = 'empty';
      }
      if (!map.getSource('shared-road-route')) {
        map.addSource('shared-road-route', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
        map.addLayer({ id: 'shared-road-route-casing', type: 'line', source: 'shared-road-route', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#ffffff', 'line-width': 8, 'line-opacity': 0.85 } });
        map.addLayer({ id: 'shared-road-route-line', type: 'line', source: 'shared-road-route', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#2563eb', 'line-width': 5 } });
      }
      if (isFamilyModeRef.current) {
        installFamilyMarkerLayers(map);
        lastFamilyMarkersRenderKeyRef.current = 'empty';
      }
      syncSharedAccuracyCircles();
      syncFamilyLocationMarkers();
    };
    if (map.isStyleLoaded()) {
      installSharedOverlays();
    } else {
      map.once('style.load', installSharedOverlays);
      map.once('load', installSharedOverlays);
    }
    return () => {
      map.off('style.load', installSharedOverlays);
      map.off('load', installSharedOverlays);
    };
  }, []);

  const ownLocation = locations.find((item) => item.userId === currentUserId);
  const peerLocation = locations.find((item) => item.userId !== currentUserId);

  const latestLocationsRef = useRef<{ own: LiveLocation | undefined; peer: LiveLocation | undefined }>({ own: ownLocation, peer: peerLocation });
  latestLocationsRef.current = { own: ownLocation, peer: peerLocation };
  const hasBothLocations = Boolean(ownLocation && peerLocation);

  useEffect(() => {
    if (!showRoute || !hasBothLocations) {
      routeRequestRef.current?.abort();
      lastRouteRequestRef.current = null;
      roadRouteCoordsRef.current = null;
      const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
      motionCoordinatorRef.current.setRoadRouteCoordinates(null, nowMs);
      setRouteLoading(false);
      setRouteSummary(null);
      setRouteError(null);
      const source = mapRef.current?.getSource('shared-road-route') as import('maplibre-gl').GeoJSONSource | undefined;
      source?.setData({ type: 'FeatureCollection', features: [] });
      return;
    }

    let active = true;
    const requestRoute = async () => {
      const latest = latestLocationsRef.current;
      if (!latest.own || !latest.peer) return;
      const previous = lastRouteRequestRef.current;
      if (previous &&
        distanceBetweenCoordsMeters(previous.ownLat, previous.ownLng, latest.own.latitude, latest.own.longitude) < 75 &&
        distanceBetweenCoordsMeters(previous.peerLat, previous.peerLng, latest.peer.latitude, latest.peer.longitude) < 75) return;

      routeRequestRef.current?.abort();
      const controller = new AbortController();
      routeRequestRef.current = controller;
      lastRouteRequestRef.current = {
        ownLat: latest.own.latitude, ownLng: latest.own.longitude,
        peerLat: latest.peer.latitude, peerLng: latest.peer.longitude, at: Date.now(),
      };
      setRouteLoading(true);
      setRouteError(null);
      const coordinates = `${latest.own.longitude},${latest.own.latitude};${latest.peer.longitude},${latest.peer.latitude}`;
      try {
        const response = await fetch(`https://router.project-osrm.org/route/v1/driving/${coordinates}?overview=full&geometries=geojson&alternatives=true&steps=false`, { signal: controller.signal });
        if (!response.ok) throw new Error('Road routing service is unavailable.');
        const data = await response.json() as { code: string; routes?: Array<{ distance: number; geometry: { type: 'LineString'; coordinates: [number, number][] } }> };
        if (!active || controller.signal.aborted) return;
        if (data.code !== 'Ok' || !data.routes?.length) throw new Error('No drivable road route was found between these locations.');
        const route = [...data.routes].sort((a, b) => a.distance - b.distance)[0];
        roadRouteCoordsRef.current = route.geometry.coordinates;
        const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
        motionCoordinatorRef.current.setRoadRouteCoordinates(route.geometry.coordinates, nowMs);
        const map = mapRef.current;
        const applyRoute = () => {
          const source = map?.getSource('shared-road-route') as import('maplibre-gl').GeoJSONSource | undefined;
          source?.setData({ type: 'Feature', properties: {}, geometry: route.geometry });
        };
        if (map?.isStyleLoaded() && map.getSource('shared-road-route')) applyRoute();
        else map?.once('load', () => { if (active && !controller.signal.aborted) applyRoute(); });
        setRouteSummary(`${(route.distance / 1000).toFixed(1)} km road route`);
        const bounds: LngLatBoundsLike = [
          [Math.min(...route.geometry.coordinates.map((point) => point[0])), Math.min(...route.geometry.coordinates.map((point) => point[1]))],
          [Math.max(...route.geometry.coordinates.map((point) => point[0])), Math.max(...route.geometry.coordinates.map((point) => point[1]))],
        ];
        mapRef.current?.fitBounds(bounds, { padding: 110, maxZoom: 15, duration: 450 });
      } catch (err) {
        if (active && !controller.signal.aborted) {
          roadRouteCoordsRef.current = null;
          const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
          motionCoordinatorRef.current.setRoadRouteCoordinates(null, nowMs);
          setRouteError(err instanceof Error ? err.message : 'Could not calculate a road route.');
        }
      } finally {
        if (active && !controller.signal.aborted) setRouteLoading(false);
      }
    };

    void requestRoute();
    const intervalId = window.setInterval(() => void requestRoute(), 15000);
    return () => {
      active = false;
      window.clearInterval(intervalId);
      routeRequestRef.current?.abort();
    };
  }, [showRoute, hasBothLocations]);

  const fitAll = () => {
    const map = mapRef.current;
    if (!map) return;
    userInteractedRef.current = false;
    const fitDecision = computeSharedMapBounds(locations);
    if (fitDecision.kind === 'single') {
      map.easeTo({ center: fitDecision.center, zoom: fitDecision.zoom, duration: 400 });
    } else if (fitDecision.kind === 'bounds') {
      map.fitBounds(fitDecision.bounds, { padding: 90, maxZoom: 15, duration: 450 });
    }
  };

  const peerName = familyMode
    ? familyMode.peerDisplayName || `@${familyMode.peerUsername}`
    : session?.peerDisplayName || `@${session?.peerUsername ?? 'friend'}`;

  const submitChat = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const body = chatDraft.trim();
    if (!body || body.length > MESSAGE_MAX_LENGTH || !onSendMessage || isSending) return;
    const ok = await onSendMessage(body, replyTarget?.id ?? null);
    if (ok) { setChatDraft(''); setReplyTarget(null); }
  };

  return (
    <section
      className="w3d-screen fixed inset-0 z-[120] bg-slate-100 dark:bg-slate-950 flex flex-col"
      data-testid={familyMode ? 'family-live-map' : 'shared-location-map'}
    >
      <div aria-hidden="true" className="w3d-mobile-fade pointer-events-none absolute top-0 left-0 right-0 z-30 h-[10mm] min-h-[10mm] bg-[linear-gradient(to_bottom,rgba(51,65,85,0.35)_0%,rgba(51,65,85,0.35)_50%,transparent_100%)] dark:bg-[linear-gradient(to_bottom,rgba(30,41,59,0.45)_0%,rgba(30,41,59,0.45)_50%,transparent_100%)] backdrop-blur-xl shadow-[0_3px_14px_rgba(15,23,42,0.08)]" />
      <header className="relative z-20 shrink-0 px-3 pt-[calc(10mm+8px)] pb-2 flex items-center gap-2">
        <button type="button" onClick={onBack} aria-label={familyMode ? 'Back' : 'Back to conversation'} className="w3d-btn-pill w-11 h-11 rounded-full border border-white/70 dark:border-white/10 bg-white/76 dark:bg-slate-900/76 backdrop-blur-2xl shadow-[0_6px_20px_rgba(15,23,42,0.10)] flex items-center justify-center text-slate-600 dark:text-slate-300 hover:bg-white/90 dark:hover:bg-slate-800 active:scale-95 transition-all shrink-0" data-testid="shared-map-back-btn">
          <ArrowLeft className="w-5 h-5" />
        </button>
        <div className="w3d-card-pill min-w-0 min-h-[46px] flex-1 px-3.5 rounded-full border border-white/70 dark:border-white/10 bg-white/76 dark:bg-slate-900/76 backdrop-blur-2xl shadow-[0_6px_20px_rgba(15,23,42,0.10)] flex flex-col justify-center">
          <h2 className="text-[13px] font-semibold text-slate-900 dark:text-white leading-tight">
            {familyMode ? 'Family live map' : 'Shared live map'}
          </h2>
          <p className="w3d-muted text-[10px] text-slate-500 dark:text-slate-400 truncate">
            {familyMode ? `Viewing ${peerName} · ${familyMode.groupName}` : `You and ${peerName}`}
          </p>
        </div>
        {familyMode ? (
          <button
            type="button"
            disabled={familyMode.isRefreshing}
            onClick={familyMode.onRefresh}
            className="w3d-btn-secondary shrink-0 min-h-[42px] px-3.5 rounded-full bg-white/85 dark:bg-slate-900/85 border border-white/70 dark:border-white/10 shadow-[0_6px_20px_rgba(15,23,42,0.10)] text-slate-800 dark:text-slate-100 hover:bg-white dark:hover:bg-slate-800 active:scale-[0.97] disabled:opacity-60 transition-all inline-flex items-center justify-center gap-1.5"
            aria-label="Refresh Family location"
            data-testid="family-map-refresh-btn"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${familyMode.isRefreshing ? 'animate-spin' : ''}`} />
            <span className="text-[11px] font-semibold whitespace-nowrap">
              {familyMode.isRefreshing ? 'Refreshing…' : 'Refresh'}
            </span>
          </button>
        ) : (
          <button
            type="button"
            disabled={isEnding || !onEndLocationShare}
            onClick={() => {
              if (!onEndLocationShare || isEnding) return;
              setPendingConfirm({ kind: 'end_sharing' });
            }}
            className="w3d-btn-danger-soft shrink-0 min-h-[42px] px-3.5 rounded-full bg-gradient-to-br from-rose-100/90 via-rose-200/65 to-white/35 dark:from-rose-500/30 dark:via-rose-600/20 dark:to-white/5 backdrop-blur-2xl border border-rose-300/75 dark:border-rose-300/30 shadow-[0_8px_24px_rgba(225,29,72,0.18),inset_0_1px_0_rgba(255,255,255,0.8)] text-rose-800 dark:text-rose-100 hover:from-rose-200/95 hover:via-rose-300/70 active:scale-[0.97] disabled:opacity-60 disabled:cursor-not-allowed transition-all inline-flex items-center justify-center gap-1.5"
            aria-label="End location sharing"
            data-testid="end-location-sharing-btn"
          >
            {isEnding ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <MapPin className="w-3.5 h-3.5" />}
            <span className="text-[11px] font-semibold whitespace-nowrap">{isEnding ? 'Ending…' : 'End sharing'}</span>
          </button>
        )}
      </header>

      <div className="w3d-map-well relative flex-1 min-h-0 overflow-hidden bg-slate-100 dark:bg-slate-900">
        <div
          aria-hidden="true"
          className="absolute inset-0 pointer-events-none opacity-40 dark:opacity-20 bg-[linear-gradient(to_right,rgba(148,163,184,0.22)_1px,transparent_1px),linear-gradient(to_bottom,rgba(148,163,184,0.22)_1px,transparent_1px)] bg-[length:36px_36px]"
        />
        <div className="absolute inset-0">
          <div ref={mapElementRef} className="w-full h-full" />
        </div>
        {((!familyMode && (permissionStatus === 'denied' || diagnostics.gpsStage === 'permission_denied' || diagnostics.gpsStage === 'location_services_disabled' || permissionStatus === 'approximate')) || isOffline || tilesUnavailable) && (
          <div className="absolute top-3 left-3 right-16 z-10 space-y-2 pointer-events-none">
            {!familyMode && (permissionStatus === 'denied' || diagnostics.gpsStage === 'permission_denied') && (
              <div role="status" className="w3d-status-danger p-2.5 rounded-xl bg-rose-50/95 dark:bg-rose-950/90 border border-rose-200 dark:border-rose-800 text-xs text-rose-900 dark:text-rose-100 shadow-md">
                Location permission is blocked. Enable Location access in your device or browser settings to share your position.
              </div>
            )}
            {!familyMode && diagnostics.gpsStage === 'location_services_disabled' && permissionStatus !== 'denied' && (
              <div
                role="status"
                className="w3d-status-danger p-2.5 rounded-xl bg-rose-50/95 dark:bg-rose-950/90 border border-rose-200 dark:border-rose-800 text-xs text-rose-900 dark:text-rose-100 shadow-md"
                data-testid="shared-map-location-services-disabled-banner"
              >
                Device location services are off. Enable Location in system settings to share your position.
              </div>
            )}
            {!familyMode && permissionStatus === 'approximate' && (
              <div role="status" className="w3d-status-warning p-2.5 rounded-xl bg-amber-50/95 dark:bg-amber-950/90 border border-amber-200 dark:border-amber-800 text-xs text-amber-900 dark:text-amber-100 shadow-md">
                Approximate location is enabled. Your friend may see a less precise position. Enable Precise location in Android app permissions for better accuracy.
              </div>
            )}
            {(isOffline || tilesUnavailable) && (
              <div role="status" className="w3d-status-warning p-2.5 rounded-xl bg-amber-50/95 dark:bg-amber-950/90 border border-amber-200 dark:border-amber-800 text-xs text-amber-900 dark:text-amber-100 flex items-center gap-2 shadow-md">
                <WifiOff className="w-4 h-4 shrink-0" />
                <span>{isOffline ? 'You appear to be offline. Waiting for connection to resume live updates.' : 'Map tiles unavailable. Location coordinates may still update.'}</span>
              </div>
            )}
          </div>
        )}
        <button type="button" onClick={fitAll} className="w3d-map-btn absolute right-3 top-3 z-10 w-11 h-11 rounded-xl bg-white/95 dark:bg-slate-900/95 border border-slate-200 dark:border-slate-700 shadow-md flex items-center justify-center" aria-label="Fit all shared locations">
          <Crosshair className="w3d-accent-icon w-5 h-5 text-blue-600 dark:text-blue-400" />
        </button>
        {(familyMode
          ? familyMode.classification.status === 'paused' ||
            !familyMode.classification.hasCoordinates ||
            !peerLocation
          : locations.length === 0) && (familyMode ? (
          <div
            className="w3d-card absolute inset-x-5 top-1/2 -translate-y-1/2 z-10 mx-auto max-w-xs p-4 rounded-2xl bg-white/95 dark:bg-slate-900/95 border border-slate-200 dark:border-white/10 shadow-xl text-center"
            data-testid="shared-map-empty-overlay"
          >
            {isLoading ? (
              <Loader2 className="w3d-accent-icon w-6 h-6 animate-spin mx-auto text-blue-600" />
            ) : familyMode.classification.status === 'paused' ? (
              <Pause className="w3d-warning-icon w-6 h-6 mx-auto text-amber-500" />
            ) : familyMode.classification.status === 'offline' ? (
              <WifiOff className="w3d-warning-icon w-6 h-6 mx-auto text-amber-500" />
            ) : (
              <MapPin className="w3d-muted w-6 h-6 mx-auto text-slate-400" />
            )}
            <p className="mt-2 text-sm font-semibold text-slate-900 dark:text-white">
              {familyMode.classification.label}
            </p>
            <p className="w3d-muted mt-1 text-xs text-slate-600 dark:text-slate-300">
              {familyMode.classification.description}
            </p>
          </div>
        ) : (() => {
          const overlay = deriveSharedLocationOverlayNotice({
            isLoading,
            isOwnLocationPaused,
            permissionStatus,
            diagnostics,
          });
          return (
            <div
              className="w3d-card absolute inset-x-5 top-1/2 -translate-y-1/2 z-10 mx-auto max-w-xs p-4 rounded-2xl bg-white/95 dark:bg-slate-900/95 border border-slate-200 dark:border-white/10 shadow-xl text-center"
              data-testid="shared-map-empty-overlay"
            >
              {overlay.tone === 'loading' ? (
                <Loader2 className="w3d-accent-icon w-6 h-6 animate-spin mx-auto text-blue-600" />
              ) : (
                <MapPin
                  className={`w-6 h-6 mx-auto ${
                    overlay.tone === 'error' ? 'w3d-danger-icon text-rose-500' : 'w3d-muted text-slate-400'
                  }`}
                />
              )}
              <p className="mt-2 text-sm font-semibold text-slate-900 dark:text-white">{overlay.title}</p>
              <p className="w3d-muted mt-1 text-xs text-slate-600 dark:text-slate-300">{overlay.description}</p>
              {overlay.details.length > 1 && (
                <div className="mt-1.5 space-y-1">
                  {overlay.details.slice(1).map((detail) => (
                    <p key={detail} className="w3d-danger-text text-[11px] text-rose-600 dark:text-rose-300">
                      {detail}
                    </p>
                  ))}
                </div>
              )}
            </div>
          );
        })())}
      </div>

      <footer className="w3d-topbar w3d-topbar-footer shrink-0 p-3 pb-[max(12px,env(safe-area-inset-bottom))] bg-white/90 dark:bg-slate-900/95 backdrop-blur-xl border-t border-slate-200 dark:border-white/10 space-y-2">
        {familyMode ? (
          <>
            <div className={`grid gap-2 ${familyMode.onTogglePause ? 'grid-cols-3' : 'grid-cols-2'}`}>
              <button
                type="button"
                disabled={!ownLocation || !peerLocation || familyMode.classification.status === 'paused'}
                onClick={() => setShowRoute((value) => !value)}
                className="w3d-status-info min-h-11 rounded-xl border border-blue-200 dark:border-blue-900 bg-blue-50/90 dark:bg-blue-950/50 text-blue-800 dark:text-blue-200 text-[11px] font-semibold flex items-center justify-center gap-1.5 disabled:opacity-50"
              >
                <Route className="w-4 h-4" />
                {routeLoading ? 'Routing…' : showRoute ? 'Hide route' : 'Show route'}
              </button>
              {familyMode.onTogglePause && (() => {
                const paused = Boolean(
                  familyMode.isLocationPaused ?? familyMode.classification.status === 'paused'
                );
                return (
                  <button
                    type="button"
                    disabled={Boolean(familyMode.isTogglingPause)}
                    onClick={() => {
                      if (paused) {
                        void familyMode.onTogglePause?.(false);
                      } else {
                        setPendingConfirm({ kind: 'family_pause', peerLabel: peerName });
                      }
                    }}
                    className={`min-h-11 rounded-xl border text-[11px] font-semibold flex items-center justify-center gap-1.5 disabled:opacity-50 ${
                      paused
                        ? 'w3d-status-success border-emerald-200 dark:border-emerald-900 bg-emerald-50/90 dark:bg-emerald-950/50 text-emerald-800 dark:text-emerald-200'
                        : 'w3d-status-warning border-amber-200 dark:border-amber-900 bg-amber-50/90 dark:bg-amber-950/50 text-amber-800 dark:text-amber-200'
                    }`}
                    data-testid="family-map-toggle-pause-btn"
                  >
                    {familyMode.isTogglingPause ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : paused ? (
                      <Play className="w-4 h-4" />
                    ) : (
                      <Pause className="w-4 h-4" />
                    )}
                    <span>
                      {familyMode.isTogglingPause
                        ? paused
                          ? 'Resuming…'
                          : 'Pausing…'
                        : paused
                          ? 'Resume Location'
                          : 'Pause Location'}
                    </span>
                  </button>
                );
              })()}
              <button
                type="button"
                onClick={openMapChat}
                className="w3d-status-success relative min-h-11 rounded-xl border border-emerald-200 dark:border-emerald-900 bg-emerald-50/90 dark:bg-emerald-950/50 text-emerald-800 dark:text-emerald-200 text-[11px] font-semibold flex items-center justify-center gap-1.5"
                data-testid="family-map-chat-btn"
              >
                <MessageCircle className="w-4 h-4" />
                Chat
                {unreadChatCount > 0 && (
                  <span className="w3d-badge-danger absolute -top-1.5 -right-1.5 min-w-5 h-5 px-1 rounded-full bg-rose-600 text-white text-[10px] leading-5 text-center shadow-md">
                    {unreadChatCount > 99 ? '99+' : unreadChatCount}
                  </span>
                )}
              </button>
            </div>
            {familyMode.normalLocationShare && (
              <div
                className="w3d-status-info rounded-xl px-3 py-2 border border-blue-200 dark:border-blue-900/60 bg-blue-50/85 dark:bg-blue-950/45 flex items-center justify-between gap-2"
                data-testid="family-map-normal-share-banner"
              >
                <span className="text-[11px] font-medium text-blue-950 dark:text-blue-100 truncate">
                  Chat location share active with {peerName}
                </span>
                <button
                  type="button"
                  disabled={familyMode.normalLocationShare.isEnding}
                  onClick={() =>
                    setPendingConfirm({
                      kind: 'family_end_normal_share',
                      sessionId: familyMode.normalLocationShare!.session.sessionId,
                      peerLabel: peerName,
                    })
                  }
                  className="w3d-btn-danger-soft min-h-[32px] px-2.5 rounded-lg bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-800 text-[11px] font-semibold text-rose-700 dark:text-rose-200 inline-flex items-center gap-1 shrink-0 disabled:opacity-50"
                  data-testid="family-map-end-normal-sharing-btn"
                >
                  {familyMode.normalLocationShare.isEnding ? (
                    <Loader2 className="w-3 h-3 animate-spin" />
                  ) : (
                    <X className="w-3 h-3" />
                  )}
                  <span>{familyMode.normalLocationShare.isEnding ? 'Ending…' : 'End Sharing'}</span>
                </button>
              </div>
            )}
            {routeError && <p role="status" className="w3d-danger-text text-[11px] text-rose-600 dark:text-rose-300">{routeError}</p>}
            {routeSummary && showRoute && <p className="w3d-muted text-[10px] text-slate-500 dark:text-slate-400">{routeSummary} · shortest among returned road alternatives</p>}
            <div
              className={`rounded-2xl p-3 border space-y-1 ${
                familyMode.classification.status === 'current'
                  ? 'w3d-status-success bg-emerald-50 dark:bg-emerald-950/50 border-emerald-200 dark:border-emerald-900/60 text-emerald-950 dark:text-emerald-100'
                  : familyMode.classification.status === 'stale' ||
                      familyMode.classification.status === 'offline' ||
                      familyMode.classification.status === 'paused'
                    ? 'w3d-status-warning bg-amber-50 dark:bg-amber-950/50 border-amber-200 dark:border-amber-900/60 text-amber-950 dark:text-amber-100'
                    : 'w3d-status-neutral bg-slate-100 dark:bg-slate-800/75 border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100'
              }`}
              data-testid="family-map-status-card"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold" data-testid="family-map-status-label">
                  {peerName} · {familyMode.classification.label}
                </span>
                <span className="text-[11px] font-medium opacity-85" data-testid="family-map-age-label">
                  {familyMode.classification.status === 'paused'
                    ? 'Paused'
                    : formatRelativeAgeLabel(familyMode.classification.ageSeconds)}
                </span>
              </div>
              <p className="text-[11px] leading-relaxed opacity-90">
                {familyMode.classification.description}
              </p>
              <p className="text-[11px] font-medium opacity-85" data-testid="family-map-last-updated">
                {familyMode.classification.status === 'paused'
                  ? `Paused at: ${formatExactTimestamp(familyMode.classification.lastUpdatedIso)}`
                  : `Last update: ${formatExactTimestamp(familyMode.classification.lastUpdatedIso)}`}
              </p>
            </div>
            {error && <p role="status" className="w3d-danger-text text-[11px] text-rose-600 dark:text-rose-300">{error}</p>}
          </>
        ) : (
          <>
            <div className="grid grid-cols-3 gap-2">
              <button type="button" disabled={!ownLocation || !peerLocation} onClick={() => setShowRoute((value) => !value)} className="w3d-status-info min-h-11 rounded-xl border border-blue-200 dark:border-blue-900 bg-blue-50/90 dark:bg-blue-950/50 text-blue-800 dark:text-blue-200 text-[11px] font-semibold flex items-center justify-center gap-1.5 disabled:opacity-50"><Route className="w-4 h-4" />{routeLoading ? 'Routing…' : showRoute ? 'Hide route' : 'Show route'}</button>
              <button type="button" disabled={!onSetLocationPaused} onClick={() => void onSetLocationPaused?.(!isOwnLocationPaused)} className="w3d-status-warning min-h-11 rounded-xl border border-amber-200 dark:border-amber-900 bg-amber-50/90 dark:bg-amber-950/50 text-amber-800 dark:text-amber-200 text-[11px] font-semibold flex items-center justify-center gap-1.5 disabled:opacity-50">{isOwnLocationPaused ? <Play className="w-4 h-4" /> : <Pause className="w-4 h-4" />}{isOwnLocationPaused ? 'Continue' : 'Pause'}</button>
              <button type="button" onClick={openMapChat} className="w3d-status-success relative min-h-11 rounded-xl border border-emerald-200 dark:border-emerald-900 bg-emerald-50/90 dark:bg-emerald-950/50 text-emerald-800 dark:text-emerald-200 text-[11px] font-semibold flex items-center justify-center gap-1.5"><MessageCircle className="w-4 h-4" />Chat{unreadChatCount > 0 && <span className="w3d-badge-danger absolute -top-1.5 -right-1.5 min-w-5 h-5 px-1 rounded-full bg-rose-600 text-white text-[10px] leading-5 text-center shadow-md">{unreadChatCount > 99 ? '99+' : unreadChatCount}</span>}</button>
            </div>
            {routeError && <p role="status" className="w3d-danger-text text-[11px] text-rose-600 dark:text-rose-300">{routeError}</p>}
            {routeSummary && showRoute && <p className="w3d-muted text-[10px] text-slate-500 dark:text-slate-400">{routeSummary} · shortest among returned road alternatives</p>}
            {session && pauseStates[`${session.sessionId}:${session.peerUserId}`] && <p className="w3d-warning-text text-[10px] text-amber-700 dark:text-amber-300">{peerName} paused location updates. Their last position remains visible.</p>}
            <div className="grid grid-cols-2 gap-2">
              <div className="w3d-status-info rounded-xl p-2.5 bg-blue-50 dark:bg-blue-950/50 border border-blue-100 dark:border-blue-900/60 min-w-0">
                <p className="w3d-info-text text-[11px] font-semibold text-blue-800 dark:text-blue-200 truncate">You</p>
                <LocationFreshnessText
                  capturedAt={ownLocation?.capturedAt}
                  pausedText={isOwnLocationPaused ? 'Paused · last position' : undefined}
                  freshnessOptions={{
                    isOffline,
                    hasUploadError: Boolean(diagnostics.publishError && diagnostics.gpsStage === 'active'),
                  }}
                  fallbackText={
                    permissionStatus === 'denied' || diagnostics.gpsStage === 'permission_denied'
                      ? 'Location permission needed'
                      : diagnostics.gpsStage === 'location_services_disabled'
                        ? 'Location services are off'
                        : diagnostics.gpsError
                          ? diagnostics.gpsError.message
                          : diagnostics.publishError
                            ? diagnostics.publishRetrying
                              ? `Retrying upload (${diagnostics.publishError.diagnosticTag ?? 'network'})`
                              : `Upload failed (${diagnostics.publishError.diagnosticTag ?? 'error'})`
                            : diagnostics.gpsStage === 'signal_unavailable'
                              ? 'GPS signal unavailable'
                              : diagnostics.gpsStage === 'active' && isPublishing
                                ? 'Uploading GPS fix…'
                                : isPublishing
                                  ? 'Acquiring GPS…'
                                  : 'No location yet'
                  }
                  className="w3d-info-text text-[10px] text-blue-700/80 dark:text-blue-300/80 truncate opacity-90"
                />
              </div>
              <div className="w3d-status-success rounded-xl p-2.5 bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-100 dark:border-emerald-900/60 min-w-0">
                <p className="w3d-success-text text-[11px] font-semibold text-emerald-800 dark:text-emerald-200 truncate">{peerName}</p>
                <LocationFreshnessText
                  capturedAt={peerLocation?.capturedAt}
                  freshnessOptions={{
                    isOffline,
                    hasFetchError: Boolean(diagnostics.retrievalError),
                  }}
                  fallbackText={
                    diagnostics.retrievalError
                      ? `Fetch failed (${diagnostics.retrievalError.diagnosticTag ?? 'error'})`
                      : diagnostics.retrievalStage === 'empty'
                        ? 'No peer coordinates yet'
                        : 'Waiting for their GPS…'
                  }
                  className="w3d-success-text text-[10px] text-emerald-700/80 dark:text-emerald-300/80 truncate opacity-90"
                />
              </div>
            </div>
            {(diagnostics.gpsError || diagnostics.publishError || diagnostics.retrievalError || diagnostics.pauseError) ? (
              <div role="status" className="space-y-1" data-testid="shared-map-stage-errors">
                {diagnostics.gpsError && (
                  <p className="w3d-danger-text text-[11px] text-rose-600 dark:text-rose-300">
                    GPS: {diagnostics.gpsError.message}
                    {diagnostics.gpsError.diagnosticTag ? ` (${diagnostics.gpsError.diagnosticTag})` : ''}
                  </p>
                )}
                {diagnostics.publishError && (
                  <p className="w3d-danger-text text-[11px] text-rose-600 dark:text-rose-300">
                    Upload: {diagnostics.publishError.message}
                    {diagnostics.publishError.diagnosticTag ? ` (${diagnostics.publishError.diagnosticTag})` : ''}
                  </p>
                )}
                {diagnostics.retrievalError && (
                  <p className="w3d-danger-text text-[11px] text-rose-600 dark:text-rose-300">
                    Fetch: {diagnostics.retrievalError.message}
                    {diagnostics.retrievalError.diagnosticTag ? ` (${diagnostics.retrievalError.diagnosticTag})` : ''}
                  </p>
                )}
                {diagnostics.pauseError && (
                  <p className="w3d-warning-text text-[11px] text-amber-700 dark:text-amber-300">
                    Pause sync: {diagnostics.pauseError.message}
                    {diagnostics.pauseError.diagnosticTag ? ` (${diagnostics.pauseError.diagnosticTag})` : ''}
                  </p>
                )}
              </div>
            ) : (
              error && <p role="status" className="w3d-danger-text text-[11px] text-rose-600 dark:text-rose-300">{error}</p>
            )}
          </>
        )}
      </footer>
      <div
        aria-hidden={!chatOpen}
        className={`w3d-modal-backdrop fixed inset-0 z-[140] bg-slate-950/10 flex items-end justify-center p-2 transition-opacity duration-300 ease-out ${chatOpen ? 'opacity-100 pointer-events-auto' : 'opacity-0 pointer-events-none'}`}
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) setChatOpen(false);
        }}
      >
        <section
          className={`w3d-card relative w-full max-w-4xl h-[min(62dvh,520px)] min-h-[320px] rounded-3xl overflow-hidden bg-white/80 dark:bg-slate-950/80 border border-white/70 dark:border-white/10 shadow-2xl origin-bottom transition-[opacity,transform] duration-300 ease-out ${chatOpen ? 'opacity-100 translate-y-0 scale-100' : 'opacity-0 translate-y-5 scale-[0.97]'}`}
          data-testid="shared-map-chat-popup"
        >
          {renderChatContent
            ? renderChatContent(() => setChatOpen(false))
            : (
              <>
                <header className="w3d-divider-bottom px-4 py-3 border-b border-slate-200 dark:border-white/10 flex items-center gap-2">
                  <MessageCircle className="w3d-accent-icon w-4 h-4 text-blue-500" />
                  <strong className="text-sm flex-1">Chat · {peerName}</strong>
                  <button type="button" onClick={() => setChatOpen(false)} aria-label="Close chat" className="w3d-btn-ghost p-1 rounded-lg"><X className="w-5 h-5" /></button>
                </header>
                <div ref={chatListRef} className="flex-1 min-h-0 overflow-y-auto p-3 space-y-2">
                  {conversationMessages.map((message) => (
                    <div key={message.id} className={`flex flex-col ${message.senderId === currentUserId ? 'items-end' : 'items-start'}`}>
                      <div className="w3d-chat-bubble-received max-w-[85%] rounded-2xl px-3 py-2 text-sm whitespace-pre-wrap break-words bg-slate-100 dark:bg-slate-800">{message.body}</div>
                    </div>
                  ))}
                </div>
                <form onSubmit={(event) => void submitChat(event)} className="w3d-divider-top p-3 border-t border-slate-200 dark:border-white/10 flex gap-2">
                  <input value={chatDraft} onChange={(event) => setChatDraft(event.target.value)} maxLength={MESSAGE_MAX_LENGTH} placeholder={`Message ${peerName}`} className="w3d-input flex-1 min-w-0 min-h-[42px] rounded-full px-4 text-sm bg-white/75 dark:bg-slate-900/75" />
                  <button type="submit" disabled={!chatDraft.trim() || isSending} aria-label="Send message" className="w3d-btn-primary w-10 h-10 rounded-full bg-blue-600 text-white flex items-center justify-center disabled:opacity-50"><Send className="w-4 h-4" /></button>
                </form>
              </>
            )}
        </section>
      </div>
      <ConfirmDialog
        open={pendingConfirm !== null}
        title={
          pendingConfirm?.kind === 'end_sharing' || pendingConfirm?.kind === 'family_end_normal_share'
            ? 'End live location sharing?'
            : pendingConfirm?.kind === 'family_pause'
              ? `Pause Family location for ${pendingConfirm.peerLabel}?`
              : pendingConfirm?.kind === 'delete_message' && pendingConfirm.forBoth
                ? 'Delete message for both?'
                : 'Delete message for you?'
        }
        description={
          pendingConfirm?.kind === 'end_sharing'
            ? 'End live location sharing for both you and this friend? Live coordinates from this session are cleared immediately.'
            : pendingConfirm?.kind === 'family_end_normal_share'
              ? `Stop sharing your live location with ${pendingConfirm.peerLabel}? Coordinates from this chat session will be cleared immediately. Family membership and Family viewing stay active.`
              : pendingConfirm?.kind === 'family_pause'
                ? `Temporarily pause Family location updates from ${pendingConfirm.peerLabel}? Stored coordinates will be hidden, Family membership and chat remain active, and you can resume at any time.`
                : pendingConfirm?.kind === 'delete_message' && pendingConfirm.forBoth
                  ? 'Permanently delete this message for both accounts? This cannot be undone.'
                  : 'Delete this message for you only?'
        }
        confirmLabel={
          pendingConfirm?.kind === 'end_sharing'
            ? 'End sharing'
            : pendingConfirm?.kind === 'family_end_normal_share'
              ? 'End Sharing'
              : pendingConfirm?.kind === 'family_pause'
                ? 'Pause Location'
                : pendingConfirm?.kind === 'delete_message' && pendingConfirm.forBoth
                  ? 'Delete for both'
                  : 'Delete'
        }
        destructive={
          pendingConfirm?.kind === 'end_sharing' ||
          pendingConfirm?.kind === 'family_end_normal_share' ||
          (pendingConfirm?.kind === 'delete_message' && pendingConfirm.forBoth)
        }
        onCancel={() => setPendingConfirm(null)}
        onConfirm={() => {
          const action = pendingConfirm;
          setPendingConfirm(null);
          if (!action) return;
          if (action.kind === 'end_sharing') {
            if (!onEndLocationShare || isEnding || !session) return;
            void onEndLocationShare(session.sessionId).then((result) => {
              if (result) onBack();
            });
          } else if (action.kind === 'family_end_normal_share') {
            if (!familyMode?.normalLocationShare || familyMode.normalLocationShare.isEnding) return;
            void familyMode.normalLocationShare.onEnd(action.sessionId);
          } else if (action.kind === 'family_pause') {
            void familyMode?.onTogglePause?.(true);
          } else if (action.kind === 'delete_message') {
            void onDeleteMessage?.(action.messageId, action.forBoth);
          }
        }}
      />
    </section>
  );
}
