import React, { useState } from 'react';
import {
  ArrowLeft,
  Info,
  Lock,
  Play,
  Shield,
  UserPlus,
  UsersRound,
} from 'lucide-react';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { useAndroidBackHandler } from '../../utils/androidBackNavigation';
import type { GroupRideSession } from './groupRideTypes';
import {
  canManageLobby,
  enforceLobbyParticipantCap,
  getTransportCategoryOption,
  resolveLobbyCapacitySummary,
} from './groupRideLogic';
import { GroupRideTransportIcon } from './GroupRideTransportIcon';

interface RideLobbyScreenProps {
  ride: GroupRideSession;
  currentUserId: string;
  onBack: () => void;
  onStartRide: () => void;
  onLeaveRide: () => void;
}

export const RideLobbyScreen: React.FC<RideLobbyScreenProps> = ({
  ride,
  currentUserId,
  onBack,
  onStartRide,
  onLeaveRide,
}) => {
  const [inviteSheetOpen, setInviteSheetOpen] = useState(false);
  const [leaveConfirmOpen, setLeaveConfirmOpen] = useState(false);

  useAndroidBackHandler(() => {
    if (inviteSheetOpen) {
      setInviteSheetOpen(false);
      return true;
    }
    onBack();
    return true;
  }, true, 20);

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
  const sweepParticipant = ride.sweepUserId
    ? visibleParticipants.find((p) => p.userId === ride.sweepUserId) ?? null
    : null;

  return (
    <div
      className="w3d-screen h-full w-full overflow-y-auto pb-[calc(66px+28px+env(safe-area-inset-bottom,0px))] md:pb-8 bg-gradient-to-br from-slate-100 via-slate-50 to-blue-50 dark:from-slate-950 dark:via-slate-950 dark:to-blue-950/30"
      data-testid="ride-lobby-screen"
    >
      <div className="max-w-4xl mx-auto px-3 sm:px-6 pt-[calc(10mm+12px)] pb-6 md:py-8 space-y-5">
        {/* Header */}
        <div className="flex items-start gap-3">
          <button
            type="button"
            onClick={onBack}
            aria-label="Back to Group Ride"
            className="w3d-btn-pill w-11 h-11 rounded-2xl border border-white/80 dark:border-white/10 bg-white/85 dark:bg-slate-900/85 backdrop-blur-xl shadow-sm flex items-center justify-center text-slate-700 dark:text-slate-200 hover:bg-white dark:hover:bg-slate-800 active:scale-95 transition-all shrink-0"
            data-testid="ride-lobby-back-btn"
          >
            <ArrowLeft className="w-5 h-5" />
          </button>
          <div className="min-w-0 flex-1">
            <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 dark:text-white truncate">
              {ride.name}
            </h1>
            <p className="w3d-canvas-muted mt-0.5 text-xs sm:text-sm text-slate-600 dark:text-slate-400">
              {transport.label} · Invitation-only · <span className="font-mono tabular-nums">{capacity.label}</span>
            </p>
          </div>
        </div>

        {/* Phase 1 Draft Lobby Notice */}
        <div
          role="status"
          className="w3d-status-info rounded-2xl border border-blue-200/80 dark:border-blue-800/60 bg-blue-50/85 dark:bg-blue-950/50 backdrop-blur-xl p-3.5 flex items-start gap-3 text-xs sm:text-sm text-blue-950 dark:text-blue-100"
          data-testid="ride-lobby-sync-notice"
        >
          <Info className="w-4 h-4 mt-0.5 shrink-0 text-blue-600 dark:text-blue-300" />
          <p>
            Local pre-ride lobby preview. Real-time participant sync and Supabase ride persistence will connect in a later phase.
          </p>
        </div>

        {/* Ride Details + Role Summary */}
        <section className="w3d-card rounded-3xl border border-white/80 dark:border-white/10 bg-white/85 dark:bg-slate-900/85 backdrop-blur-xl shadow-[0_10px_30px_rgba(15,23,42,0.06)] p-5 space-y-4">
          <div className="flex items-start justify-between gap-4">
            <div className="space-y-1 min-w-0">
              <h2 className="text-base font-bold text-slate-900 dark:text-white">
                Ride Details
              </h2>
              {ride.destination ? (
                <p className="text-sm text-slate-700 dark:text-slate-200">
                  Destination: <span className="font-medium">{ride.destination}</span>
                </p>
              ) : (
                <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400">
                  No destination set
                </p>
              )}
              {ride.description && (
                <p className="w3d-muted text-sm text-slate-600 dark:text-slate-300 pt-1">
                  {ride.description}
                </p>
              )}
            </div>
            <div className="w3d-surface-secondary w-11 h-11 rounded-2xl bg-blue-50 dark:bg-blue-950/60 border border-blue-200/70 dark:border-blue-800/50 text-blue-600 dark:text-blue-300 flex items-center justify-center shrink-0">
              <GroupRideTransportIcon category={ride.transportCategory} className="w-5 h-5" />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 border-t border-slate-200/70 dark:border-slate-800 w3d-divider-top pt-4 text-xs sm:text-sm">
            <div>
              <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400">Policy</p>
              <p className="font-semibold text-slate-900 dark:text-white mt-0.5 flex items-center gap-1.5">
                <Lock className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                <span>Invitation-only</span>
              </p>
            </div>
            <div>
              <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400">Capacity</p>
              <p className="font-semibold font-mono tabular-nums text-slate-900 dark:text-white mt-0.5">
                {capacity.currentCount} / {capacity.maxCount} max
              </p>
            </div>
            <div>
              <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400">Sweep Designation</p>
              <p className="font-semibold text-slate-900 dark:text-white mt-0.5 flex items-center gap-1.5">
                <Shield className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
                <span>{sweepParticipant ? sweepParticipant.displayName : 'Unassigned'}</span>
              </p>
            </div>
          </div>
        </section>

        {/* Participant List */}
        <section
          aria-labelledby="ride-lobby-participants-heading"
          className="w3d-card rounded-3xl border border-white/80 dark:border-white/10 bg-white/85 dark:bg-slate-900/85 backdrop-blur-xl shadow-[0_10px_30px_rgba(15,23,42,0.06)] p-5 space-y-4"
        >
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2
                id="ride-lobby-participants-heading"
                className="text-base font-bold text-slate-900 dark:text-white"
              >
                Participants
              </h2>
              <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400">
                <span className="font-mono tabular-nums">{capacity.remainingSpots}</span> spots remaining up to the {capacity.maxCount}-rider limit
              </p>
            </div>
            <UsersRound className="w-5 h-5 text-slate-400 shrink-0" />
          </div>

          <ul className="space-y-2.5" data-testid="ride-lobby-participant-list">
            {visibleParticipants.map((participant) => {
              const pTransport = getTransportCategoryOption(participant.transportCategory);
              const roleLabel =
                participant.role === 'leader'
                  ? 'Leader'
                  : participant.role === 'sweep'
                    ? 'Sweep'
                    : 'Rider';
              const readinessLabel =
                participant.readiness === 'ready'
                  ? 'Ready'
                  : participant.readiness === 'waiting'
                    ? 'Waiting'
                    : 'Local preview';

              return (
                <li
                  key={participant.userId}
                  className="w3d-row-card rounded-2xl border border-slate-200/80 dark:border-slate-800 bg-white/90 dark:bg-slate-950/60 p-3.5 flex items-center gap-3"
                  data-testid={`lobby-participant-${participant.userId}`}
                >
                  <div className="w3d-surface-secondary w-10 h-10 rounded-xl bg-blue-50 dark:bg-blue-950/60 text-blue-600 dark:text-blue-300 flex items-center justify-center shrink-0">
                    <GroupRideTransportIcon category={participant.transportCategory} className="w-5 h-5" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-semibold text-slate-900 dark:text-white truncate">
                      {participant.displayName}
                      {participant.isCurrentUser && participant.displayName !== 'You' ? ' (You)' : ''}
                    </p>
                    <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400 truncate">
                      {roleLabel} · {pTransport.label} · {readinessLabel}
                    </p>
                  </div>
                </li>
              );
            })}
          </ul>

          <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400 border-t border-slate-200/70 dark:border-slate-800 w3d-divider-top pt-3">
            Sweep assignment and real-time readiness updates become available as invited riders join in a later phase.
          </p>
        </section>

        {/* Actions: Leader-only controls + Leave Ride */}
        <section className="w3d-card rounded-3xl border border-white/80 dark:border-white/10 bg-white/85 dark:bg-slate-900/85 backdrop-blur-xl shadow-[0_10px_30px_rgba(15,23,42,0.06)] p-5 space-y-3">
          {isLeader && (
            <div
              className="flex flex-col sm:flex-row gap-2.5"
              data-testid="ride-lobby-leader-controls"
            >
              <button
                type="button"
                onClick={() => setInviteSheetOpen((open) => !open)}
                aria-expanded={inviteSheetOpen}
                className="w3d-btn-secondary flex-1 min-h-[44px] px-4 py-2.5 rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-sm font-semibold text-slate-900 dark:text-white transition-colors inline-flex items-center justify-center gap-2 whitespace-nowrap"
                data-testid="ride-lobby-invite-btn"
              >
                <UserPlus className="w-4 h-4 shrink-0" />
                <span>Invite Participants</span>
              </button>
              <button
                type="button"
                onClick={onStartRide}
                className="w3d-btn-primary flex-1 min-h-[44px] px-5 py-2.5 rounded-2xl bg-blue-600 hover:bg-blue-700 active:scale-[0.98] text-white text-sm font-semibold shadow-sm transition-all inline-flex items-center justify-center gap-2 whitespace-nowrap"
                data-testid="ride-lobby-start-btn"
              >
                <Play className="w-4 h-4 shrink-0" />
                <span>Start Ride</span>
              </button>
            </div>
          )}

          {isLeader && inviteSheetOpen && (
            <div
              role="status"
              className="w3d-surface-secondary rounded-2xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/90 dark:bg-slate-950/70 p-4 space-y-1.5 text-xs sm:text-sm"
              data-testid="ride-lobby-invite-panel"
            >
              <p className="font-semibold text-slate-900 dark:text-white">
                Invitations require backend sync
              </p>
              <p className="w3d-muted text-slate-600 dark:text-slate-300 leading-relaxed">
                Signed invitation codes, links, and QR invites for up to {capacity.maxCount} riders will be generated once Group Ride Supabase endpoints are added in the next phase.
              </p>
            </div>
          )}

          <button
            type="button"
            onClick={() => setLeaveConfirmOpen(true)}
            className="w3d-btn-danger-soft w-full min-h-[44px] px-4 py-2.5 rounded-2xl border border-rose-200/80 dark:border-rose-900/60 bg-rose-50/90 dark:bg-rose-950/40 hover:bg-rose-100 dark:hover:bg-rose-950/60 text-sm font-semibold text-rose-700 dark:text-rose-200 transition-colors whitespace-nowrap"
            data-testid="ride-lobby-leave-btn"
          >
            Leave Ride
          </button>
        </section>
      </div>

      <ConfirmDialog
        open={leaveConfirmOpen}
        title="Leave this ride lobby?"
        description="Your local pre-ride lobby preview will be closed and you will return to the Group Ride dashboard."
        confirmLabel="Leave Ride"
        destructive
        onConfirm={() => {
          setLeaveConfirmOpen(false);
          onLeaveRide();
        }}
        onCancel={() => setLeaveConfirmOpen(false)}
      />
    </div>
  );
};
