import React, { useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  Ban,
  Check,
  Copy,
  Crown,
  Loader2,
  Lock,
  Play,
  QrCode,
  Share2,
  Shield,
  Ticket,
  UserPlus,
  UsersRound,
} from 'lucide-react';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { useAndroidBackHandler } from '../../utils/androidBackNavigation';
import type {
  GroupRideInvitationMetadata,
  GroupRideSession,
  IssuedGroupRideInvitation,
} from './groupRideTypes';
import {
  canManageLobby,
  enforceLobbyParticipantCap,
  getTransportCategoryOption,
  resolveLobbyCapacitySummary,
} from './groupRideLogic';
import { GroupRideTransportIcon } from './GroupRideTransportIcon';
import { formatDateShort } from '../../utils/format';

interface RideLobbyScreenProps {
  ride: GroupRideSession;
  currentUserId: string;
  invitations?: readonly GroupRideInvitationMetadata[];
  issuedInvitation?: IssuedGroupRideInvitation | null;
  busyActionKey?: string | null;
  error?: string | null;
  onBack: () => void;
  onStartRide: () => Promise<void> | void;
  onLeaveRide: () => Promise<void> | void;
  onCreateInvitation?: (params: {
    rideId: string;
    expiresInHours?: number;
    maxUses?: number;
  }) => Promise<void> | void;
  onRevokeInvitation?: (rideId: string, invitationId: string) => Promise<void> | void;
  onAssignSweep?: (rideId: string, sweepUserId: string | null) => Promise<void> | void;
  onTransferLeader?: (rideId: string, newLeaderUserId: string) => Promise<void> | void;
  onSetReadiness?: (rideId: string, readiness: 'waiting' | 'ready') => Promise<void> | void;
}

export const RideLobbyScreen: React.FC<RideLobbyScreenProps> = ({
  ride,
  currentUserId,
  invitations = [],
  issuedInvitation = null,
  busyActionKey = null,
  error = null,
  onBack,
  onStartRide,
  onLeaveRide,
  onCreateInvitation,
  onRevokeInvitation,
  onAssignSweep,
  onTransferLeader,
  onSetReadiness,
}) => {
  const [inviteSheetOpen, setInviteSheetOpen] = useState(false);
  const [leaveConfirmOpen, setLeaveConfirmOpen] = useState(false);
  const [transferTargetUserId, setTransferTargetUserId] = useState<string | null>(null);
  const [copiedField, setCopiedField] = useState<'link' | 'code' | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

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
  const currentParticipant =
    visibleParticipants.find((p) => p.userId === currentUserId) ?? null;
  const otherParticipants = visibleParticipants.filter(
    (p) => p.userId !== currentUserId
  );
  const transferTarget = transferTargetUserId
    ? visibleParticipants.find((p) => p.userId === transferTargetUserId) ?? null
    : null;

  const isStarting = busyActionKey === `start-ride:${ride.id}`;
  const isLeaving = busyActionKey === `leave-ride:${ride.id}`;
  const isCreatingInvite = busyActionKey === `create-invite:${ride.id}`;
  const isUpdatingRoles =
    busyActionKey === `sweep:${ride.id}` || busyActionKey === `leader:${ride.id}`;
  const isUpdatingReadiness = busyActionKey === `readiness:${ride.id}`;

  const effectiveError = actionError || error;
  const isLeaderWithOtherRiders = isLeader && otherParticipants.length > 0;

  const copyText = async (value: string, field: 'link' | 'code') => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(field);
      window.setTimeout(() => {
        setCopiedField((prev) => (prev === field ? null : prev));
      }, 2000);
    } catch {
      setActionError('Unable to copy to clipboard on this browser.');
    }
  };

  const handleShareInvite = async () => {
    if (!issuedInvitation) return;
    const shareText = `Join my ChaTrack Group Ride "${ride.name}" (${issuedInvitation.inviteCode}): ${issuedInvitation.inviteUrl}`;
    if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
      try {
        await navigator.share({
          title: `ChaTrack Group Ride: ${ride.name}`,
          text: shareText,
          url: issuedInvitation.inviteUrl,
        });
        return;
      } catch {
        // User dismissed native share or browser refused; fall back to copy.
      }
    }
    await copyText(issuedInvitation.inviteUrl, 'link');
  };

  const runAction = async (fn: () => Promise<void> | void) => {
    setActionError(null);
    try {
      await fn();
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : 'Action could not be completed.'
      );
    }
  };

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
              {transport.label} · {ride.status === 'active' ? 'Live' : 'Lobby'} · Invitation-only ·{' '}
              <span className="font-mono tabular-nums">{capacity.label}</span>
            </p>
          </div>
        </div>

        {effectiveError && (
          <div
            role="alert"
            className="w3d-status-danger rounded-2xl border border-rose-300/80 dark:border-rose-800/70 bg-rose-50/90 dark:bg-rose-950/60 p-3.5 flex items-start gap-3 text-xs sm:text-sm text-rose-950 dark:text-rose-100"
            data-testid="ride-lobby-error"
          >
            <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
            <span>{effectiveError}</span>
          </div>
        )}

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
                    : 'Pending';

              const canAssignParticipantAsSweep =
                isLeader &&
                Boolean(onAssignSweep) &&
                participant.role !== 'leader';

              const canTransferLeaderToParticipant =
                isLeader &&
                Boolean(onTransferLeader) &&
                participant.userId !== currentUserId;

              return (
                <li
                  key={participant.userId}
                  className="w3d-row-card rounded-2xl border border-slate-200/80 dark:border-slate-800 bg-white/90 dark:bg-slate-950/60 p-3.5 space-y-2.5"
                  data-testid={`lobby-participant-${participant.userId}`}
                >
                  <div className="flex items-center gap-3">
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
                  </div>

                  {(canAssignParticipantAsSweep || canTransferLeaderToParticipant) && (
                    <div className="flex flex-wrap gap-2 pt-1 border-t border-slate-200/60 dark:border-slate-800/80">
                      {canAssignParticipantAsSweep && (
                        <button
                          type="button"
                          disabled={isUpdatingRoles}
                          onClick={() =>
                            void runAction(() =>
                              onAssignSweep?.(
                                ride.id,
                                participant.role === 'sweep' ? null : participant.userId
                              )
                            )
                          }
                          className="w3d-btn-secondary min-h-[36px] px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-xs font-semibold text-slate-800 dark:text-slate-100 inline-flex items-center gap-1.5 disabled:opacity-60"
                          data-testid={`assign-sweep-${participant.userId}`}
                        >
                          <Shield className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
                          <span>
                            {participant.role === 'sweep' ? 'Clear Sweep' : 'Make Sweep'}
                          </span>
                        </button>
                      )}
                      {canTransferLeaderToParticipant && (
                        <button
                          type="button"
                          disabled={isUpdatingRoles}
                          onClick={() => setTransferTargetUserId(participant.userId)}
                          className="w3d-btn-secondary min-h-[36px] px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-xs font-semibold text-slate-800 dark:text-slate-100 inline-flex items-center gap-1.5 disabled:opacity-60"
                          data-testid={`transfer-leader-${participant.userId}`}
                        >
                          <Crown className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400 shrink-0" />
                          <span>Transfer Leader</span>
                        </button>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>

          {!isLeader && currentParticipant && onSetReadiness && (
            <div className="pt-2 border-t border-slate-200/70 dark:border-slate-800 w3d-divider-top flex items-center justify-between gap-3">
              <span className="w3d-muted text-xs text-slate-600 dark:text-slate-300">
                Let the leader know when you are ready to roll.
              </span>
              <button
                type="button"
                disabled={isUpdatingReadiness}
                onClick={() =>
                  void runAction(() =>
                    onSetReadiness(
                      ride.id,
                      currentParticipant.readiness === 'ready' ? 'waiting' : 'ready'
                    )
                  )
                }
                className={`min-h-[40px] px-4 py-2 rounded-xl text-xs font-semibold transition-colors whitespace-nowrap ${
                  currentParticipant.readiness === 'ready'
                    ? 'w3d-btn-secondary bg-emerald-50 dark:bg-emerald-950/60 border border-emerald-300 dark:border-emerald-700 text-emerald-800 dark:text-emerald-200'
                    : 'w3d-btn-primary bg-blue-600 hover:bg-blue-700 text-white'
                }`}
                data-testid="ride-lobby-readiness-btn"
              >
                {currentParticipant.readiness === 'ready' ? 'Marked Ready' : 'Mark Ready'}
              </button>
            </div>
          )}

          {isLeader && otherParticipants.length === 0 && (
            <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400 border-t border-slate-200/70 dark:border-slate-800 w3d-divider-top pt-3">
              Sweep designation and leadership transfer unlock as invited riders join this lobby.
            </p>
          )}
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
                disabled={isStarting}
                onClick={() => void runAction(() => onStartRide())}
                className="w3d-btn-primary flex-1 min-h-[44px] px-5 py-2.5 rounded-2xl bg-blue-600 hover:bg-blue-700 active:scale-[0.98] text-white text-sm font-semibold shadow-sm transition-all inline-flex items-center justify-center gap-2 whitespace-nowrap disabled:opacity-60"
                data-testid="ride-lobby-start-btn"
              >
                {isStarting ? (
                  <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                ) : (
                  <Play className="w-4 h-4 shrink-0" />
                )}
                <span>
                  {ride.status === 'active'
                    ? 'Open Ride Map'
                    : isStarting
                      ? 'Starting…'
                      : 'Start Ride'}
                </span>
              </button>
            </div>
          )}

          {!isLeader && ride.status === 'active' && (
            <button
              type="button"
              onClick={() => void runAction(() => onStartRide())}
              className="w3d-btn-primary w-full min-h-[44px] px-5 py-2.5 rounded-2xl bg-blue-600 hover:bg-blue-700 active:scale-[0.98] text-white text-sm font-semibold shadow-sm transition-all inline-flex items-center justify-center gap-2 whitespace-nowrap"
              data-testid="ride-lobby-open-map-btn"
            >
              <Play className="w-4 h-4 shrink-0" />
              <span>Open Live Ride Map</span>
            </button>
          )}

          {/* Leader Invitation Management & QR Panel */}
          {isLeader && inviteSheetOpen && (
            <div
              className="w3d-surface-secondary rounded-2xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/90 dark:bg-slate-950/70 p-4 space-y-4 text-xs sm:text-sm"
              data-testid="ride-lobby-invite-panel"
            >
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <p className="font-semibold text-slate-900 dark:text-white">
                    Signed Invitations (Max {capacity.maxCount} riders)
                  </p>
                  <p className="w3d-muted text-xs text-slate-600 dark:text-slate-400">
                    Share an invitation link, code, or QR code. Raw tokens are only shown right when generated.
                  </p>
                </div>
                {onCreateInvitation && (
                  <button
                    type="button"
                    disabled={isCreatingInvite || capacity.isFull}
                    onClick={() =>
                      void runAction(() =>
                        onCreateInvitation({
                          rideId: ride.id,
                          expiresInHours: 24,
                          maxUses: capacity.maxCount,
                        })
                      )
                    }
                    className="w3d-btn-primary min-h-[40px] px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 whitespace-nowrap disabled:opacity-60 shrink-0"
                    data-testid="ride-lobby-generate-invite-btn"
                  >
                    {isCreatingInvite ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                    ) : (
                      <Ticket className="w-3.5 h-3.5 shrink-0" />
                    )}
                    <span>{isCreatingInvite ? 'Generating…' : 'Generate Invite'}</span>
                  </button>
                )}
              </div>

              {/* Newly Generated Invite + QR Display */}
              {issuedInvitation && (
                <div
                  className="rounded-2xl border border-blue-200/80 dark:border-blue-800/60 bg-white dark:bg-slate-900 p-4 space-y-3"
                  data-testid="ride-lobby-issued-invite-card"
                >
                  <div className="flex flex-col sm:flex-row items-center gap-4">
                    <div className="p-2 rounded-2xl bg-white border border-slate-200 shrink-0">
                      <img
                        src={issuedInvitation.qrDataUrl}
                        alt="Group Ride invitation QR code"
                        width={160}
                        height={160}
                        className="w-36 h-36 sm:w-40 sm:h-40 block"
                        data-testid="ride-lobby-invite-qr-img"
                      />
                    </div>
                    <div className="min-w-0 flex-1 w-full space-y-2.5">
                      <div>
                        <p className="w3d-muted text-[11px] uppercase tracking-wide text-slate-500 dark:text-slate-400">
                          Manual Code
                        </p>
                        <p
                          className="font-mono text-base font-bold text-slate-900 dark:text-white tracking-wider break-all"
                          data-testid="ride-lobby-invite-code-text"
                        >
                          {issuedInvitation.inviteCode}
                        </p>
                      </div>
                      <div>
                        <p className="w3d-muted text-[11px] uppercase tracking-wide text-slate-500 dark:text-slate-400">
                          Invitation Link
                        </p>
                        <p
                          className="font-mono text-xs text-slate-700 dark:text-slate-300 break-all"
                          data-testid="ride-lobby-invite-url-text"
                        >
                          {issuedInvitation.inviteUrl}
                        </p>
                      </div>

                      <div className="flex flex-wrap gap-2 pt-1">
                        <button
                          type="button"
                          onClick={() => void copyText(issuedInvitation.inviteUrl, 'link')}
                          className="w3d-btn-secondary min-h-[38px] px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 text-xs font-semibold inline-flex items-center gap-1.5"
                          data-testid="ride-lobby-copy-link-btn"
                        >
                          {copiedField === 'link' ? (
                            <Check className="w-3.5 h-3.5 text-emerald-600" />
                          ) : (
                            <Copy className="w-3.5 h-3.5" />
                          )}
                          <span>{copiedField === 'link' ? 'Link Copied' : 'Copy Link'}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => void copyText(issuedInvitation.inviteCode, 'code')}
                          className="w3d-btn-secondary min-h-[38px] px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 text-xs font-semibold inline-flex items-center gap-1.5"
                          data-testid="ride-lobby-copy-code-btn"
                        >
                          {copiedField === 'code' ? (
                            <Check className="w-3.5 h-3.5 text-emerald-600" />
                          ) : (
                            <QrCode className="w-3.5 h-3.5" />
                          )}
                          <span>{copiedField === 'code' ? 'Code Copied' : 'Copy Code'}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleShareInvite()}
                          className="w3d-btn-primary min-h-[38px] px-3 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold inline-flex items-center gap-1.5"
                          data-testid="ride-lobby-share-invite-btn"
                        >
                          <Share2 className="w-3.5 h-3.5" />
                          <span>Share</span>
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* Server Invitation Audit List (masked code hints only) */}
              {invitations.length > 0 && (
                <div className="space-y-2">
                  <p className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                    Issued Invitations ({invitations.length})
                  </p>
                  <ul className="space-y-1.5" data-testid="ride-lobby-invitation-list">
                    {invitations.map((inv) => {
                      const isRevoking = busyActionKey === `revoke-invite:${inv.invitationId}`;
                      return (
                        <li
                          key={inv.invitationId}
                          className="rounded-xl border border-slate-200/80 dark:border-slate-800 bg-white/80 dark:bg-slate-900/70 px-3 py-2 flex items-center justify-between gap-2 text-xs"
                        >
                          <div className="min-w-0">
                            <p className="font-mono font-semibold text-slate-900 dark:text-white">
                              {inv.codeHint} · {inv.status}
                            </p>
                            <p className="w3d-muted text-[11px] text-slate-500 dark:text-slate-400">
                              {inv.useCount}/{inv.maxUses} used · Expires {formatDateShort(Date.parse(inv.expiresAtIso))}
                            </p>
                          </div>
                          {inv.status === 'active' && onRevokeInvitation && (
                            <button
                              type="button"
                              disabled={isRevoking}
                              onClick={() =>
                                void runAction(() =>
                                  onRevokeInvitation(ride.id, inv.invitationId)
                                )
                              }
                              className="w3d-btn-danger-soft min-h-[34px] px-2.5 py-1 rounded-lg border border-rose-200 dark:border-rose-900/60 bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-200 font-semibold inline-flex items-center gap-1 shrink-0 disabled:opacity-60"
                              data-testid={`revoke-invite-${inv.invitationId}`}
                            >
                              <Ban className="w-3 h-3" />
                              <span>{isRevoking ? 'Revoking…' : 'Revoke'}</span>
                            </button>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}
            </div>
          )}

          <button
            type="button"
            disabled={isLeaving}
            onClick={() => setLeaveConfirmOpen(true)}
            className="w3d-btn-danger-soft w-full min-h-[44px] px-4 py-2.5 rounded-2xl border border-rose-200/80 dark:border-rose-900/60 bg-rose-50/90 dark:bg-rose-950/40 hover:bg-rose-100 dark:hover:bg-rose-950/60 text-sm font-semibold text-rose-700 dark:text-rose-200 transition-colors whitespace-nowrap disabled:opacity-60"
            data-testid="ride-lobby-leave-btn"
          >
            {isLeaving ? 'Leaving…' : 'Leave Ride'}
          </button>
        </section>
      </div>

      <ConfirmDialog
        open={leaveConfirmOpen}
        title={
          isLeaderWithOtherRiders
            ? 'Transfer leadership before leaving?'
            : 'Leave this Group Ride?'
        }
        description={
          isLeaderWithOtherRiders
            ? 'Other participants are still in this Group Ride. Assign another rider as Leader before leaving, or keep the ride open until you are ready to end it.'
            : isLeader
              ? 'You are the only active rider in this ride. Leaving will cancel and close this lobby.'
              : 'You will be removed from this ride lobby and will need a new invitation to rejoin.'
        }
        confirmLabel={isLeaderWithOtherRiders ? 'Understood' : 'Leave Ride'}
        cancelLabel={isLeaderWithOtherRiders ? 'Close' : 'Cancel'}
        destructive={!isLeaderWithOtherRiders}
        onConfirm={() => {
          setLeaveConfirmOpen(false);
          if (!isLeaderWithOtherRiders) {
            void runAction(() => onLeaveRide());
          }
        }}
        onCancel={() => setLeaveConfirmOpen(false)}
      />

      <ConfirmDialog
        open={Boolean(transferTarget)}
        title="Transfer ride leadership?"
        description={
          transferTarget
            ? `${transferTarget.displayName} will become the leader of "${ride.name}" with full invitation and lifecycle controls.`
            : ''
        }
        confirmLabel="Transfer Leadership"
        onConfirm={() => {
          const targetId = transferTarget?.userId;
          setTransferTargetUserId(null);
          if (targetId && onTransferLeader) {
            void runAction(() => onTransferLeader(ride.id, targetId));
          }
        }}
        onCancel={() => setTransferTargetUserId(null)}
      />
    </div>
  );
};
