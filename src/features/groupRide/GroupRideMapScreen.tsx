import React, { useEffect, useRef, useState } from 'react';
import {
  AlertOctagon,
  ArrowLeft,
  ChevronDown,
  ChevronUp,
  Coffee,
  Crosshair,
  Fuel,
  HelpCircle,
  Radio,
  Shield,
  UsersRound,
  WifiOff,
} from 'lucide-react';
import { Map as MapLibreMap, setWorkerUrl } from 'maplibre-gl';
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import type { ThemeMode } from '../../types/settings';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { useAndroidBackHandler } from '../../utils/androidBackNavigation';
import type {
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
  onRequestLocationPermission?: () => void;
  onRetryRecording?: () => void;
  onBack: () => void;
  onEndRide: () => Promise<void> | void;
  onLeaveRide?: () => Promise<void> | void;
}

const ALERT_OPTIONS: Array<{
  kind: GroupRideAlertKind;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  notice: string;
}> = [
  {
    kind: 'fuel',
    label: 'Fuel',
    icon: Fuel,
    notice: 'Fuel stop alerts activate once live convoy telemetry connects in Phase 5.',
  },
  {
    kind: 'break',
    label: 'Break',
    icon: Coffee,
    notice: 'Rest break alerts activate once live convoy telemetry connects in Phase 5.',
  },
  {
    kind: 'help',
    label: 'Help',
    icon: HelpCircle,
    notice: 'Assistance alerts activate once live convoy telemetry connects in Phase 5.',
  },
  {
    kind: 'sos',
    label: 'SOS',
    icon: AlertOctagon,
    notice: 'SOS alert escalation activates in Phase 5. No emergency alert has been dispatched.',
  },
];

export const GroupRideMapScreen: React.FC<GroupRideMapScreenProps> = ({
  ride,
  currentUserId,
  theme,
  localRecordingActive = false,
  recordingError = null,
  trackingStatus = INITIAL_GROUP_RIDE_TRACKING_STATUS,
  onRequestLocationPermission,
  onRetryRecording,
  onBack,
  onEndRide,
  onLeaveRide,
}) => {
  const mapContainerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<MapLibreMap | null>(null);

  const [participantsOpen, setParticipantsOpen] = useState(false);
  const [followEnabled, setFollowEnabled] = useState(true);
  const [selectedParticipantId, setSelectedParticipantId] = useState<string | null>(
    ride.participants[0]?.userId ?? null
  );
  const [statusFeedback, setStatusFeedback] = useState<string | null>(null);
  const [sosConfirmOpen, setSosConfirmOpen] = useState(false);
  const [endConfirmOpen, setEndConfirmOpen] = useState(false);
  const [tilesUnavailable, setTilesUnavailable] = useState(false);

  const isLeader = canManageLobby(ride, currentUserId);
  const visibleParticipants = enforceLobbyParticipantCap(
    ride.participants,
    ride.maxParticipants
  );
  const capacity = resolveLobbyCapacitySummary(
    visibleParticipants.length,
    ride.maxParticipants
  );
  const transport = getTransportCategoryOption(ride.transportCategory);
  const selectedParticipant: GroupRideParticipant | null =
    visibleParticipants.find((p) => p.userId === selectedParticipantId) ?? null;

  const effectivePhase =
    trackingStatus.phase === 'idle' && localRecordingActive
      ? 'acquiring'
      : trackingStatus.phase;

  const statusPresentation = (() => {
    switch (effectivePhase) {
      case 'active':
        return {
          badgeLabel: 'GPS active',
          badgeClass:
            'text-emerald-800 dark:text-emerald-200 bg-emerald-50/90 dark:bg-emerald-950/60 border-emerald-200/80 dark:border-emerald-800/60',
          title: 'Recording ride locally',
          description:
            trackingStatus.sampleCount > 0
              ? `${trackingStatus.sampleCount} GPS ${trackingStatus.sampleCount === 1 ? 'point' : 'points'} saved on this device, separate from solo Journeys.`
              : 'GPS signal active. Saving points locally on this device, separate from solo Journeys.',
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
            'Grant location permission so ChaTrack can record GPS points for this Group Ride locally.',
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
        return {
          badgeLabel: 'GPS waiting',
          badgeClass:
            'text-amber-800 dark:text-amber-200 bg-amber-50/90 dark:bg-amber-950/60 border-amber-200/80 dark:border-amber-800/60 w3d-status-warning',
          title: 'Waiting for live GPS & group sync',
          description: localRecordingActive
            ? 'Local recording is armed and will save points as soon as a GPS fix arrives.'
            : 'Ride membership is active. Local GPS recording starts once location tracking confirms.',
        };
    }
  })();

  useAndroidBackHandler(() => {
    if (participantsOpen) {
      setParticipantsOpen(false);
      return true;
    }
    onBack();
    return true;
  }, true, 25);

  useEffect(() => {
    const container = mapContainerRef.current;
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
        layers: [
          {
            id: 'osm-base',
            type: 'raster',
            source: 'osm',
            paint:
              theme === 'dark'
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
            'circle-radius': 8.5,
            'circle-color': '#2563EB',
            'circle-stroke-width': 3,
            'circle-stroke-color': '#FFFFFF',
          },
        });
      }
    };

    map.once('load', () => {
      map.resize();
      installRiderLayers();
    });

    map.on('dragstart', () => {
      setFollowEnabled(false);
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
      window.cancelAnimationFrame(rafId);
      resizeObserver?.disconnect();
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

  const handleFollowRecenter = () => {
    setFollowEnabled(true);
    setStatusFeedback(
      'Follow mode armed. Waiting for native GPS coordinates in the next implementation phase.'
    );
  };

  const handleAlertAction = (kind: GroupRideAlertKind) => {
    if (kind === 'sos') {
      setSosConfirmOpen(true);
      return;
    }
    const found = ALERT_OPTIONS.find((item) => item.kind === kind);
    if (found) setStatusFeedback(found.notice);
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

        {/* Top Map Overlay Notices: Honest Waiting / Initialization State */}
        <div className="absolute top-3 left-3 right-16 z-10 space-y-2 pointer-events-none">
          <div
            role="status"
            className="w3d-card pointer-events-auto max-w-md rounded-2xl border border-white/80 dark:border-white/10 bg-white/90 dark:bg-slate-900/90 backdrop-blur-xl shadow-lg p-3 text-xs text-slate-700 dark:text-slate-200"
            data-testid="group-ride-waiting-state"
          >
            <p className="font-semibold text-slate-900 dark:text-white">
              {statusPresentation.title}
            </p>
            <p className="w3d-muted mt-0.5 leading-relaxed text-slate-600 dark:text-slate-400">
              {statusPresentation.description}
            </p>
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
              <span>Map tiles unavailable offline. Coordinate layers remain ready.</span>
            </div>
          )}

          {statusFeedback && (
            <div
              role="status"
              className="w3d-status-info pointer-events-auto max-w-md rounded-2xl border border-blue-200/80 dark:border-blue-800/70 bg-blue-50/95 dark:bg-blue-950/90 p-2.5 text-xs text-blue-950 dark:text-blue-100 shadow-md"
              data-testid="group-ride-action-feedback"
            >
              {statusFeedback}
            </div>
          )}
        </div>

        {/* Map Follow / Recenter Control */}
        <button
          type="button"
          onClick={handleFollowRecenter}
          aria-pressed={followEnabled}
          aria-label="Follow and recenter map"
          className={`w3d-map-btn absolute right-3 top-3 z-10 w-11 h-11 rounded-2xl border shadow-md flex items-center justify-center transition-colors ${
            followEnabled
              ? 'bg-blue-600 text-white border-blue-500'
              : 'bg-white/95 dark:bg-slate-900/95 text-slate-700 dark:text-slate-200 border-slate-200 dark:border-slate-700'
          }`}
          data-testid="group-ride-follow-btn"
        >
          <Crosshair className="w-5 h-5" />
        </button>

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
                  Leader &amp; sweep roles · Select a rider for details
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
                    <div className="w3d-surface-secondary w-9 h-9 rounded-xl bg-blue-50 dark:bg-blue-950/60 text-blue-600 dark:text-blue-300 flex items-center justify-center shrink-0">
                      <GroupRideTransportIcon category={participant.transportCategory} className="w-4 h-4" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="text-xs sm:text-sm font-semibold text-slate-900 dark:text-white truncate">
                        {participant.displayName}
                        {participant.isCurrentUser && participant.displayName !== 'You' ? ' (You)' : ''}
                      </p>
                      <p className="w3d-muted text-[11px] text-slate-500 dark:text-slate-400 truncate">
                        {participant.role === 'leader' ? 'Leader' : participant.role === 'sweep' ? 'Sweep' : 'Rider'} · {pTransport.shortLabel}
                      </p>
                    </div>
                    {participant.role === 'leader' && (
                      <Shield className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
                    )}
                  </button>
                );
              })}

              {/* Selected Participant Information Slot */}
              <div
                className="w3d-surface-secondary rounded-2xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/90 dark:bg-slate-950/70 p-3 text-xs space-y-1"
                data-testid="group-ride-selected-participant-info"
              >
                {selectedParticipant ? (
                  <>
                    <p className="font-semibold text-slate-900 dark:text-white">
                      Selected: {selectedParticipant.displayName}
                    </p>
                    <p className="w3d-muted text-slate-600 dark:text-slate-300">
                      Role: {selectedParticipant.role === 'leader' ? 'Ride Leader' : selectedParticipant.role === 'sweep' ? 'Sweep' : 'Rider'} · Vehicle: {getTransportCategoryOption(selectedParticipant.transportCategory).label}
                    </p>
                    <p className="w3d-muted text-slate-500 dark:text-slate-400">
                      Telemetry: Waiting for live GPS fix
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
      </div>

      {/* Bottom Controls: Participant Drawer Trigger + Fuel/Break/Help/SOS + End Ride */}
      <footer className="w3d-topbar w3d-topbar-footer relative z-20 shrink-0 px-3 pt-2.5 pb-[calc(env(safe-area-inset-bottom,0px)+12px)] bg-white/90 dark:bg-slate-900/90 backdrop-blur-xl border-t border-slate-200/80 dark:border-white/10 space-y-2.5">
        <div className="max-w-4xl mx-auto space-y-2.5">
          {/* Quick Status Alerts: Fuel, Break, Help, SOS */}
          <div className="grid grid-cols-4 gap-2" role="group" aria-label="Convoy quick alerts">
            {ALERT_OPTIONS.map(({ kind, label, icon: Icon }) => {
              const isSos = kind === 'sos';
              return (
                <button
                  key={kind}
                  type="button"
                  onClick={() => handleAlertAction(kind)}
                  className={`min-h-[44px] px-2 py-2 rounded-2xl text-xs font-semibold transition-all flex items-center justify-center gap-1.5 whitespace-nowrap ${
                    isSos
                      ? 'w3d-btn-danger bg-rose-600 hover:bg-rose-700 text-white shadow-sm'
                      : 'w3d-btn-secondary bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100 border border-slate-200/80 dark:border-slate-700'
                  }`}
                  data-testid={`group-ride-alert-${kind}-btn`}
                >
                  <Icon className="w-4 h-4 shrink-0" />
                  <span>{label}</span>
                </button>
              );
            })}
          </div>

          {/* Participant Panel Toggle & End Ride Control */}
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={() => setParticipantsOpen((open) => !open)}
              aria-expanded={participantsOpen}
              className="w3d-btn-secondary flex-1 min-h-[44px] px-4 py-2 rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-xs sm:text-sm font-semibold text-slate-900 dark:text-white flex items-center justify-between gap-2 whitespace-nowrap"
              data-testid="group-ride-participants-toggle-btn"
            >
              <span className="inline-flex items-center gap-2">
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
              onClick={() => setEndConfirmOpen(true)}
              className="w3d-btn-danger-soft min-h-[44px] px-4 py-2 rounded-2xl border border-rose-200/80 dark:border-rose-900/60 bg-rose-50 dark:bg-rose-950/50 hover:bg-rose-100 dark:hover:bg-rose-950/70 text-xs sm:text-sm font-semibold text-rose-700 dark:text-rose-200 whitespace-nowrap shrink-0"
              data-testid="group-ride-end-btn"
            >
              {isLeader ? 'End Ride' : 'Leave Ride'}
            </button>
          </div>
        </div>
      </footer>

      <ConfirmDialog
        open={sosConfirmOpen}
        title="SOS Alert"
        description="Emergency SOS alert broadcasting to group riders activates once live GPS convoy sync connects in Phase 5. No alert has been sent."
        confirmLabel="Understood"
        cancelLabel="Close"
        onConfirm={() => {
          setSosConfirmOpen(false);
          setStatusFeedback(ALERT_OPTIONS[3].notice);
        }}
        onCancel={() => setSosConfirmOpen(false)}
      />

      <ConfirmDialog
        open={endConfirmOpen}
        title={isLeader ? 'End this Group Ride?' : 'Leave this Group Ride?'}
        description={
          isLeader
            ? 'This ends the Group Ride for all participants.'
            : 'You will leave this active Group Ride and return to the Group Ride dashboard.'
        }
        confirmLabel={isLeader ? 'End Ride' : 'Leave Ride'}
        destructive
        onConfirm={() => {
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
