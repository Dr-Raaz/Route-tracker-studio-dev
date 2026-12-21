import React from 'react';
import {
  AlertCircle,
  ArrowLeft,
  ChevronRight,
  Clock,
  Loader2,
  Lock,
  Plus,
  RefreshCw,
  Route,
  UsersRound,
} from 'lucide-react';
import {
  GROUP_RIDE_MAX_PARTICIPANTS,
  type CompletedGroupRideSummary,
  type GroupRideSession,
} from './groupRideTypes';
import { getTransportCategoryOption } from './groupRideLogic';
import { toCompletedGroupRidePresentation } from './groupRideStorageBoundary';
import {
  toCompletedGroupRideSummary,
  type GroupRideLocalRecord,
} from '../../services/groupRide/groupRideLocalHistoryStore';
import {
  classifyGroupRideRecordStatus,
  formatCoordinateLabel,
  formatHistoryDistance,
  formatHistoryDuration,
  type GroupRideBadgeTone,
} from './groupRideHistoryLogic';
import { GroupRideTransportIcon } from './GroupRideTransportIcon';
import { useAndroidBackHandler } from '../../utils/androidBackNavigation';
import { formatDateShort } from '../../utils/format';
import type { DistanceUnit } from '../../types/settings';
import type { AuthState } from '../../services/auth/authState';

const BADGE_TONE_CLASSES: Record<GroupRideBadgeTone, string> = {
  success:
    'bg-emerald-50 text-emerald-700 border-emerald-200/80 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800/70',
  warning:
    'bg-amber-50 text-amber-800 border-amber-200/80 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800/70',
  info:
    'bg-blue-50 text-blue-700 border-blue-200/80 dark:bg-blue-950/60 dark:text-blue-300 dark:border-blue-800/70',
  neutral:
    'bg-slate-100 text-slate-600 border-slate-200/80 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700',
};

interface GroupRideDashboardScreenProps {
  auth?: AuthState;
  activeRides: readonly GroupRideSession[];
  recentRides: readonly CompletedGroupRideSummary[];
  localRideRecords?: readonly GroupRideLocalRecord[];
  isLoadingLocalHistory?: boolean;
  localHistoryError?: string | null;
  localRecordingRideId?: string | null;
  pendingInvitationCount?: number;
  isLoadingRides?: boolean;
  error?: string | null;
  unit?: DistanceUnit;
  onBackToDiscover: () => void;
  onOpenCreateRide: () => void;
  onOpenJoinRide: () => void;
  onOpenActiveRide?: (ride: GroupRideSession) => void;
  onOpenCompletedRide?: (ride: CompletedGroupRideSummary) => void;
  onOpenLocalHistory?: (rideId: string) => void;
  onRetryLocalHistory?: () => void;
  onFinalizeInterruptedRecord?: (rideId: string) => Promise<void>;
  onRefreshRides?: () => void;
  onOpenProfile?: () => void;
}

export const GroupRideDashboardScreen: React.FC<GroupRideDashboardScreenProps> = ({
  auth,
  activeRides,
  recentRides,
  localRideRecords,
  isLoadingLocalHistory = false,
  localHistoryError = null,
  localRecordingRideId = null,
  pendingInvitationCount = 0,
  isLoadingRides = false,
  error = null,
  unit = 'km',
  onBackToDiscover,
  onOpenCreateRide,
  onOpenJoinRide,
  onOpenActiveRide,
  onOpenCompletedRide,
  onOpenLocalHistory,
  onRetryLocalHistory,
  onFinalizeInterruptedRecord,
  onRefreshRides,
  onOpenProfile,
}) => {
  const [finalizingRideId, setFinalizingRideId] = React.useState<string | null>(null);
  const [historyActionError, setHistoryActionError] = React.useState<string | null>(null);

  useAndroidBackHandler(() => {
    onBackToDiscover();
    return true;
  }, true, 10);

  const isSignedOut =
    auth !== undefined &&
    (auth.phase === 'signed-out' || auth.phase === 'profile-setup');

  return (
    <div
      className="w3d-screen h-full w-full overflow-y-auto pb-[calc(66px+28px+env(safe-area-inset-bottom,0px))] md:pb-8 bg-gradient-to-br from-slate-100 via-slate-50 to-blue-50 dark:from-slate-950 dark:via-slate-950 dark:to-blue-950/30"
      data-testid="group-ride-dashboard-screen"
    >
      <div className="max-w-5xl mx-auto px-3 sm:px-6 pt-[calc(10mm+12px)] pb-5 md:py-8 space-y-5 sm:space-y-6">
        {/* Header with Back action */}
        <div className="flex items-start gap-3">
          <button
            type="button"
            onClick={onBackToDiscover}
            aria-label="Back to Discover"
            className="w3d-btn-pill w-11 h-11 rounded-2xl border border-white/80 dark:border-white/10 bg-white/85 dark:bg-slate-900/85 backdrop-blur-xl shadow-sm flex items-center justify-center text-slate-700 dark:text-slate-200 hover:bg-white dark:hover:bg-slate-800 active:scale-95 transition-all shrink-0"
            data-testid="group-ride-back-btn"
          >
            <ArrowLeft className="w-5 h-5" />
          </button>
          <div className="min-w-0 flex-1">
            <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 dark:text-white text-balance">
              Group Ride
            </h1>
            <p className="w3d-canvas-muted mt-0.5 text-xs sm:text-sm text-slate-600 dark:text-slate-400">
              Private convoy coordination for up to {GROUP_RIDE_MAX_PARTICIPANTS} riders, with private local completion saving.
            </p>
          </div>
          {onRefreshRides && auth?.phase === 'authenticated' && (
            <button
              type="button"
              onClick={onRefreshRides}
              disabled={isLoadingRides}
              aria-label="Refresh Group Rides"
              className="w3d-btn-pill w-11 h-11 rounded-2xl border border-white/80 dark:border-white/10 bg-white/85 dark:bg-slate-900/85 backdrop-blur-xl shadow-sm flex items-center justify-center text-slate-700 dark:text-slate-200 hover:bg-white dark:hover:bg-slate-800 active:scale-95 transition-all shrink-0 disabled:opacity-60"
              data-testid="group-ride-refresh-btn"
            >
              <RefreshCw className={`w-4 h-4 ${isLoadingRides ? 'animate-spin' : ''}`} />
            </button>
          )}
        </div>

        {/* Account Sign-In Notice */}
        {isSignedOut && (
          <div
            role="status"
            className="w3d-status-warning rounded-2xl border border-amber-200/80 dark:border-amber-800/60 bg-amber-50/85 dark:bg-amber-950/55 backdrop-blur-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs sm:text-sm text-amber-950 dark:text-amber-100"
            data-testid="group-ride-auth-banner"
          >
            <p>
              Sign in and finish setting up your ChaTrack profile to create rides and coordinate convoys.
            </p>
            {onOpenProfile && (
              <button
                type="button"
                onClick={onOpenProfile}
                className="w3d-btn-secondary min-h-[40px] px-4 py-2 rounded-xl bg-white dark:bg-slate-900 border border-amber-300/80 dark:border-amber-700 text-xs font-semibold text-amber-950 dark:text-amber-100 whitespace-nowrap shrink-0"
              >
                Open My Profile
              </button>
            )}
          </div>
        )}

        {/* Server Error Notice */}
        {error && (
          <div
            role="alert"
            className="w3d-status-danger rounded-2xl border border-rose-300/80 dark:border-rose-800/70 bg-rose-50/90 dark:bg-rose-950/60 p-3.5 flex items-start gap-3 text-xs sm:text-sm text-rose-950 dark:text-rose-100"
            data-testid="group-ride-dashboard-error"
          >
            <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
            <span className="flex-1">{error}</span>
          </div>
        )}

        {/* Section A & B: Create Ride & Join Ride */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {/* A. CREATE RIDE */}
          <section
            aria-labelledby="group-ride-create-heading"
            className="w3d-card rounded-3xl border border-white/80 dark:border-white/10 bg-white/85 dark:bg-slate-900/85 backdrop-blur-xl shadow-[0_10px_30px_rgba(15,23,42,0.06)] p-5 flex flex-col justify-between gap-4"
            data-testid="group-ride-section-create"
          >
            <div className="space-y-2">
              <div className="flex items-center gap-3">
                <div className="w3d-surface-secondary w-11 h-11 rounded-2xl bg-blue-50 dark:bg-blue-950/60 border border-blue-200/70 dark:border-blue-800/50 text-blue-600 dark:text-blue-300 flex items-center justify-center shrink-0">
                  <Plus className="w-5 h-5" />
                </div>
                <div>
                  <h2
                    id="group-ride-create-heading"
                    className="text-base sm:text-lg font-bold text-slate-900 dark:text-white"
                  >
                    Create Ride
                  </h2>
                  <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400">
                    Lead a convoy · Up to {GROUP_RIDE_MAX_PARTICIPANTS} riders
                  </p>
                </div>
              </div>
              <p className="w3d-muted text-sm text-slate-600 dark:text-slate-300">
                Set your ride name, optional destination, and transport category. You start automatically as the ride leader.
              </p>
            </div>

            <button
              type="button"
              onClick={onOpenCreateRide}
              className="w3d-btn-primary w-full min-h-[44px] px-4 py-2.5 rounded-2xl bg-blue-600 hover:bg-blue-700 active:scale-[0.98] text-white text-sm font-semibold shadow-sm transition-all flex items-center justify-center gap-2 whitespace-nowrap"
              data-testid="group-ride-create-btn"
            >
              <Plus className="w-4 h-4 shrink-0" />
              <span>Create Ride</span>
            </button>
          </section>

          {/* B. JOIN RIDE */}
          <section
            aria-labelledby="group-ride-join-heading"
            className="w3d-card rounded-3xl border border-white/80 dark:border-white/10 bg-white/85 dark:bg-slate-900/85 backdrop-blur-xl shadow-[0_10px_30px_rgba(15,23,42,0.06)] p-5 flex flex-col justify-between gap-4"
            data-testid="group-ride-section-join"
          >
            <div className="space-y-2">
              <div className="flex items-center gap-3">
                <div className="w3d-surface-secondary w-11 h-11 rounded-2xl bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200/70 dark:border-emerald-800/50 text-emerald-600 dark:text-emerald-300 flex items-center justify-center shrink-0">
                  <UsersRound className="w-5 h-5" />
                </div>
                <div>
                  <h2
                    id="group-ride-join-heading"
                    className="text-base sm:text-lg font-bold text-slate-900 dark:text-white"
                  >
                    Join Ride
                  </h2>
                  <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400 flex items-center gap-1">
                    <Lock className="w-3 h-3 shrink-0" />
                    <span>Friend invites &amp; group credentials</span>
                  </p>
                </div>
              </div>
              <p className="w3d-muted text-sm text-slate-600 dark:text-slate-300">
                Accept a ChaTrack friend invitation or verify with a Group Username and Password.
              </p>
            </div>

            <button
              type="button"
              onClick={onOpenJoinRide}
              className="w3d-btn-secondary w-full min-h-[44px] px-4 py-2.5 rounded-2xl bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 active:scale-[0.98] text-slate-900 dark:text-white text-sm font-semibold border border-slate-200/80 dark:border-slate-700 transition-all flex items-center justify-center gap-2 whitespace-nowrap"
              data-testid="group-ride-join-btn"
            >
              <UsersRound className="w-4 h-4 shrink-0" />
              <span>
                {pendingInvitationCount > 0
                  ? `Join Ride (${pendingInvitationCount} invite${pendingInvitationCount === 1 ? '' : 's'})`
                  : 'Join Ride'}
              </span>
            </button>
          </section>
        </div>

        {/* Section C & D: Active Rides & Recent Rides */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {/* C. ACTIVE RIDES */}
          <section
            aria-labelledby="group-ride-active-heading"
            className="w3d-card rounded-3xl border border-white/80 dark:border-white/10 bg-white/85 dark:bg-slate-900/85 backdrop-blur-xl shadow-[0_10px_30px_rgba(15,23,42,0.06)] p-5 space-y-3"
            data-testid="group-ride-section-active"
          >
            <div className="flex items-center justify-between gap-2">
              <h2
                id="group-ride-active-heading"
                className="text-base font-bold text-slate-900 dark:text-white"
              >
                Active Rides
              </h2>
              <span className="w3d-muted text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                {activeRides.length} active
              </span>
            </div>

            {isLoadingRides && activeRides.length === 0 ? (
              <div
                className="w3d-surface-secondary rounded-2xl border border-slate-200/70 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-950/50 p-5 text-center space-y-1.5"
                data-testid="group-ride-active-loading"
              >
                <Loader2 className="w-5 h-5 mx-auto animate-spin text-blue-600 dark:text-blue-400" />
                <p className="text-sm font-semibold text-slate-800 dark:text-slate-200">
                  Loading your Group Rides…
                </p>
              </div>
            ) : activeRides.length === 0 ? (
              <div
                className="w3d-surface-secondary rounded-2xl border border-slate-200/70 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-950/50 p-5 text-center space-y-1.5"
                data-testid="group-ride-active-empty"
              >
                <UsersRound className="w-6 h-6 mx-auto text-slate-400 dark:text-slate-500" />
                <p className="text-sm font-semibold text-slate-800 dark:text-slate-200">
                  No active group rides
                </p>
                <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400">
                  Create a new ride to open your Ride Lobby, or join via Friend Invite or Group Credentials.
                </p>
              </div>
            ) : (
              <div className="space-y-2.5">
                {activeRides.map((ride) => {
                  const transport = getTransportCategoryOption(ride.transportCategory);
                  const statusLabel = ride.status === 'active' ? 'Live' : 'Lobby';
                  return (
                    <button
                      key={ride.id}
                      type="button"
                      onClick={() => onOpenActiveRide?.(ride)}
                      className="w3d-row-card w-full min-h-[56px] p-3.5 rounded-2xl border border-slate-200/80 dark:border-slate-800 bg-white/90 dark:bg-slate-950/60 hover:border-blue-400 dark:hover:border-blue-500 text-left transition-all flex items-center gap-3"
                      data-testid={`active-group-ride-${ride.id}`}
                    >
                      <div className="w3d-surface-secondary w-10 h-10 rounded-xl bg-blue-50 dark:bg-blue-950/60 text-blue-600 dark:text-blue-300 flex items-center justify-center shrink-0">
                        <GroupRideTransportIcon category={ride.transportCategory} className="w-5 h-5" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-semibold text-slate-900 dark:text-white truncate">
                          {ride.name}
                        </p>
                        <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400 truncate">
                          {statusLabel} · {transport.label} · {ride.participants.length} / {ride.maxParticipants} riders
                        </p>
                      </div>
                      <ChevronRight className="w-4 h-4 text-slate-400 shrink-0" />
                    </button>
                  );
                })}
              </div>
            )}
          </section>

          {/* D. RECENT RIDES (Local Group Ride History — isolated from solo Journey History) */}
          <section
            aria-labelledby="group-ride-recent-heading"
            className="w3d-card rounded-3xl border border-white/80 dark:border-white/10 bg-white/85 dark:bg-slate-900/85 backdrop-blur-xl shadow-[0_10px_30px_rgba(15,23,42,0.06)] p-5 space-y-3"
            data-testid="group-ride-section-recent"
          >
            {(() => {
              const displayedRecords: Array<{
                id: string;
                title: string;
                subtitlePrefix: string;
                dateLabel: string;
                distanceMeters: number | null;
                durationMs: number | null;
                destinationLabel: string | null;
                startEndLabel: string | null;
                badgeLabel: string;
                badgeTone: GroupRideBadgeTone;
                isRecoverableInterrupted: boolean;
                summaryObj?: CompletedGroupRideSummary;
              }> =
                localRideRecords !== undefined
                  ? localRideRecords.map((rec) => {
                      const status = classifyGroupRideRecordStatus(
                        rec,
                        localRecordingRideId
                      );
                      const hasValidDistance = rec.sampleCount >= 2;
                      const hasReliableDuration =
                        rec.endedAtMs !== null
                          ? rec.endedAtMs >= rec.startedAtMs
                          : rec.durationMs > 0;
                      const dateLabel =
                        rec.endedAtMs !== null
                          ? `Ended ${formatDateShort(rec.endedAtMs)}`
                          : rec.status === 'recording' && status.isActivelyRecording
                            ? `Started ${formatDateShort(rec.startedAtMs)}`
                            : `Recorded ${formatDateShort(rec.startedAtMs)}`;
                      const startText = rec.startLocation
                        ? formatCoordinateLabel(rec.startLocation)
                        : null;
                      const endText = rec.endLocation
                        ? formatCoordinateLabel(rec.endLocation)
                        : null;
                      const startEndLabel =
                        startText && endText
                          ? `${startText} → ${endText}`
                          : startText
                            ? `Start: ${startText}`
                            : null;
                      return {
                        id: rec.rideId,
                        title: rec.name,
                        subtitlePrefix: `${rec.groupUsername ? `@${rec.groupUsername} · ` : ''}${rec.participantCount} ${rec.participantCount === 1 ? 'rider' : 'riders'}`,
                        dateLabel,
                        distanceMeters: hasValidDistance ? rec.distanceMeters : null,
                        durationMs: hasReliableDuration ? rec.durationMs : null,
                        destinationLabel: rec.destination ?? null,
                        startEndLabel,
                        badgeLabel: status.label,
                        badgeTone: status.tone,
                        isRecoverableInterrupted: status.isRecoverableInterrupted,
                      };
                    })
                  : recentRides.map((rec) => {
                      const pres = toCompletedGroupRidePresentation(rec);
                      const parsedEnd = Date.parse(rec.endedAtIso);
                      return {
                        id: rec.id,
                        title: pres.title,
                        subtitlePrefix: pres.subtitle,
                        dateLabel: Number.isFinite(parsedEnd)
                          ? `Ended ${formatDateShort(parsedEnd)}`
                          : 'Recorded date unavailable',
                        distanceMeters:
                          Number.isFinite(rec.distanceMeters) && rec.distanceMeters >= 0
                            ? rec.distanceMeters
                            : null,
                        durationMs:
                          Number.isFinite(rec.durationMs) && rec.durationMs >= 0
                            ? rec.durationMs
                            : null,
                        destinationLabel: rec.destination ?? null,
                        startEndLabel: null,
                        badgeLabel: 'Completed',
                        badgeTone: 'success' as GroupRideBadgeTone,
                        isRecoverableInterrupted: false,
                        summaryObj: rec,
                      };
                    });

              const effectiveHistoryError = historyActionError ?? localHistoryError;

              return (
                <>
                  <div className="flex items-center justify-between gap-2">
                    <h2
                      id="group-ride-recent-heading"
                      className="text-base font-bold text-slate-900 dark:text-white"
                    >
                      Recent Rides
                    </h2>
                    <span className="w3d-muted text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                      {displayedRecords.length} saved
                    </span>
                  </div>

                  {effectiveHistoryError && (
                    <div
                      role="alert"
                      className="w3d-status-danger rounded-2xl border border-rose-300/80 dark:border-rose-800/70 bg-rose-50/90 dark:bg-rose-950/60 p-3 flex items-start justify-between gap-2.5 text-xs text-rose-950 dark:text-rose-100"
                      data-testid="group-ride-recent-error"
                    >
                      <div className="flex items-start gap-2 min-w-0">
                        <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
                        <span className="break-words">{effectiveHistoryError}</span>
                      </div>
                      {onRetryLocalHistory && (
                        <button
                          type="button"
                          onClick={() => {
                            setHistoryActionError(null);
                            onRetryLocalHistory();
                          }}
                          className="w3d-btn-secondary px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-rose-200 dark:border-rose-800 text-[11px] font-semibold shrink-0"
                        >
                          Retry
                        </button>
                      )}
                    </div>
                  )}

                  {isLoadingLocalHistory && displayedRecords.length === 0 ? (
                    <div
                      className="w3d-surface-secondary rounded-2xl border border-slate-200/70 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-950/50 p-5 text-center space-y-1.5"
                      data-testid="group-ride-recent-loading"
                    >
                      <Loader2 className="w-5 h-5 mx-auto animate-spin text-blue-600 dark:text-blue-400" />
                      <p className="text-sm font-semibold text-slate-800 dark:text-slate-200">
                        Loading saved Group Rides…
                      </p>
                    </div>
                  ) : displayedRecords.length === 0 && !effectiveHistoryError ? (
                    <div
                      className="w3d-surface-secondary rounded-2xl border border-slate-200/70 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-950/50 p-5 text-center space-y-1.5"
                      data-testid="group-ride-recent-empty"
                    >
                      <Clock className="w-6 h-6 mx-auto text-slate-400 dark:text-slate-500" />
                      <p className="text-sm font-semibold text-slate-800 dark:text-slate-200">
                        No completed group rides yet
                      </p>
                      <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400">
                        Completed Group Rides are saved privately on your device, separate from your solo Journey History.
                      </p>
                    </div>
                  ) : (
                    <div className="space-y-2.5">
                      {displayedRecords.map((item) => (
                        <div
                          key={item.id}
                          className="w3d-row-card rounded-2xl border border-slate-200/80 dark:border-slate-800 bg-white/90 dark:bg-slate-950/60 hover:border-blue-400 dark:hover:border-blue-500 transition-all"
                          data-testid={`recent-group-ride-${item.id}`}
                        >
                          <button
                            type="button"
                            onClick={() => {
                              if (onOpenLocalHistory && localRideRecords !== undefined) {
                                onOpenLocalHistory(item.id);
                              } else if (item.summaryObj && onOpenCompletedRide) {
                                onOpenCompletedRide(item.summaryObj);
                              } else if (onOpenCompletedRide && localRideRecords) {
                                const found = localRideRecords.find((r) => r.rideId === item.id);
                                if (found) onOpenCompletedRide(toCompletedGroupRideSummary(found));
                              }
                            }}
                            className="w-full min-h-[60px] p-3.5 text-left flex items-center gap-3"
                          >
                            <div className="w3d-surface-secondary w-10 h-10 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 flex items-center justify-center shrink-0">
                              <Route className="w-5 h-5" />
                            </div>
                            <div className="min-w-0 flex-1 space-y-0.5">
                              <div className="flex items-center gap-2 min-w-0">
                                <p className="text-sm font-semibold text-slate-900 dark:text-white truncate">
                                  {item.title}
                                </p>
                                <span
                                  className={`px-2 py-0.5 rounded-full border text-[10px] font-semibold whitespace-nowrap shrink-0 ${BADGE_TONE_CLASSES[item.badgeTone]}`}
                                  data-testid={`recent-group-ride-status-${item.id}`}
                                >
                                  {item.badgeLabel}
                                </span>
                              </div>
                              <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400 truncate font-mono tabular-nums">
                                {item.subtitlePrefix} · {item.dateLabel} ·{' '}
                                {formatHistoryDistance(item.distanceMeters, unit)} ·{' '}
                                {formatHistoryDuration(item.durationMs)}
                              </p>
                              {(item.destinationLabel || item.startEndLabel) && (
                                <p className="w3d-muted text-[11px] text-slate-500 dark:text-slate-400 truncate">
                                  {item.destinationLabel ? `To: ${item.destinationLabel}` : ''}
                                  {item.destinationLabel && item.startEndLabel ? ' · ' : ''}
                                  {item.startEndLabel ?? ''}
                                </p>
                              )}
                            </div>
                            <ChevronRight className="w-4 h-4 text-slate-400 shrink-0" />
                          </button>

                          {item.isRecoverableInterrupted && onFinalizeInterruptedRecord && (
                            <div className="px-3.5 pb-3 pt-0 flex items-center justify-between gap-2 border-t border-amber-200/60 dark:border-amber-900/40 bg-amber-50/50 dark:bg-amber-950/25 rounded-b-2xl">
                              <span className="text-[11px] text-amber-900 dark:text-amber-200 pt-2">
                                Recording interrupted. Saved GPS points are preserved.
                              </span>
                              <button
                                type="button"
                                disabled={finalizingRideId === item.id}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setHistoryActionError(null);
                                  setFinalizingRideId(item.id);
                                  void onFinalizeInterruptedRecord(item.id)
                                    .catch((err: unknown) => {
                                      setHistoryActionError(
                                        err instanceof Error
                                          ? err.message
                                          : 'Could not finalize this interrupted recording.'
                                      );
                                    })
                                    .finally(() => {
                                      setFinalizingRideId(null);
                                    });
                                }}
                                className="mt-2 px-2.5 py-1 rounded-lg bg-amber-600 hover:bg-amber-700 disabled:opacity-60 text-white text-[11px] font-semibold whitespace-nowrap shrink-0"
                                data-testid={`finalize-interrupted-ride-${item.id}`}
                              >
                                {finalizingRideId === item.id ? 'Finalizing…' : 'Finalize'}
                              </button>
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </>
              );
            })()}
          </section>
        </div>
      </div>
    </div>
  );
};
