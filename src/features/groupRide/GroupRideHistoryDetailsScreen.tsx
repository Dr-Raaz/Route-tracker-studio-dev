import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Info,
  MapPin,
  Shield,
  Trash2,
  UsersRound,
} from 'lucide-react';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { JourneyMap, type JourneyMapHandle } from '../map/JourneyMap';
import { PlaybackControls } from '../playback/PlaybackControls';
import { RouteInspectorPopup } from '../playback/RouteInspectorPopup';
import {
  groupRideLocalHistoryStore,
  type GroupRideLocalRecord,
  type GroupRideLocalSample,
} from '../../services/groupRide/groupRideLocalHistoryStore';
import type {
  GeoCoordinate,
  PlaybackSpeed,
  RouteInspectionResult,
} from '../../types/journey';
import type { DistanceUnit, ThemeMode } from '../../types/settings';
import { useAndroidBackHandler } from '../../utils/androidBackNavigation';
import { formatDateTimeFull } from '../../utils/format';
import { inspectRouteAtCoordinate } from '../../utils/geo';
import { getPlaybackFrameAtElapsed } from '../../utils/playback';
import {
  classifyGroupRideRecordStatus,
  computeGroupRideHistoryStats,
  deduplicateAndFilterGroupRideSamples,
  formatCoordinateLabel,
  formatHistoryDistance,
  formatHistoryDuration,
  formatHistorySpeed,
  type GroupRideBadgeTone,
} from './groupRideHistoryLogic';
import { getTransportCategoryOption } from './groupRideLogic';
import { GroupRideTransportIcon } from './GroupRideTransportIcon';

const DETAILS_BADGE_CLASSES: Record<GroupRideBadgeTone, string> = {
  success:
    'bg-emerald-50 text-emerald-700 border-emerald-200/80 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800/70',
  warning:
    'bg-amber-50 text-amber-800 border-amber-200/80 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800/70',
  info:
    'bg-blue-50 text-blue-700 border-blue-200/80 dark:bg-blue-950/60 dark:text-blue-300 dark:border-blue-800/70',
  neutral:
    'bg-slate-100 text-slate-600 border-slate-200/80 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700',
};

interface GroupRideHistoryDetailsScreenProps {
  rideId: string;
  userId: string | null;
  activeRecordingRideId?: string | null;
  theme: ThemeMode;
  unit: DistanceUnit;
  onBack: () => void;
  onFinalizeInterruptedRecord?: (rideId: string) => Promise<void>;
  onDeleteRecord: (rideId: string) => Promise<void>;
}

export const GroupRideHistoryDetailsScreen: React.FC<
  GroupRideHistoryDetailsScreenProps
> = ({
  rideId,
  userId,
  activeRecordingRideId = null,
  theme,
  unit,
  onBack,
  onFinalizeInterruptedRecord,
  onDeleteRecord,
}) => {
  const mapRef = useRef<JourneyMapHandle | null>(null);
  const [record, setRecord] = useState<GroupRideLocalRecord | null>(null);
  const [samples, setSamples] = useState<GroupRideLocalSample[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [isFinalizing, setIsFinalizing] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);

  // Playback state
  const [isPlaying, setIsPlaying] = useState(false);
  const [playbackActive, setPlaybackActive] = useState(false);
  const [speed, setSpeed] = useState<PlaybackSpeed>(1);
  const [elapsedMs, setElapsedMs] = useState(0);

  // Route inspection state
  const [inspection, setInspection] = useState<RouteInspectionResult | null>(null);
  const [activeVisitIndex, setActiveVisitIndex] = useState(0);

  const elapsedRef = useRef(0);
  const speedRef = useRef<PlaybackSpeed>(1);
  speedRef.current = speed;
  const isPlayingRef = useRef(false);
  isPlayingRef.current = isPlaying;

  useAndroidBackHandler(() => {
    if (confirmDeleteOpen) {
      setConfirmDeleteOpen(false);
      return true;
    }
    onBack();
    return true;
  }, true, 20);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setLoadError(null);
    setIsPlaying(false);
    setPlaybackActive(false);
    setElapsedMs(0);
    elapsedRef.current = 0;
    setInspection(null);

    if (!userId) {
      setRecord(null);
      setSamples([]);
      setLoadError('Sign in to view your saved Group Ride history.');
      setLoading(false);
      return () => {
        active = false;
      };
    }

    Promise.all([
      groupRideLocalHistoryStore.getRecord(rideId, userId),
      groupRideLocalHistoryStore.getSamples(rideId, userId),
    ])
      .then(([loadedRecord, loadedSamples]) => {
        if (!active) return;
        if (!loadedRecord) {
          setLoadError('This Group Ride record was not found in local device storage.');
        } else {
          setRecord(loadedRecord);
          setSamples(loadedSamples);
        }
      })
      .catch((err) => {
        if (active) {
          setLoadError(
            err instanceof Error ? err.message : 'Failed to load Group Ride record.'
          );
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [rideId, userId]);

  const filteredResult = useMemo(
    () => deduplicateAndFilterGroupRideSamples(samples),
    [samples]
  );
  const filteredPoints = filteredResult.acceptedPoints;

  // Strictly render ONLY actual valid locally recorded GPS samples (never fabricate
  // routes or reconstruct from live-location snapshots or stale preview caches).
  const routeCoordinates = useMemo<[number, number][]>(
    () => filteredPoints.map((p) => [p.sample.longitude, p.sample.latitude]),
    [filteredPoints]
  );

  const computedStats = useMemo(() => {
    if (!record) return null;
    const isActivelyRecording =
      record.status === 'recording' && activeRecordingRideId === record.rideId;
    return computeGroupRideHistoryStats({
      startedAtMs: record.startedAtMs,
      endedAtMs: record.endedAtMs,
      status: record.status,
      isActivelyRecording,
      samples,
    });
  }, [record, activeRecordingRideId, samples]);

  const startCoord = computedStats?.startLocation ?? null;
  const finishCoord = computedStats?.endLocation ?? null;

  const totalDurationMs = useMemo(() => {
    if (filteredPoints.length < 2) return 0;
    return Math.max(
      0,
      filteredPoints[filteredPoints.length - 1].sample.timestamp -
        filteredPoints[0].sample.timestamp
    );
  }, [filteredPoints]);

  const currentPlaybackFrame = useMemo(
    () => getPlaybackFrameAtElapsed(filteredPoints, elapsedMs),
    [filteredPoints, elapsedMs]
  );

  useEffect(() => {
    if (!isPlaying || filteredPoints.length < 2 || totalDurationMs === 0) return;

    let rafId = 0;
    let lastFrameTime = performance.now();
    let lastUiSyncTime = lastFrameTime;

    const tick = (now: number) => {
      if (!isPlayingRef.current) return;
      const dtReal = Math.min(100, Math.max(0, now - lastFrameTime));
      lastFrameTime = now;

      const nextElapsed = Math.min(
        totalDurationMs,
        elapsedRef.current + dtReal * speedRef.current
      );
      elapsedRef.current = nextElapsed;

      const frame = getPlaybackFrameAtElapsed(filteredPoints, nextElapsed);
      if (frame) {
        mapRef.current?.updatePlaybackOverlay({
          progressiveCoordinates: frame.progressiveCoordinates,
          markerCoordinate: [frame.longitude, frame.latitude],
        });
      }

      if (now - lastUiSyncTime >= 66 || nextElapsed >= totalDurationMs) {
        lastUiSyncTime = now;
        setElapsedMs(nextElapsed);
      }

      if (nextElapsed >= totalDurationMs) {
        setIsPlaying(false);
        return;
      }

      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [isPlaying, filteredPoints, totalDurationMs]);

  const handleTogglePlay = useCallback(() => {
    if (totalDurationMs === 0) return;
    setPlaybackActive(true);
    if (!isPlaying && elapsedRef.current >= totalDurationMs) {
      elapsedRef.current = 0;
      setElapsedMs(0);
    }
    setIsPlaying((prev) => !prev);
  }, [isPlaying, totalDurationMs]);

  const handleRestart = useCallback(() => {
    if (totalDurationMs === 0) return;
    setPlaybackActive(true);
    elapsedRef.current = 0;
    setElapsedMs(0);
    const frame = getPlaybackFrameAtElapsed(filteredPoints, 0);
    if (frame) {
      mapRef.current?.updatePlaybackOverlay({
        progressiveCoordinates: frame.progressiveCoordinates,
        markerCoordinate: [frame.longitude, frame.latitude],
      });
    }
    setIsPlaying(true);
  }, [filteredPoints, totalDurationMs]);

  const handleSeek = useCallback(
    (nextElapsed: number) => {
      if (totalDurationMs === 0) return;
      setPlaybackActive(true);
      const clamped = Math.max(0, Math.min(totalDurationMs, nextElapsed));
      elapsedRef.current = clamped;
      setElapsedMs(clamped);
      const frame = getPlaybackFrameAtElapsed(filteredPoints, clamped);
      if (frame) {
        mapRef.current?.updatePlaybackOverlay({
          progressiveCoordinates: frame.progressiveCoordinates,
          markerCoordinate: [frame.longitude, frame.latitude],
        });
      }
    },
    [filteredPoints, totalDurationMs]
  );

  const handleRouteCoordinateClick = useCallback(
    (coord: GeoCoordinate) => {
      if (filteredPoints.length === 0) return;
      const result = inspectRouteAtCoordinate(filteredPoints, coord, 450);
      if (result && result.visits.length > 0) {
        setInspection(result);
        setActiveVisitIndex(0);
      }
    },
    [filteredPoints]
  );

  const handleJumpPlaybackToTimestamp = useCallback(
    (timestamp: number) => {
      if (filteredPoints.length === 0) return;
      const startTs = filteredPoints[0].sample.timestamp;
      handleSeek(timestamp - startTs);
    },
    [filteredPoints, handleSeek]
  );

  const inspectedCoord = useMemo(() => {
    if (!inspection || inspection.visits.length === 0) return null;
    const visit =
      inspection.visits[
        Math.max(0, Math.min(inspection.visits.length - 1, activeVisitIndex))
      ];
    return { latitude: visit.latitude, longitude: visit.longitude };
  }, [inspection, activeVisitIndex]);

  const handleDelete = async () => {
    setActionError(null);
    try {
      await onDeleteRecord(rideId);
      onBack();
    } catch (err) {
      setActionError(
        err instanceof Error
          ? err.message
          : 'Could not delete this local Group Ride record.'
      );
    }
  };

  const handleFinalizeInterrupted = async () => {
    if (!onFinalizeInterruptedRecord || !userId) return;
    setActionError(null);
    setIsFinalizing(true);
    try {
      await onFinalizeInterruptedRecord(rideId);
      const [reloadedRecord, reloadedSamples] = await Promise.all([
        groupRideLocalHistoryStore.getRecord(rideId, userId),
        groupRideLocalHistoryStore.getSamples(rideId, userId),
      ]);
      if (reloadedRecord) setRecord(reloadedRecord);
      setSamples(reloadedSamples);
    } catch (err) {
      setActionError(
        err instanceof Error
          ? err.message
          : 'Could not finalize this interrupted recording.'
      );
    } finally {
      setIsFinalizing(false);
    }
  };

  if (loading) {
    return (
      <div className="w3d-screen h-full w-full flex items-center justify-center bg-slate-50 dark:bg-slate-950 text-sm text-slate-600 dark:text-slate-400">
        <span className="w3d-canvas-muted">Loading Group Ride history…</span>
      </div>
    );
  }

  if (loadError || !record) {
    return (
      <div
        className="w3d-screen h-full w-full flex flex-col items-center justify-center p-6 bg-slate-50 dark:bg-slate-950 text-center"
        data-testid="group-ride-history-error"
      >
        <p className="w3d-danger-text text-sm text-rose-600 dark:text-rose-400">
          {loadError ?? 'Group Ride record not found.'}
        </p>
        <button
          type="button"
          onClick={onBack}
          className="w3d-btn-primary mt-4 min-h-[44px] px-5 py-2 rounded-xl bg-slate-900 dark:bg-white text-white dark:text-slate-900 text-sm font-medium"
        >
          Back to Group Ride
        </button>
      </div>
    );
  }

  const transport = getTransportCategoryOption(record.transportCategory);
  const roleLabel =
    record.role === 'leader' ? 'Leader' : record.role === 'sweep' ? 'Sweep' : 'Rider';
  const statusInfo = classifyGroupRideRecordStatus(record, activeRecordingRideId);
  const hasPlayableRoute = filteredPoints.length >= 2 && totalDurationMs > 0;
  const dateRangeLabel =
    record.endedAtMs !== null
      ? `${formatDateTimeFull(record.startedAtMs)} → ${formatDateTimeFull(record.endedAtMs)}`
      : statusInfo.isActivelyRecording
        ? `Started ${formatDateTimeFull(record.startedAtMs)} · In progress`
        : `Started ${formatDateTimeFull(record.startedAtMs)} · End time unavailable`;
  const effectiveBadgeLabel =
    computedStats?.completeness === 'no_gps'
      ? 'No GPS data'
      : computedStats?.completeness === 'incomplete'
        ? 'Limited GPS'
        : statusInfo.label;
  const effectiveBadgeTone: GroupRideBadgeTone =
    computedStats?.completeness === 'no_gps'
      ? 'neutral'
      : computedStats?.completeness === 'incomplete'
        ? 'warning'
        : statusInfo.tone;
  const mapInfoMessage = (() => {
    if (hasPlayableRoute) {
      if (computedStats?.completeness === 'interrupted') {
        return 'Partial route from saved local GPS points before recording was interrupted. Tap the route to inspect timestamps.';
      }
      return 'Private device Group Ride history. Tap the route to inspect timestamps or replay below.';
    }
    if (filteredPoints.length === 1) {
      return 'Only 1 valid GPS point was recorded for this ride. Distance and route line are unavailable.';
    }
    if (samples.length > 0 && filteredPoints.length === 0) {
      return 'Recorded GPS points could not be plotted because all samples were invalid or outliers.';
    }
    return 'No GPS track points were captured on this device for this ride.';
  })();

  return (
    <div
      className="w3d-screen h-full w-full flex flex-col pt-[10mm] md:pt-0 bg-slate-50 dark:bg-slate-950 overflow-hidden"
      data-testid="group-ride-history-details-screen"
    >
      {actionError && (
        <div
          role="alert"
          className="w3d-status-danger px-4 py-3 bg-rose-50 dark:bg-rose-950/60 border-b border-rose-200 dark:border-rose-800 text-sm text-rose-900 dark:text-rose-100"
        >
          {actionError}
        </div>
      )}

      {/* Header & Group Ride Summary */}
      <div className="w3d-topbar bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 px-4 sm:px-6 py-3 shrink-0 z-20">
        <div className="max-w-7xl mx-auto flex flex-col gap-3">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5 min-w-0">
              <button
                type="button"
                onClick={onBack}
                aria-label="Back to Group Ride"
                className="w3d-btn-secondary min-h-[44px] min-w-[44px] rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 flex items-center justify-center text-slate-700 dark:text-slate-200 transition-colors shrink-0"
                data-testid="group-ride-history-back-btn"
              >
                <ArrowLeft className="w-4 h-4" />
              </button>
              <div className="w3d-surface-secondary w-10 h-10 rounded-xl bg-blue-50 dark:bg-blue-950/60 text-blue-600 dark:text-blue-300 hidden sm:flex items-center justify-center shrink-0">
                <GroupRideTransportIcon
                  category={record.transportCategory}
                  className="w-5 h-5"
                />
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-2 min-w-0">
                  <h1 className="text-base sm:text-lg font-bold text-slate-900 dark:text-white truncate">
                    {record.name}
                  </h1>
                  <span
                    className={`px-2 py-0.5 rounded-full border text-[10px] font-semibold whitespace-nowrap shrink-0 ${DETAILS_BADGE_CLASSES[effectiveBadgeTone]}`}
                    data-testid="group-ride-history-status-badge"
                  >
                    {effectiveBadgeLabel}
                  </span>
                </div>
                <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400 truncate font-mono">
                  {record.groupUsername ? `@${record.groupUsername} · ` : ''}
                  {dateRangeLabel}
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={() => setConfirmDeleteOpen(true)}
              aria-label="Delete local Group Ride record"
              className="w3d-btn-secondary-danger min-h-[44px] min-w-[44px] px-3 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-rose-50 dark:hover:bg-rose-950/60 text-slate-600 dark:text-slate-300 hover:text-rose-600 dark:hover:text-rose-400 flex items-center justify-center gap-1.5 text-xs font-semibold transition-colors shrink-0"
              data-testid="group-ride-history-delete-btn"
            >
              <Trash2 className="w-4 h-4" />
              <span className="hidden sm:inline">Delete Local Copy</span>
            </button>
          </div>

          {statusInfo.isRecoverableInterrupted && (
            <div
              role="status"
              className="w3d-status-warning rounded-xl border border-amber-200/80 dark:border-amber-800/70 bg-amber-50/90 dark:bg-amber-950/45 px-3 py-2 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs text-amber-950 dark:text-amber-100"
              data-testid="group-ride-history-interrupted-banner"
            >
              <div className="flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0 text-amber-600 dark:text-amber-400" />
                <span>
                  This local recording was interrupted before ending cleanly. All {samples.length} saved GPS points are preserved.
                </span>
              </div>
              {onFinalizeInterruptedRecord && (
                <button
                  type="button"
                  disabled={isFinalizing}
                  onClick={() => {
                    void handleFinalizeInterrupted();
                  }}
                  className="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 disabled:opacity-60 text-white text-xs font-semibold whitespace-nowrap shrink-0"
                  data-testid="group-ride-history-finalize-btn"
                >
                  {isFinalizing ? 'Finalizing…' : 'Finalize Incomplete Record'}
                </button>
              )}
            </div>
          )}

          {/* Ride Role, Destination & Participants */}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-600 dark:text-slate-300">
            <span className="inline-flex items-center gap-1.5 font-medium">
              <Shield className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400 shrink-0" />
              <span>
                {roleLabel} · {transport.label}
              </span>
            </span>
            <span className="inline-flex items-center gap-1.5 font-medium">
              <UsersRound className="w-3.5 h-3.5 text-slate-500 shrink-0" />
              <span className="font-mono tabular-nums">
                {record.participantCount}{' '}
                {record.participantCount === 1 ? 'participant' : 'participants'}
              </span>
              {record.participantNames.length > 0 && (
                <span className="text-slate-500 dark:text-slate-400 truncate max-w-[260px]">
                  ({record.participantNames.join(', ')})
                </span>
              )}
            </span>
            {record.destination && (
              <span className="inline-flex items-center gap-1.5 truncate">
                <MapPin className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                <span>{record.destination}</span>
              </span>
            )}
          </div>

          {/* Stats Row */}
          <div className="w3d-divider-top flex flex-wrap items-center gap-x-6 gap-y-1.5 text-xs sm:text-sm pt-1 border-t border-slate-100 dark:border-slate-800">
            <div>
              <span className="w3d-muted text-slate-500 dark:text-slate-400">Distance: </span>
              <span className="font-mono tabular-nums font-semibold text-slate-900 dark:text-white">
                {formatHistoryDistance(computedStats?.distanceMeters, unit)}
              </span>
            </div>
            <div>
              <span className="w3d-muted text-slate-500 dark:text-slate-400">Duration: </span>
              <span className="font-mono tabular-nums font-semibold text-slate-900 dark:text-white">
                {formatHistoryDuration(computedStats?.durationMs)}
              </span>
            </div>
            <div>
              <span className="w3d-muted text-slate-500 dark:text-slate-400">Avg Speed: </span>
              <span className="font-mono tabular-nums font-semibold text-slate-900 dark:text-white">
                {formatHistorySpeed(computedStats?.averageSpeedMps, unit)}
              </span>
            </div>
            <div>
              <span className="w3d-muted text-slate-500 dark:text-slate-400">Max Speed: </span>
              <span className="font-mono tabular-nums font-semibold text-slate-900 dark:text-white">
                {formatHistorySpeed(computedStats?.maxSpeedMps, unit)}
              </span>
            </div>
            <div>
              <span className="w3d-muted text-slate-500 dark:text-slate-400">GPS Samples: </span>
              <span className="font-mono tabular-nums font-semibold text-slate-900 dark:text-white">
                {computedStats?.validSampleCount ?? 0}
                {(computedStats?.excludedSampleCount ?? 0) > 0
                  ? ` valid (${computedStats?.excludedSampleCount} filtered)`
                  : ''}
              </span>
            </div>
          </div>

          {/* Start / Finish Location Coordinates */}
          <div className="flex flex-wrap items-center gap-x-6 gap-y-1 text-xs text-slate-600 dark:text-slate-300">
            <div>
              <span className="w3d-muted text-slate-500 dark:text-slate-400">Start: </span>
              <span
                className="font-mono tabular-nums text-slate-800 dark:text-slate-200"
                data-testid="group-ride-history-start-coord"
              >
                {formatCoordinateLabel(startCoord)}
              </span>
            </div>
            <div>
              <span className="w3d-muted text-slate-500 dark:text-slate-400">Finish: </span>
              <span
                className="font-mono tabular-nums text-slate-800 dark:text-slate-200"
                data-testid="group-ride-history-finish-coord"
              >
                {formatCoordinateLabel(finishCoord)}
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Interactive Map + Route Replay */}
      <div className="relative flex-1 min-h-0">
        <JourneyMap
          ref={mapRef}
          theme={theme}
          mode={playbackActive && hasPlayableRoute ? 'playback' : 'details'}
          routeCoordinates={routeCoordinates}
          progressiveCoordinates={currentPlaybackFrame?.progressiveCoordinates ?? []}
          startCoordinate={startCoord}
          finishCoordinate={finishCoord}
          currentCoordinate={
            playbackActive && currentPlaybackFrame
              ? {
                  latitude: currentPlaybackFrame.latitude,
                  longitude: currentPlaybackFrame.longitude,
                }
              : null
          }
          inspectedCoordinate={inspectedCoord}
          onRouteCoordinateClick={handleRouteCoordinateClick}
        />

        <div className="absolute top-3 left-3 right-16 sm:right-auto z-20 max-w-sm pointer-events-none">
          {inspection ? (
            <div className="pointer-events-auto">
              <RouteInspectorPopup
                inspection={inspection}
                activeVisitIndex={activeVisitIndex}
                unit={unit}
                onChangeVisit={setActiveVisitIndex}
                onJumpPlaybackToTimestamp={handleJumpPlaybackToTimestamp}
                onClose={() => setInspection(null)}
              />
            </div>
          ) : (
            <div className="w3d-card px-3.5 py-2 rounded-xl bg-white/95 dark:bg-slate-900/95 backdrop-blur-md border border-slate-200 dark:border-slate-800 shadow-sm flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300">
              <Info className="w3d-accent-icon w-3.5 h-3.5 shrink-0 text-blue-600 dark:text-blue-400" />
              <span className="w3d-muted">{mapInfoMessage}</span>
            </div>
          )}
        </div>

        <div className="absolute bottom-[calc(66px+24px+env(safe-area-inset-bottom,0px))] md:bottom-3 left-3 right-3 z-20 flex justify-center pointer-events-none">
          <div className="pointer-events-auto w-full max-w-xl">
            <PlaybackControls
              isPlaying={isPlaying}
              speed={speed}
              elapsedMs={elapsedMs}
              totalDurationMs={totalDurationMs}
              currentTimestamp={
                currentPlaybackFrame?.currentTimestamp ?? record.startedAtMs
              }
              disabled={!hasPlayableRoute}
              onTogglePlay={handleTogglePlay}
              onRestart={handleRestart}
              onChangeSpeed={setSpeed}
              onSeek={handleSeek}
            />
          </div>
        </div>
      </div>

      <ConfirmDialog
        open={confirmDeleteOpen}
        title="Delete local Group Ride record?"
        description={`Remove "${record.name}" and its ${samples.length} local GPS points from this device? This does not affect solo Journey History.`}
        confirmLabel="Delete Local Record"
        destructive
        onCancel={() => setConfirmDeleteOpen(false)}
        onConfirm={() => {
          setConfirmDeleteOpen(false);
          void handleDelete();
        }}
      />
    </div>
  );
};
