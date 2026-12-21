import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertOctagon,
  ArrowLeft,
  Bell,
  ChevronDown,
  ChevronUp,
  Coffee,
  Crosshair,
  Fuel,
  HelpCircle,
  Maximize2,
  Navigation,
  Radio,
  Shield,
  UsersRound,
  WifiOff,
} from 'lucide-react';
import {
  LngLatBounds,
  Map as MapLibreMap,
  Marker,
  setWorkerUrl,
  type GeoJSONSource,
} from 'maplibre-gl';
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import type { ThemeMode } from '../../types/settings';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { useAndroidBackHandler } from '../../utils/androidBackNavigation';
import {
  SharedMarkerMotionCoordinator,
  type KeyedSmoothMarkerTarget,
  type SmoothMarkerFrame,
} from '../../utils/markerMotion';
import type {
  GroupRideAlertItem,
  GroupRideAlertKind,
  GroupRideParticipant,
  GroupRideSession,
} from './groupRideTypes';
import {
  canManageLobby,
  enforceLobbyParticipantCap,
  getTransportCategoryOption,
  resolveLobbyCapacitySummary,
} from './groupRideLogic';
import {
  classifyGroupRideLocationFreshness,
  formatSpeedKmh,
  type GroupRideParticipantLocation,
} from './groupRideLiveLocationLogic';
import {
  GroupRideAlertBannerStack,
  GroupRideAlertsHistoryPanel,
} from './GroupRideAlertsPanel';
import type { GroupRideLiveSyncStatus } from '../../hooks/useGroupRideLiveLocations';
import { GroupRideTransportIcon } from './GroupRideTransportIcon';
import {
  INITIAL_GROUP_RIDE_TRACKING_STATUS,
  type GroupRideTrackingStatus,
} from './groupRideRecordingSync';

setWorkerUrl(maplibreWorkerUrl);

export const GROUP_RIDE_PARTICIPANTS_SOURCE_ID = 'group-ride-participants';

interface GroupRideMapScreenProps {
  ride: GroupRideSession;
  currentUserId: string;
  theme: ThemeMode;
  localRecordingActive?: boolean;
  recordingError?: string | null;
  trackingStatus?: GroupRideTrackingStatus;
  participantLocations?: Readonly<Record<string, GroupRideParticipantLocation>>;
  liveSyncStatus?: GroupRideLiveSyncStatus;
  liveSyncError?: string | null;
  liveNowMs?: number;
  onRefreshLiveLocations?: () => void;
  alerts?: readonly GroupRideAlertItem[];
  dismissedAlertIds?: ReadonlySet<string>;
  focusedAlertId?: string | null;
  alertsNowMs?: number;
  alertSendingKind?: GroupRideAlertKind | null;
  acknowledgingAlertIds?: ReadonlySet<string>;
  resolvingAlertIds?: ReadonlySet<string>;
  alertError?: string | null;
  alertErrorKind?: GroupRideAlertKind | null;
  alertFeedback?: string | null;
  alertSyncError?: string | null;
  isLoadingAlerts?: boolean;
  onSendAlert?: (kind: GroupRideAlertKind) => Promise<{ ok: boolean; error?: string }> | void;
  onRetryAlertSend?: () => Promise<{ ok: boolean; error?: string } | null> | void;
  onRefreshAlerts?: () => void;
  onAcknowledgeAlert?: (alertId: string) => Promise<{ ok: boolean; error?: string }> | void;
  onResolveSosAlert?: (alertId: string) => Promise<{ ok: boolean; error?: string }> | void;
  onDismissAlertBanner?: (alertId: string) => void;
  onClearAlertFeedback?: () => void;
  onClearAlertError?: () => void;
  onRequestLocationPermission?: () => void;
  onRetryRecording?: () => void;
  isEndingRide?: boolean;
  onBack: () => void;
  onEndRide: () => Promise<void> | void;
  onLeaveRide?: () => Promise<void> | void;
}

interface ParticipantMarkerRecord {
  marker: Marker;
  button: HTMLButtonElement;
  ring: HTMLDivElement;
  dot: HTMLDivElement;
  headingArrow: HTMLSpanElement;
  label: HTMLSpanElement;
  visualKey: string;
}

const ALERT_OPTIONS: Array<{
  kind: GroupRideAlertKind;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  buttonClass: string;
}> = [
  {
    kind: 'fuel',
    label: 'Fuel',
    icon: Fuel,
    buttonClass:
      'w3d-btn-secondary bg-sky-50 hover:bg-sky-100 dark:bg-sky-950/60 dark:hover:bg-sky-950 text-sky-900 dark:text-sky-100 border border-sky-200/90 dark:border-sky-800/80',
  },
  {
    kind: 'break',
    label: 'Break',
    icon: Coffee,
    buttonClass:
      'w3d-btn-secondary bg-teal-50 hover:bg-teal-100 dark:bg-teal-950/60 dark:hover:bg-teal-950 text-teal-900 dark:text-teal-100 border border-teal-200/90 dark:border-teal-800/80',
  },
  {
    kind: 'help',
    label: 'Help',
    icon: HelpCircle,
    buttonClass:
      'w3d-btn-secondary bg-amber-100 hover:bg-amber-200 dark:bg-amber-950/80 dark:hover:bg-amber-900 text-amber-950 dark:text-amber-100 border border-amber-300/90 dark:border-amber-700',
  },
  {
    kind: 'sos',
    label: 'SOS',
    icon: AlertOctagon,
    buttonClass: 'w3d-btn-danger bg-rose-600 hover:bg-rose-700 text-white shadow-sm ring-1 ring-rose-400/50',
  },
];

const EMPTY_LOCATIONS: Readonly<Record<string, GroupRideParticipantLocation>> = {};
const EMPTY_ALERTS: readonly GroupRideAlertItem[] = [];
const EMPTY_ID_SET: ReadonlySet<string> = new Set();

function getParticipantColor(participant: GroupRideParticipant): string {
  if (participant.isCurrentUser) return '#2563EB';
  if (participant.role === 'leader') return '#4F46E5';
  if (participant.role === 'sweep') return '#D97706';
  return '#059669';
}

function getParticipantShortTag(participant: GroupRideParticipant): string {
  if (participant.isCurrentUser) return 'You';
  const trimmed = participant.displayName.trim();
  if (!trimmed) return 'Rider';
  const firstWord = trimmed.split(/\s+/)[0] ?? trimmed;
  return firstWord.length > 14 ? `${firstWord.slice(0, 13)}…` : firstWord;
}

function getParticipantInitials(participant: GroupRideParticipant): string {
  const parts = participant.displayName.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'R';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

function buildMarkerElement(onClick: () => void): Omit<ParticipantMarkerRecord, 'marker' | 'visualKey'> {
  const button = document.createElement('button');
  button.type = 'button';
  button.style.display = 'flex';
  button.style.flexDirection = 'column';
  button.style.alignItems = 'center';
  button.style.gap = '3px';
  button.style.background = 'transparent';
  button.style.border = 'none';
  button.style.padding = '0';
  button.style.cursor = 'pointer';
  button.style.transform = 'translateY(-4px)';

  const ring = document.createElement('div');
  ring.style.position = 'relative';
  ring.style.width = '34px';
  ring.style.height = '34px';
  ring.style.borderRadius = '9999px';
  ring.style.display = 'flex';
  ring.style.alignItems = 'center';
  ring.style.justifyContent = 'center';
  ring.style.boxShadow = '0 4px 12px rgba(15, 23, 42, 0.28)';
  ring.style.transition = 'opacity 180ms ease, transform 180ms ease';

  const headingArrow = document.createElement('span');
  headingArrow.style.position = 'absolute';
  headingArrow.style.top = '-7px';
  headingArrow.style.left = '50%';
  headingArrow.style.width = '0';
  headingArrow.style.height = '0';
  headingArrow.style.borderLeft = '5px solid transparent';
  headingArrow.style.borderRight = '5px solid transparent';
  headingArrow.style.borderBottom = '8px solid #2563EB';
  headingArrow.style.transformOrigin = '50% 24px';
  headingArrow.style.display = 'none';
  ring.appendChild(headingArrow);

  const dot = document.createElement('div');
  dot.style.width = '28px';
  dot.style.height = '28px';
  dot.style.borderRadius = '9999px';
  dot.style.display = 'flex';
  dot.style.alignItems = 'center';
  dot.style.justifyContent = 'center';
  dot.style.color = '#FFFFFF';
  dot.style.fontSize = '10px';
  dot.style.fontWeight = '700';
  dot.style.letterSpacing = '0.02em';
  dot.style.border = '2.5px solid #FFFFFF';
  ring.appendChild(dot);

  const label = document.createElement('span');
  label.style.padding = '1px 6px';
  label.style.borderRadius = '6px';
  label.style.fontSize = '10px';
  label.style.fontWeight = '600';
  label.style.lineHeight = '14px';
  label.style.whiteSpace = 'nowrap';
  label.style.boxShadow = '0 1px 4px rgba(15, 23, 42, 0.2)';
  label.style.maxWidth = '112px';
  label.style.overflow = 'hidden';
  label.style.textOverflow = 'ellipsis';

  button.appendChild(ring);
  button.appendChild(label);
  button.addEventListener('click', (evt) => {
    evt.stopPropagation();
    onClick();
  });

  return { button, ring, dot, headingArrow, label };
}

function updateMarkerVisuals(
  record: ParticipantMarkerRecord,
  participant: GroupRideParticipant,
  freshness: 'live' | 'stale' | 'unavailable',
  isSelected: boolean,
  theme: ThemeMode,
  headingDegrees: number | null,
  hasHeading: boolean
): void {
  const color = getParticipantColor(participant);
  const roleLabel =
    participant.role === 'leader' ? 'Leader' : participant.role === 'sweep' ? 'Sweep' : 'Rider';
  const stateLabel = freshness === 'stale' ? 'Stale' : 'Live';
  const nextVisualKey = `${color}|${participant.displayName}|${participant.isCurrentUser}|${freshness}|${isSelected}|${theme}`;

  if (record.visualKey !== nextVisualKey) {
    record.visualKey = nextVisualKey;
    record.button.dataset.testid = `group-ride-marker-${participant.userId}`;
    record.button.dataset.freshness = freshness;
    record.button.setAttribute(
      'aria-label',
      `${participant.displayName}, ${roleLabel}, ${stateLabel}`
    );

    record.dot.style.backgroundColor = freshness === 'stale' ? '#64748B' : color;
    record.dot.textContent = getParticipantInitials(participant);
    record.ring.style.opacity = freshness === 'stale' ? '0.68' : '1';
    record.ring.style.border =
      freshness === 'stale'
        ? '2px dashed rgba(100, 116, 139, 0.9)'
        : isSelected
          ? `2.5px solid ${color}`
          : '2px solid transparent';
    record.ring.style.transform = isSelected ? 'scale(1.12)' : 'scale(1)';

    record.headingArrow.style.borderBottomColor = freshness === 'stale' ? '#64748B' : color;

    record.label.textContent =
      freshness === 'stale'
        ? `${getParticipantShortTag(participant)} · stale`
        : getParticipantShortTag(participant);
    record.label.style.backgroundColor =
      theme === 'dark' ? 'rgba(15, 23, 42, 0.92)' : 'rgba(255, 255, 255, 0.94)';
    record.label.style.color =
      freshness === 'stale'
        ? theme === 'dark'
          ? '#94A3B8'
          : '#64748B'
        : theme === 'dark'
          ? '#F8FAFC'
          : '#0F172A';
    record.label.style.border = isSelected
      ? `1px solid ${color}`
      : theme === 'dark'
        ? '1px solid rgba(148, 163, 184, 0.25)'
        : '1px solid rgba(15, 23, 42, 0.12)';
  }

  if (hasHeading && headingDegrees !== null && Number.isFinite(headingDegrees)) {
    record.headingArrow.style.display = 'block';
    record.headingArrow.style.transform = `translateX(-50%) rotate(${Math.round(headingDegrees)}deg)`;
  } else {
    record.headingArrow.style.display = 'none';
  }
}

export const GroupRideMapScreen: React.FC<GroupRideMapScreenProps> = ({
  ride,
  currentUserId,
  theme,
  localRecordingActive = false,
  recordingError = null,
  trackingStatus = INITIAL_GROUP_RIDE_TRACKING_STATUS,
  participantLocations = EMPTY_LOCATIONS,
  liveSyncStatus = 'idle',
  liveSyncError = null,
  liveNowMs,
  onRefreshLiveLocations,
  alerts = EMPTY_ALERTS,
  dismissedAlertIds = EMPTY_ID_SET,
  focusedAlertId = null,
  alertsNowMs,
  alertSendingKind = null,
  acknowledgingAlertIds = EMPTY_ID_SET,
  resolvingAlertIds = EMPTY_ID_SET,
  alertError = null,
  alertErrorKind = null,
  alertFeedback = null,
  alertSyncError = null,
  isLoadingAlerts = false,
  onSendAlert,
  onRetryAlertSend,
  onRefreshAlerts,
  onAcknowledgeAlert,
  onResolveSosAlert,
  onDismissAlertBanner,
  onClearAlertFeedback,
  onClearAlertError,
  onRequestLocationPermission,
  onRetryRecording,
  isEndingRide = false,
  onBack,
  onEndRide,
  onLeaveRide,
}) => {
  const mapContainerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const mapLoadedRef = useRef(false);
  const markersRef = useRef<Map<string, ParticipantMarkerRecord>>(new Map());
  const coordinatorRef = useRef<SharedMarkerMotionCoordinator>(
    new SharedMarkerMotionCoordinator()
  );
  const rafIdRef = useRef<number | null>(null);
  const hasAutoCenteredRef = useRef(false);
  const userDraggingRef = useRef(false);
  const followEnabledRef = useRef(true);
  const latestTargetsRef = useRef<KeyedSmoothMarkerTarget[]>([]);
  const participantsByIdRef = useRef<Map<string, GroupRideParticipant>>(new Map());
  const themeRef = useRef<ThemeMode>(theme);
  themeRef.current = theme;
  const currentUserIdRef = useRef(currentUserId);
  currentUserIdRef.current = currentUserId;

  const [participantsOpen, setParticipantsOpen] = useState(false);
  const [alertsOpen, setAlertsOpen] = useState(false);
  const [followEnabled, setFollowEnabled] = useState(true);
  followEnabledRef.current = followEnabled;
  const [selectedParticipantId, setSelectedParticipantId] = useState<string | null>(
    ride.participants.find((p) => p.userId === currentUserId)?.userId ??
      ride.participants[0]?.userId ??
      null
  );
  const selectedParticipantIdRef = useRef<string | null>(selectedParticipantId);
  selectedParticipantIdRef.current = selectedParticipantId;
  const [statusFeedback, setStatusFeedback] = useState<string | null>(null);
  const [sosConfirmOpen, setSosConfirmOpen] = useState(false);
  const [sosToResolve, setSosToResolve] = useState<GroupRideAlertItem | null>(null);
  const [endConfirmOpen, setEndConfirmOpen] = useState(false);
  const [tilesUnavailable, setTilesUnavailable] = useState(false);

  const effectiveNowMs = liveNowMs ?? Date.now();
  const effectiveAlertsNowMs = alertsNowMs ?? effectiveNowMs;
  const activeAlertCount = useMemo(
    () => alerts.filter((item) => item.status === 'active').length,
    [alerts]
  );
  const hasActiveSos = useMemo(
    () => alerts.some((item) => item.status === 'active' && item.kind === 'sos'),
    [alerts]
  );
  const isLeader = canManageLobby(ride, currentUserId);
  const visibleParticipants = useMemo(
    () => enforceLobbyParticipantCap(ride.participants, ride.maxParticipants),
    [ride.participants, ride.maxParticipants]
  );

  const participantsById = useMemo(() => {
    const map = new Map<string, GroupRideParticipant>();
    for (const p of visibleParticipants) {
      map.set(p.userId, p);
    }
    return map;
  }, [visibleParticipants]);
  participantsByIdRef.current = participantsById;

  const freshnessByUserId = useMemo(() => {
    const result = new Map<
      string,
      ReturnType<typeof classifyGroupRideLocationFreshness>
    >();
    for (const p of visibleParticipants) {
      result.set(
        p.userId,
        classifyGroupRideLocationFreshness(participantLocations[p.userId], effectiveNowMs)
      );
    }
    return result;
  }, [visibleParticipants, participantLocations, effectiveNowMs]);
  const freshnessByUserIdRef = useRef(freshnessByUserId);
  freshnessByUserIdRef.current = freshnessByUserId;

  const liveCounts = useMemo(() => {
    let live = 0;
    let stale = 0;
    let located = 0;
    for (const p of visibleParticipants) {
      const f = freshnessByUserId.get(p.userId)?.freshness ?? 'unavailable';
      if (f === 'live') {
        live += 1;
        located += 1;
      } else if (f === 'stale') {
        stale += 1;
        located += 1;
      }
    }
    return { live, stale, located, total: visibleParticipants.length };
  }, [visibleParticipants, freshnessByUserId]);

  const capacity = resolveLobbyCapacitySummary(
    visibleParticipants.length,
    ride.maxParticipants
  );
  const transport = getTransportCategoryOption(ride.transportCategory);
  const selectedParticipant: GroupRideParticipant | null =
    visibleParticipants.find((p) => p.userId === selectedParticipantId) ?? null;
  const selectedLocation: GroupRideParticipantLocation | null = selectedParticipant
    ? participantLocations[selectedParticipant.userId] ?? null
    : null;
  const selectedFreshness = selectedParticipant
    ? freshnessByUserId.get(selectedParticipant.userId) ??
      classifyGroupRideLocationFreshness(null, effectiveNowMs)
    : null;

  const effectivePhase =
    trackingStatus.phase === 'idle' && localRecordingActive
      ? 'acquiring'
      : trackingStatus.phase;

  const statusPresentation = (() => {
    if (liveSyncStatus === 'offline') {
      return {
        badgeLabel: 'Offline',
        badgeClass:
          'text-amber-800 dark:text-amber-200 bg-amber-50/90 dark:bg-amber-950/60 border-amber-200/80 dark:border-amber-800/60 w3d-status-warning',
        title: 'Live sync offline',
        description:
          liveSyncError ||
          'Showing last known rider locations. Local GPS recording continues on this device.',
      };
    }

    switch (effectivePhase) {
      case 'active':
        return {
          badgeLabel:
            liveCounts.live > 0 ? `${liveCounts.live}/${liveCounts.total} live` : 'GPS active',
          badgeClass:
            'text-emerald-800 dark:text-emerald-200 bg-emerald-50/90 dark:bg-emerald-950/60 border-emerald-200/80 dark:border-emerald-800/60',
          title:
            liveCounts.located > 0
              ? `${liveCounts.live} live · ${liveCounts.stale} stale`
              : 'Recording ride locally',
          description:
            trackingStatus.sampleCount > 0
              ? `${trackingStatus.sampleCount} GPS ${trackingStatus.sampleCount === 1 ? 'point' : 'points'} saved locally. ${liveCounts.located > 0 ? 'Group markers update in real time.' : 'Waiting for shared rider coordinates.'}`
              : 'GPS signal active. Saving points locally on this device.',
        };
      case 'signal_unavailable':
        return {
          badgeLabel: 'GPS unavailable',
          badgeClass:
            'text-amber-800 dark:text-amber-200 bg-amber-50/90 dark:bg-amber-950/60 border-amber-200/80 dark:border-amber-800/60 w3d-status-warning',
          title: 'GPS signal unavailable',
          description:
            trackingStatus.lastError ||
            'Waiting for GPS signal to recover. Already saved points remain safe on this device.',
        };
      case 'permission_missing':
        return {
          badgeLabel: 'Permission needed',
          badgeClass:
            'text-rose-800 dark:text-rose-200 bg-rose-50/90 dark:bg-rose-950/60 border-rose-200/80 dark:border-rose-800/60',
          title: 'Location permission required',
          description:
            trackingStatus.lastError ||
            'Grant location permission so ChaTrack can record GPS points and share your position.',
        };
      case 'location_disabled':
        return {
          badgeLabel: 'Location off',
          badgeClass:
            'text-amber-800 dark:text-amber-200 bg-amber-50/90 dark:bg-amber-950/60 border-amber-200/80 dark:border-amber-800/60 w3d-status-warning',
          title: 'Device location is off',
          description:
            trackingStatus.lastError ||
            'Turn on device Location services to record GPS points for this Group Ride.',
        };
      case 'error':
        return {
          badgeLabel: 'Recording error',
          badgeClass:
            'text-rose-800 dark:text-rose-200 bg-rose-50/90 dark:bg-rose-950/60 border-rose-200/80 dark:border-rose-800/60',
          title: 'Local recording interrupted',
          description:
            recordingError ||
            trackingStatus.lastError ||
            'Group Ride GPS recording stopped unexpectedly. Tap Retry to resume.',
        };
      case 'stopped':
        return {
          badgeLabel: 'Stopped',
          badgeClass:
            'text-slate-700 dark:text-slate-200 bg-slate-100/90 dark:bg-slate-800/80 border-slate-200/80 dark:border-slate-700',
          title: 'Local recording stopped',
          description:
            trackingStatus.sampleCount > 0
              ? `Saved ${trackingStatus.sampleCount} GPS ${trackingStatus.sampleCount === 1 ? 'point' : 'points'} locally on this device.`
              : 'Group Ride tracking is currently stopped.',
        };
      case 'acquiring':
      case 'idle':
      default:
        if (liveCounts.located > 0) {
          return {
            badgeLabel:
              liveSyncStatus === 'reconnecting'
                ? 'Reconnecting'
                : `${liveCounts.live}/${liveCounts.total} live`,
            badgeClass:
              liveSyncStatus === 'reconnecting'
                ? 'text-amber-800 dark:text-amber-200 bg-amber-50/90 dark:bg-amber-950/60 border-amber-200/80 dark:border-amber-800/60 w3d-status-warning'
                : 'text-emerald-800 dark:text-emerald-200 bg-emerald-50/90 dark:bg-emerald-950/60 border-emerald-200/80 dark:border-emerald-800/60',
            title:
              liveCounts.stale > 0
                ? `${liveCounts.live} live · ${liveCounts.stale} stale`
                : `${liveCounts.live} ${liveCounts.live === 1 ? 'rider' : 'riders'} live on map`,
            description:
              liveSyncStatus === 'reconnecting'
                ? 'Refreshing participant positions…'
                : 'Live locations update automatically as riders move.',
          };
        }
        return {
          badgeLabel:
            liveSyncStatus === 'reconnecting' ? 'Reconnecting' : 'GPS waiting',
          badgeClass:
            'text-amber-800 dark:text-amber-200 bg-amber-50/90 dark:bg-amber-950/60 border-amber-200/80 dark:border-amber-800/60 w3d-status-warning',
          title: 'Waiting for live GPS & group sync',
          description: localRecordingActive
            ? 'Local recording is armed and will save points as soon as a GPS fix arrives.'
            : 'Ride membership is active. Rider markers appear as soon as GPS fixes arrive.',
        };
    }
  })();

  const stopAnimationLoop = useCallback(() => {
    if (rafIdRef.current !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
  }, []);

  const applyFramesToMap = useCallback((frames: Map<string, SmoothMarkerFrame>) => {
    const map = mapRef.current;
    if (!map || !mapLoadedRef.current) return;

    const participants = participantsByIdRef.current;
    const markers = markersRef.current;
    const freshnessMap = freshnessByUserIdRef.current;
    const activeIds = new Set<string>();
    const geoFeatures: Array<{
      type: 'Feature';
      properties: { userId: string; freshness: string; role: string };
      geometry: { type: 'Point'; coordinates: [number, number] };
    }> = [];

    for (const [userId, frame] of frames.entries()) {
      const participant = participants.get(userId);
      if (!participant) continue;
      if (!Number.isFinite(frame.latitude) || !Number.isFinite(frame.longitude)) continue;

      activeIds.add(userId);
      const freshness = freshnessMap.get(userId)?.freshness ?? 'live';

      geoFeatures.push({
        type: 'Feature',
        properties: { userId, freshness, role: participant.role },
        geometry: { type: 'Point', coordinates: [frame.longitude, frame.latitude] },
      });

      let record = markers.get(userId);
      if (!record) {
        const els = buildMarkerElement(() => {
          setSelectedParticipantId(userId);
          setParticipantsOpen(true);
        });
        const marker = new Marker({ element: els.button, anchor: 'center' })
          .setLngLat([frame.longitude, frame.latitude])
          .addTo(map);
        record = { marker, ...els, visualKey: '' };
        markers.set(userId, record);
      } else {
        record.marker.setLngLat([frame.longitude, frame.latitude]);
      }

      updateMarkerVisuals(
        record,
        participant,
        freshness,
        selectedParticipantIdRef.current === userId,
        themeRef.current,
        frame.headingDegrees,
        frame.hasHeading
      );
    }

    // Remove markers for riders who left or were removed.
    for (const [userId, record] of markers.entries()) {
      if (!activeIds.has(userId)) {
        record.marker.remove();
        markers.delete(userId);
      }
    }

    // Keep backing GeoJSON source synchronized as well.
    const source = map.getSource(GROUP_RIDE_PARTICIPANTS_SOURCE_ID) as GeoJSONSource | undefined;
    source?.setData({
      type: 'FeatureCollection',
      features: geoFeatures,
    });

    // Follow camera gently when enabled and user is not dragging.
    if (!userDraggingRef.current && frames.size > 0) {
      if (!hasAutoCenteredRef.current) {
        hasAutoCenteredRef.current = true;
        const ownFrame = frames.get(currentUserIdRef.current);
        if (ownFrame) {
          map.jumpTo({ center: [ownFrame.longitude, ownFrame.latitude], zoom: 15 });
        } else if (frames.size === 1) {
          const only = [...frames.values()][0];
          map.jumpTo({ center: [only.longitude, only.latitude], zoom: 15 });
        } else {
          const bounds = new LngLatBounds();
          for (const frame of frames.values()) {
            bounds.extend([frame.longitude, frame.latitude]);
          }
          map.fitBounds(bounds, {
            padding: { top: 96, right: 64, bottom: 180, left: 64 },
            maxZoom: 16,
            duration: 0,
          });
        }
      } else if (followEnabledRef.current) {
        const ownFrame = frames.get(currentUserIdRef.current);
        if (ownFrame) {
          const center = map.getCenter();
          if (
            Math.abs(center.lat - ownFrame.latitude) > 0.00003 ||
            Math.abs(center.lng - ownFrame.longitude) > 0.00003
          ) {
            map.jumpTo({ center: [ownFrame.longitude, ownFrame.latitude] });
          }
        }
      }
    }
  }, []);

  const stepAndSchedule = useCallback(() => {
    const nowPerf = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const { frames, hasActiveAnimations } = coordinatorRef.current.stepAll(nowPerf);
    applyFramesToMap(frames);

    if (hasActiveAnimations && typeof window !== 'undefined') {
      if (rafIdRef.current === null) {
        const tick = () => {
          rafIdRef.current = null;
          if (!mapLoadedRef.current) return;
          const t = typeof performance !== 'undefined' ? performance.now() : Date.now();
          const result = coordinatorRef.current.stepAll(t);
          applyFramesToMap(result.frames);
          if (result.hasActiveAnimations) {
            rafIdRef.current = window.requestAnimationFrame(tick);
          }
        };
        rafIdRef.current = window.requestAnimationFrame(tick);
      }
    } else {
      stopAnimationLoop();
    }
  }, [applyFramesToMap, stopAnimationLoop]);

  useAndroidBackHandler(() => {
    if (sosToResolve) {
      setSosToResolve(null);
      return true;
    }
    if (sosConfirmOpen) {
      setSosConfirmOpen(false);
      return true;
    }
    if (alertsOpen) {
      setAlertsOpen(false);
      return true;
    }
    if (participantsOpen) {
      setParticipantsOpen(false);
      return true;
    }
    onBack();
    return true;
  }, true, 25);

  // Initialize MapLibre once — never rebuilt on location updates.
  useEffect(() => {
    const container = mapContainerRef.current;
    if (!container) return;

    const markersMap = markersRef.current;
    const coordinator = coordinatorRef.current;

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
        layers: [
          {
            id: 'osm-base',
            type: 'raster',
            source: 'osm',
            paint:
              themeRef.current === 'dark'
                ? {
                    'raster-brightness-min': 0.02,
                    'raster-brightness-max': 0.34,
                    'raster-contrast': 0.35,
                    'raster-saturation': -0.65,
                  }
                : {
                    'raster-brightness-min': 0,
                    'raster-brightness-max': 1,
                    'raster-contrast': 0,
                    'raster-saturation': 0,
                  },
          },
        ],
      },
    });

    mapRef.current = map;

    const installRiderLayers = () => {
      if (!map.getSource(GROUP_RIDE_PARTICIPANTS_SOURCE_ID)) {
        map.addSource(GROUP_RIDE_PARTICIPANTS_SOURCE_ID, {
          type: 'geojson',
          data: { type: 'FeatureCollection', features: [] },
        });
      }
      if (!map.getLayer('group-ride-participant-circles')) {
        map.addLayer({
          id: 'group-ride-participant-circles',
          type: 'circle',
          source: GROUP_RIDE_PARTICIPANTS_SOURCE_ID,
          paint: {
            'circle-radius': 5,
            'circle-color': '#2563EB',
            'circle-opacity': 0.15,
          },
        });
      }
    };

    map.once('load', () => {
      mapLoadedRef.current = true;
      map.resize();
      installRiderLayers();
      const nowPerf = typeof performance !== 'undefined' ? performance.now() : Date.now();
      coordinator.reconcileOnResume(latestTargetsRef.current, nowPerf);
      stepAndSchedule();
    });

    map.on('dragstart', () => {
      userDraggingRef.current = true;
      setFollowEnabled(false);
    });
    map.on('dragend', () => {
      userDraggingRef.current = false;
    });
    map.on('error', (event) => {
      if ((event as { sourceId?: string }).sourceId === 'osm') {
        setTilesUnavailable(true);
      }
    });
    map.on('sourcedata', (event) => {
      if (event.sourceId === 'osm' && event.isSourceLoaded) {
        setTilesUnavailable(false);
      }
    });

    const rafId = window.requestAnimationFrame(() => map.resize());
    const resizeObserver =
      typeof ResizeObserver === 'function'
        ? new ResizeObserver(() => map.resize())
        : null;
    resizeObserver?.observe(container);

    return () => {
      stopAnimationLoop();
      window.cancelAnimationFrame(rafId);
      resizeObserver?.disconnect();
      for (const record of markersMap.values()) {
        record.marker.remove();
      }
      markersMap.clear();
      coordinator.resetAll();
      mapLoadedRef.current = false;
      map.remove();
      mapRef.current = null;
    };
  }, [stepAndSchedule, stopAnimationLoop]);

  // Reset auto-center and motion state when switching rides.
  useEffect(() => {
    hasAutoCenteredRef.current = false;
    coordinatorRef.current.resetAll();
    for (const record of markersRef.current.values()) {
      record.marker.remove();
    }
    markersRef.current.clear();
  }, [ride.id]);

  // Push validated participant fixes into SharedMarkerMotionCoordinator.
  useEffect(() => {
    const targets: KeyedSmoothMarkerTarget[] = [];
    for (const participant of visibleParticipants) {
      const loc = participantLocations[participant.userId];
      if (!loc) continue;
      if (!Number.isFinite(loc.latitude) || !Number.isFinite(loc.longitude)) continue;
      const freshness = freshnessByUserId.get(participant.userId)?.freshness ?? 'live';
      targets.push({
        userId: participant.userId,
        latitude: loc.latitude,
        longitude: loc.longitude,
        accuracyMeters: loc.accuracyMeters,
        headingDegrees: loc.headingDegrees,
        speedMps: loc.speedMps,
        timestampMs: loc.capturedAtMs,
        isPaused: freshness === 'stale',
      });
    }
    latestTargetsRef.current = targets;

    if (!mapLoadedRef.current) return;
    const nowPerf = typeof performance !== 'undefined' ? performance.now() : Date.now();
    coordinatorRef.current.updateUsers(targets, nowPerf);
    stepAndSchedule();
  }, [visibleParticipants, participantLocations, freshnessByUserId, selectedParticipantId, theme, stepAndSchedule]);

  // Reconcile markers cleanly when returning from background tab/webview.
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const handleVisibility = () => {
      if (document.visibilityState !== 'visible' || !mapLoadedRef.current) return;
      stopAnimationLoop();
      const nowPerf = typeof performance !== 'undefined' ? performance.now() : Date.now();
      coordinatorRef.current.reconcileOnResume(latestTargetsRef.current, nowPerf);
      stepAndSchedule();
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [stepAndSchedule, stopAnimationLoop]);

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

  const handleFitAllRiders = () => {
    const map = mapRef.current;
    if (!map) return;
    const located = visibleParticipants
      .map((p) => participantLocations[p.userId])
      .filter((loc): loc is GroupRideParticipantLocation => Boolean(loc));

    if (located.length === 0) {
      setStatusFeedback('No rider coordinates received yet.');
      return;
    }

    setFollowEnabled(false);
    if (located.length === 1) {
      map.easeTo({
        center: [located[0].longitude, located[0].latitude],
        zoom: 15,
        duration: 450,
      });
      return;
    }

    const bounds = new LngLatBounds();
    for (const loc of located) {
      bounds.extend([loc.longitude, loc.latitude]);
    }
    map.fitBounds(bounds, {
      padding: { top: 96, right: 64, bottom: 180, left: 64 },
      maxZoom: 16,
      duration: 450,
    });
    setStatusFeedback(null);
  };

  const handleFollowRecenter = () => {
    setFollowEnabled(true);
    const map = mapRef.current;
    const ownLoc = participantLocations[currentUserId];
    if (map && ownLoc) {
      map.easeTo({
        center: [ownLoc.longitude, ownLoc.latitude],
        zoom: Math.max(map.getZoom(), 15),
        duration: 450,
      });
      setStatusFeedback(null);
      return;
    }
    if (liveCounts.located > 0) {
      handleFitAllRiders();
      setFollowEnabled(true);
      return;
    }
    setStatusFeedback('Follow mode enabled. Waiting for live GPS coordinates.');
  };

  const handleFocusParticipant = (participantId: string) => {
    const loc = participantLocations[participantId];
    const map = mapRef.current;
    if (!loc || !map) {
      setStatusFeedback('This rider does not have a GPS fix yet.');
      return;
    }
    setFollowEnabled(participantId === currentUserId);
    map.easeTo({
      center: [loc.longitude, loc.latitude],
      zoom: Math.max(map.getZoom(), 15),
      duration: 450,
    });
    setParticipantsOpen(false);
  };

  const handleLocateAlert = (alert: GroupRideAlertItem) => {
    const map = mapRef.current;
    if (!alert.location || !map) {
      setStatusFeedback('No location snapshot was attached to this alert.');
      return;
    }
    setFollowEnabled(false);
    map.easeTo({
      center: [alert.location.longitude, alert.location.latitude],
      zoom: Math.max(map.getZoom(), 15),
      duration: 450,
    });
    setAlertsOpen(false);
    setParticipantsOpen(false);
  };

  const handleAlertAction = (kind: GroupRideAlertKind) => {
    if (alertSendingKind) return;
    if (kind === 'sos') {
      setSosConfirmOpen(true);
      return;
    }
    setStatusFeedback(null);
    onClearAlertFeedback?.();
    onClearAlertError?.();
    if (!onSendAlert) {
      setStatusFeedback('Alerts are unavailable right now.');
      return;
    }
    void onSendAlert(kind);
  };

  return (
    <section
      className="w3d-screen fixed inset-0 z-[120] bg-slate-100 dark:bg-slate-950 flex flex-col"
      data-testid="group-ride-live-screen"
    >
      {/* Top Ride Info & GPS/Connection Bar */}
      <header className="relative z-20 shrink-0 px-3 pt-[calc(env(safe-area-inset-top,0px)+12px)] pb-2.5 flex items-center gap-2.5 bg-white/75 dark:bg-slate-900/80 backdrop-blur-xl border-b border-white/70 dark:border-white/10 w3d-topbar">
        <button
          type="button"
          onClick={onBack}
          aria-label="Back to Ride Lobby"
          className="w3d-btn-pill w-11 h-11 rounded-full border border-white/80 dark:border-white/10 bg-white/85 dark:bg-slate-900/85 shadow-sm flex items-center justify-center text-slate-700 dark:text-slate-200 hover:bg-white dark:hover:bg-slate-800 active:scale-95 transition-all shrink-0"
          data-testid="group-ride-live-back-btn"
        >
          <ArrowLeft className="w-5 h-5" />
        </button>

        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h1 className="text-sm sm:text-base font-bold text-slate-900 dark:text-white truncate">
              {ride.name}
            </h1>
          </div>
          <p className="w3d-muted text-[11px] sm:text-xs text-slate-500 dark:text-slate-400 truncate">
            {transport.label} · {isLeader ? 'Leader' : 'Rider'} · Sweep: {ride.sweepUserId ? 'Assigned' : 'Unassigned'} · <span className="font-mono tabular-nums">{capacity.label}</span>
          </p>
        </div>

        <div
          className={`shrink-0 flex items-center gap-1.5 text-[11px] font-medium px-2.5 py-1.5 rounded-xl border ${statusPresentation.badgeClass}`}
          data-testid="group-ride-gps-connection-status"
        >
          <Radio className="w-3.5 h-3.5 shrink-0" />
          <span className="whitespace-nowrap">{statusPresentation.badgeLabel}</span>
        </div>
      </header>

      {/* Full Map Area */}
      <div className="relative flex-1 min-h-0 overflow-hidden bg-slate-200 dark:bg-slate-900">
        <div
          ref={mapContainerRef}
          className="w-full h-full"
          data-testid="group-ride-map-canvas"
        />

        {/* Top Map Overlay Notices */}
        <div className="absolute top-3 left-3 right-16 z-10 space-y-2 pointer-events-none">
          <div
            role="status"
            className="w3d-card pointer-events-auto max-w-md rounded-2xl border border-white/80 dark:border-white/10 bg-white/90 dark:bg-slate-900/90 backdrop-blur-xl shadow-lg p-3 text-xs text-slate-700 dark:text-slate-200"
            data-testid="group-ride-waiting-state"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="font-semibold text-slate-900 dark:text-white">
                  {statusPresentation.title}
                </p>
                <p className="w3d-muted mt-0.5 leading-relaxed text-slate-600 dark:text-slate-400">
                  {statusPresentation.description}
                </p>
              </div>
              {liveSyncStatus === 'error' && onRefreshLiveLocations && (
                <button
                  type="button"
                  onClick={onRefreshLiveLocations}
                  className="shrink-0 min-h-[30px] px-2.5 py-1 rounded-lg bg-slate-900 dark:bg-white text-white dark:text-slate-900 text-[11px] font-semibold"
                  data-testid="group-ride-live-sync-retry-btn"
                >
                  Retry
                </button>
              )}
            </div>
            {localRecordingActive && effectivePhase !== 'active' && effectivePhase !== 'permission_missing' && effectivePhase !== 'location_disabled' && effectivePhase !== 'error' && (
              <p
                className="mt-1.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300"
                data-testid="group-ride-local-recording-status"
              >
                Saving ride locally on this device (separate from solo Journeys)
              </p>
            )}
            {effectivePhase === 'permission_missing' && onRequestLocationPermission && (
              <div className="mt-2 flex items-center gap-2">
                <button
                  type="button"
                  onClick={onRequestLocationPermission}
                  className="min-h-[34px] px-3 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-[11px] font-semibold"
                  data-testid="group-ride-request-location-permission-btn"
                >
                  Enable Location
                </button>
              </div>
            )}
            {(effectivePhase === 'location_disabled' || (!localRecordingActive && recordingError && effectivePhase !== 'permission_missing')) && onRetryRecording && (
              <div
                className="mt-2 rounded-xl border border-rose-200 dark:border-rose-800 bg-rose-50/90 dark:bg-rose-950/60 p-2 flex items-center justify-between gap-2 text-[11px] text-rose-800 dark:text-rose-200"
                role="alert"
                data-testid="group-ride-local-recording-error"
              >
                <span className="min-w-0 flex-1">
                  {recordingError || trackingStatus.lastError || 'Tap Retry once Location is enabled.'}
                </span>
                <button
                  type="button"
                  onClick={onRetryRecording}
                  className="shrink-0 min-h-[32px] px-2.5 py-1 rounded-lg bg-rose-600 hover:bg-rose-700 text-white font-semibold"
                  data-testid="group-ride-local-recording-retry-btn"
                >
                  Retry
                </button>
              </div>
            )}
          </div>

          {tilesUnavailable && (
            <div
              role="status"
              className="w3d-status-warning max-w-md rounded-2xl border border-amber-200 dark:border-amber-800 bg-amber-50/95 dark:bg-amber-950/90 p-2.5 text-xs text-amber-900 dark:text-amber-100 flex items-center gap-2 shadow-md"
            >
              <WifiOff className="w-4 h-4 shrink-0" />
              <span>Map tiles unavailable offline. Live rider positions remain active.</span>
            </div>
          )}

          {(alertFeedback || statusFeedback) && (
            <div
              role="status"
              className="w3d-status-info pointer-events-auto max-w-md rounded-2xl border border-blue-200/80 dark:border-blue-800/70 bg-blue-50/95 dark:bg-blue-950/90 p-2.5 text-xs text-blue-950 dark:text-blue-100 shadow-md flex items-center justify-between gap-2"
              data-testid="group-ride-action-feedback"
            >
              <span className="min-w-0 flex-1">{alertFeedback ?? statusFeedback}</span>
              <button
                type="button"
                onClick={() => {
                  setStatusFeedback(null);
                  onClearAlertFeedback?.();
                }}
                className="shrink-0 text-[11px] font-semibold underline opacity-80 hover:opacity-100"
              >
                Dismiss
              </button>
            </div>
          )}

          {alertError && (
            <div
              role="alert"
              className="pointer-events-auto max-w-md rounded-2xl border border-rose-200 dark:border-rose-800 bg-rose-50/95 dark:bg-rose-950/90 p-2.5 text-xs text-rose-900 dark:text-rose-100 shadow-md flex items-center justify-between gap-2"
              data-testid="group-ride-alert-error"
            >
              <span className="min-w-0 flex-1">{alertError}</span>
              <div className="flex items-center gap-1.5 shrink-0">
                {alertErrorKind && onRetryAlertSend && (
                  <button
                    type="button"
                    disabled={Boolean(alertSendingKind)}
                    onClick={() => {
                      void onRetryAlertSend();
                    }}
                    className="min-h-[28px] px-2.5 py-1 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-[11px] font-semibold disabled:opacity-60"
                    data-testid="group-ride-alert-retry-btn"
                  >
                    Retry
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => onClearAlertError?.()}
                  className="text-[11px] font-semibold underline opacity-80 hover:opacity-100"
                >
                  Close
                </button>
              </div>
            </div>
          )}

          <GroupRideAlertBannerStack
            ride={ride}
            currentUserId={currentUserId}
            alerts={alerts}
            dismissedAlertIds={dismissedAlertIds}
            focusedAlertId={focusedAlertId}
            nowMs={effectiveAlertsNowMs}
            acknowledgingIds={acknowledgingAlertIds}
            resolvingIds={resolvingAlertIds}
            onAcknowledge={(alertId) => {
              void onAcknowledgeAlert?.(alertId);
            }}
            onRequestResolveSos={(alert) => setSosToResolve(alert)}
            onDismissBanner={(alertId) => onDismissAlertBanner?.(alertId)}
            onLocateAlert={handleLocateAlert}
            onOpenHistory={() => {
              setParticipantsOpen(false);
              setAlertsOpen(true);
            }}
          />
        </div>

        {/* Map Follow / Fit Controls */}
        <div className="absolute right-3 top-3 z-10 flex flex-col gap-2">
          <button
            type="button"
            onClick={handleFollowRecenter}
            aria-pressed={followEnabled}
            aria-label="Follow and recenter map"
            className={`w3d-map-btn w-11 h-11 rounded-2xl border shadow-md flex items-center justify-center transition-colors ${
              followEnabled
                ? 'bg-blue-600 text-white border-blue-500'
                : 'bg-white/95 dark:bg-slate-900/95 text-slate-700 dark:text-slate-200 border-slate-200 dark:border-slate-700'
            }`}
            data-testid="group-ride-follow-btn"
          >
            <Crosshair className="w-5 h-5" />
          </button>

          {liveCounts.located >= 2 && (
            <button
              type="button"
              onClick={handleFitAllRiders}
              aria-label="Fit all riders on map"
              className="w3d-map-btn w-11 h-11 rounded-2xl border shadow-md flex items-center justify-center bg-white/95 dark:bg-slate-900/95 text-slate-700 dark:text-slate-200 border-slate-200 dark:border-slate-700"
              data-testid="group-ride-fit-all-btn"
            >
              <Maximize2 className="w-4 h-4" />
            </button>
          )}
        </div>

        {/* Expandable Participant Panel + Selected Participant Information */}
        {participantsOpen && (
          <aside
            aria-label="Ride participants"
            className="w3d-card absolute inset-x-3 bottom-3 z-20 md:left-auto md:right-3 md:w-96 max-h-[65%] rounded-3xl border border-white/80 dark:border-white/10 bg-white/95 dark:bg-slate-900/95 backdrop-blur-2xl shadow-2xl flex flex-col overflow-hidden"
            data-testid="group-ride-participant-panel"
          >
            <div className="px-4 py-3 border-b border-slate-200/70 dark:border-slate-800 w3d-divider-bottom flex items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-bold text-slate-900 dark:text-white">
                  Participants ({capacity.label})
                </h2>
                <p className="w3d-muted text-[11px] text-slate-500 dark:text-slate-400">
                  {liveCounts.live} live · {liveCounts.stale} stale · Select a rider for details
                </p>
              </div>
              <button
                type="button"
                onClick={() => setParticipantsOpen(false)}
                aria-label="Collapse participant panel"
                className="w3d-btn-secondary w-11 h-11 rounded-xl flex items-center justify-center text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <ChevronDown className="w-5 h-5" />
              </button>
            </div>

            <div className="p-3 overflow-y-auto space-y-2">
              {visibleParticipants.map((participant) => {
                const isSelected = participant.userId === selectedParticipant?.userId;
                const pTransport = getTransportCategoryOption(participant.transportCategory);
                const pFreshness =
                  freshnessByUserId.get(participant.userId) ??
                  classifyGroupRideLocationFreshness(null, effectiveNowMs);
                const markerColor = getParticipantColor(participant);
                return (
                  <button
                    key={participant.userId}
                    type="button"
                    onClick={() => setSelectedParticipantId(participant.userId)}
                    className={`w-full min-h-[52px] p-3 rounded-2xl border text-left transition-all flex items-center gap-3 ${
                      isSelected
                        ? 'w3d-row-selected border-blue-500 bg-blue-50/90 dark:bg-blue-950/60'
                        : 'w3d-row-card border-slate-200/80 dark:border-slate-800 bg-white/80 dark:bg-slate-950/50'
                    }`}
                    data-testid={`live-participant-row-${participant.userId}`}
                  >
                    <div
                      className="w-9 h-9 rounded-xl text-white flex items-center justify-center shrink-0"
                      style={{
                        backgroundColor:
                          pFreshness.freshness === 'stale' ? '#64748B' : markerColor,
                        opacity: pFreshness.freshness === 'unavailable' ? 0.55 : 1,
                      }}
                    >
                      <GroupRideTransportIcon category={participant.transportCategory} className="w-4 h-4" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="text-xs sm:text-sm font-semibold text-slate-900 dark:text-white truncate">
                        {participant.displayName}
                        {participant.isCurrentUser && participant.displayName !== 'You' ? ' (You)' : ''}
                      </p>
                      <p className="w3d-muted text-[11px] text-slate-500 dark:text-slate-400 truncate">
                        {participant.role === 'leader' ? 'Leader' : participant.role === 'sweep' ? 'Sweep' : 'Rider'} · {pTransport.shortLabel} ·{' '}
                        <span
                          className={
                            pFreshness.freshness === 'live'
                              ? 'text-emerald-700 dark:text-emerald-400 font-medium'
                              : pFreshness.freshness === 'stale'
                                ? 'text-amber-700 dark:text-amber-400 font-medium'
                                : ''
                          }
                        >
                          {pFreshness.label}
                        </span>
                      </p>
                    </div>
                    {participant.role === 'leader' && (
                      <Shield className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
                    )}
                  </button>
                );
              })}

              {/* Selected Participant Information Slot */}
              <div
                className="w3d-surface-secondary rounded-2xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/90 dark:bg-slate-950/70 p-3 text-xs space-y-1.5"
                data-testid="group-ride-selected-participant-info"
              >
                {selectedParticipant ? (
                  <>
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="font-semibold text-slate-900 dark:text-white truncate">
                          Selected: {selectedParticipant.displayName}
                        </p>
                        <p className="w3d-muted text-slate-600 dark:text-slate-300">
                          Role: {selectedParticipant.role === 'leader' ? 'Ride Leader' : selectedParticipant.role === 'sweep' ? 'Sweep' : 'Rider'} · Vehicle: {getTransportCategoryOption(selectedParticipant.transportCategory).label}
                        </p>
                      </div>
                      {selectedLocation && (
                        <button
                          type="button"
                          onClick={() => handleFocusParticipant(selectedParticipant.userId)}
                          className="shrink-0 min-h-[32px] px-2.5 py-1 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-[11px] font-semibold inline-flex items-center gap-1"
                          data-testid="group-ride-focus-participant-btn"
                        >
                          <Navigation className="w-3 h-3" />
                          <span>Locate</span>
                        </button>
                      )}
                    </div>
                    <p className="w3d-muted text-slate-500 dark:text-slate-400">
                      Status: {selectedFreshness?.label ?? 'Waiting for GPS'}
                      {selectedLocation && formatSpeedKmh(selectedLocation.speedMps)
                        ? ` · ${formatSpeedKmh(selectedLocation.speedMps)}`
                        : ''}
                      {selectedLocation && selectedLocation.accuracyMeters !== null
                        ? ` · ±${Math.round(selectedLocation.accuracyMeters)}m`
                        : ''}
                    </p>
                  </>
                ) : (
                  <p className="w3d-muted text-slate-500 dark:text-slate-400">
                    Select a participant above to view role and live location details.
                  </p>
                )}
              </div>
            </div>
          </aside>
        )}
        {alertsOpen && (
          <GroupRideAlertsHistoryPanel
            ride={ride}
            currentUserId={currentUserId}
            alerts={alerts}
            nowMs={effectiveAlertsNowMs}
            isLoading={isLoadingAlerts}
            syncError={alertSyncError}
            acknowledgingIds={acknowledgingAlertIds}
            resolvingIds={resolvingAlertIds}
            onClose={() => setAlertsOpen(false)}
            onRefresh={() => onRefreshAlerts?.()}
            onAcknowledge={(alertId) => {
              void onAcknowledgeAlert?.(alertId);
            }}
            onRequestResolveSos={(alert) => setSosToResolve(alert)}
            onLocateAlert={handleLocateAlert}
          />
        )}
      </div>

      {/* Bottom Controls: Participant Drawer Trigger + Alerts Drawer + Fuel/Break/Help/SOS + End Ride */}
      <footer className="w3d-topbar w3d-topbar-footer relative z-20 shrink-0 px-3 pt-2.5 pb-[calc(env(safe-area-inset-bottom,0px)+12px)] bg-white/90 dark:bg-slate-900/90 backdrop-blur-xl border-t border-slate-200/80 dark:border-white/10 space-y-2.5">
        <div className="max-w-4xl mx-auto space-y-2.5">
          {/* Quick Status Alerts: Fuel, Break, Help, SOS */}
          <div className="grid grid-cols-4 gap-2" role="group" aria-label="Convoy quick alerts">
            {ALERT_OPTIONS.map(({ kind, label, icon: Icon, buttonClass }) => {
              const isSendingThis = alertSendingKind === kind;
              const isBusy = Boolean(alertSendingKind);
              return (
                <button
                  key={kind}
                  type="button"
                  disabled={isBusy}
                  aria-busy={isSendingThis}
                  onClick={() => handleAlertAction(kind)}
                  className={`min-h-[44px] px-2 py-2 rounded-2xl text-xs font-semibold transition-all flex items-center justify-center gap-1.5 whitespace-nowrap disabled:opacity-60 disabled:cursor-not-allowed ${buttonClass}`}
                  data-testid={`group-ride-alert-${kind}-btn`}
                >
                  <Icon className="w-4 h-4 shrink-0" />
                  <span>{isSendingThis ? 'Sending...' : label}</span>
                </button>
              );
            })}
          </div>

          {/* Participant Panel Toggle, Alerts History Toggle & End Ride Control */}
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setAlertsOpen(false);
                setParticipantsOpen((open) => !open);
              }}
              aria-expanded={participantsOpen}
              className="w3d-btn-secondary flex-1 min-h-[44px] px-3 py-2 rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-xs sm:text-sm font-semibold text-slate-900 dark:text-white flex items-center justify-between gap-2 whitespace-nowrap"
              data-testid="group-ride-participants-toggle-btn"
            >
              <span className="inline-flex items-center gap-1.5">
                <UsersRound className="w-4 h-4 shrink-0" />
                <span>Riders ({capacity.label})</span>
              </span>
              {participantsOpen ? (
                <ChevronDown className="w-4 h-4 shrink-0" />
              ) : (
                <ChevronUp className="w-4 h-4 shrink-0" />
              )}
            </button>

            <button
              type="button"
              onClick={() => {
                setParticipantsOpen(false);
                setAlertsOpen((open) => !open);
              }}
              aria-expanded={alertsOpen}
              className={`min-h-[44px] px-3 py-2 rounded-2xl border text-xs sm:text-sm font-semibold flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors ${
                hasActiveSos
                  ? 'bg-rose-600 hover:bg-rose-700 border-rose-500 text-white'
                  : 'w3d-btn-secondary border-slate-200 dark:border-slate-700 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-900 dark:text-white'
              }`}
              data-testid="group-ride-alerts-toggle-btn"
            >
              <Bell className="w-4 h-4 shrink-0" />
              <span>Alerts</span>
              {activeAlertCount > 0 && (
                <span
                  className={`px-1.5 py-0.5 rounded-full text-[10px] font-bold leading-none ${
                    hasActiveSos
                      ? 'bg-white text-rose-700'
                      : 'bg-amber-500 text-white'
                  }`}
                  data-testid="group-ride-alerts-active-count"
                >
                  {activeAlertCount}
                </span>
              )}
            </button>

            <button
              type="button"
              disabled={isEndingRide}
              onClick={() => setEndConfirmOpen(true)}
              className="w3d-btn-danger-soft min-h-[44px] px-3.5 py-2 rounded-2xl border border-rose-200/80 dark:border-rose-900/60 bg-rose-50 dark:bg-rose-950/50 hover:bg-rose-100 dark:hover:bg-rose-950/70 disabled:opacity-60 text-xs sm:text-sm font-semibold text-rose-700 dark:text-rose-200 whitespace-nowrap shrink-0"
              data-testid="group-ride-end-btn"
            >
              {isEndingRide
                ? isLeader
                  ? 'Ending…'
                  : 'Leaving…'
                : isLeader
                  ? 'End Ride'
                  : 'Leave Ride'}
            </button>
          </div>
        </div>
      </footer>

      <ConfirmDialog
        open={sosConfirmOpen}
        title="Send SOS Alert to Group Ride?"
        description="This immediately sends a high-priority SOS alert ONLY to active participants of this Group Ride with your latest valid location (if available). It does NOT contact police, ambulance, fire, or any external emergency services."
        confirmLabel={alertSendingKind === 'sos' ? 'Sending SOS...' : 'Send SOS Alert'}
        cancelLabel="Cancel"
        destructive
        onConfirm={() => {
          setSosConfirmOpen(false);
          setStatusFeedback(null);
          onClearAlertFeedback?.();
          onClearAlertError?.();
          if (!onSendAlert) {
            setStatusFeedback('Alerts are unavailable right now.');
            return;
          }
          void onSendAlert('sos');
        }}
        onCancel={() => setSosConfirmOpen(false)}
      />

      <ConfirmDialog
        open={Boolean(sosToResolve)}
        title="Mark SOS Emergency Resolved?"
        description={
          sosToResolve
            ? `This explicitly resolves ${sosToResolve.senderDisplayName}'s SOS emergency for all active ride participants. Only resolve once the emergency is confirmed safe.`
            : ''
        }
        confirmLabel="Resolve SOS"
        cancelLabel="Keep Active"
        onConfirm={() => {
          const target = sosToResolve;
          setSosToResolve(null);
          if (!target || !onResolveSosAlert) return;
          void onResolveSosAlert(target.id);
        }}
        onCancel={() => setSosToResolve(null)}
      />

      <ConfirmDialog
        open={endConfirmOpen}
        title={isLeader ? 'End this Group Ride?' : 'Leave this Group Ride?'}
        description={
          isLeader
            ? 'This ends the Group Ride for all participants and saves your local track.'
            : 'You will leave this active Group Ride, save your local track, and return to the Group Ride dashboard.'
        }
        confirmLabel={
          isEndingRide
            ? isLeader
              ? 'Ending…'
              : 'Leaving…'
            : isLeader
              ? 'End Ride'
              : 'Leave Ride'
        }
        destructive
        onConfirm={() => {
          if (isEndingRide) return;
          setEndConfirmOpen(false);
          const action = isLeader ? onEndRide : (onLeaveRide ?? onEndRide);
          void Promise.resolve(action()).catch((err: unknown) => {
            setStatusFeedback(
              err instanceof Error ? err.message : 'Unable to update ride state right now.'
            );
          });
        }}
        onCancel={() => setEndConfirmOpen(false)}
      />
    </section>
  );
};
