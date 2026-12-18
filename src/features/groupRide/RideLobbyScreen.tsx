import React, { useMemo, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  Check,
  CheckCircle2,
  Copy,
  Crown,
  Download,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Lock,
  Play,
  QrCode,
  RefreshCw,
  Shield,
  ShieldAlert,
  UserMinus,
  UserPlus,
  UsersRound,
  X,
} from 'lucide-react';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import type { FriendListItem } from '../../services/friends/friendsService';
import { useAndroidBackHandler } from '../../utils/androidBackNavigation';
import type {
  GroupRideFriendInvitationItem,
  GroupRideJoinRequestItem,
  GroupRideQrSecret,
  GroupRideSession,
} from './groupRideTypes';
import {
  canManageLobby,
  enforceLobbyParticipantCap,
  getTransportCategoryOption,
  normalizeGroupUsername,
  resolveLobbyCapacitySummary,
  validateGroupPassword,
  validateGroupUsername,
} from './groupRideLogic';
import { GroupRideTransportIcon } from './GroupRideTransportIcon';
import {
  encodeGroupRideQrPayload,
  generateQrCodeMatrix,
  renderQrCodeRgbaBuffer,
  renderQrCodeSvgPath,
} from './qrCodeMatrix';

interface RideLobbyScreenProps {
  ride: GroupRideSession;
  currentUserId: string;
  friends?: readonly FriendListItem[];
  joinRequests?: readonly GroupRideJoinRequestItem[];
  rideInvitations?: readonly GroupRideFriendInvitationItem[];
  leaderQrToken?: GroupRideQrSecret | null;
  busyActionKey?: string | null;
  error?: string | null;
  onBack: () => void;
  onStartRide: () => Promise<void> | void;
  onLeaveRide: () => Promise<void> | void;
  onAssignSweep?: (rideId: string, sweepUserId: string | null) => Promise<void> | void;
  onTransferLeader?: (rideId: string, newLeaderUserId: string) => Promise<void> | void;
  onSetReadiness?: (rideId: string, readiness: 'waiting' | 'ready') => Promise<void> | void;
  onRemoveParticipant?: (rideId: string, targetUserId: string) => Promise<void> | void;
  onRespondJoinRequest?: (
    requestId: string,
    decision: 'approve' | 'reject'
  ) => Promise<void> | void;
  onInviteFriends?: (rideId: string, friendUserIds: string[]) => Promise<number | void> | void;
  onCancelRideInvitation?: (invitationId: string) => Promise<void> | void;
  onRegenerateQr?: (rideId: string) => Promise<GroupRideQrSecret | void> | void;
  onRevokeQr?: (rideId: string) => Promise<void> | void;
  onUpdateJoiningSettings?: (params: {
    rideId: string;
    allowQrJoining: boolean;
    allowCredentialJoining: boolean;
    allowFriendInvitations: boolean;
  }) => Promise<void> | void;
  onUpdateCredentials?: (params: {
    rideId: string;
    groupPassword: string;
    groupUsername?: string | null;
  }) => Promise<{ invalidatedRequestCount: number } | void> | void;
}

export const RideLobbyScreen: React.FC<RideLobbyScreenProps> = ({
  ride,
  currentUserId,
  friends = [],
  joinRequests = [],
  rideInvitations = [],
  leaderQrToken = null,
  busyActionKey = null,
  error = null,
  onBack,
  onStartRide,
  onLeaveRide,
  onAssignSweep,
  onTransferLeader,
  onSetReadiness,
  onRemoveParticipant,
  onRespondJoinRequest,
  onInviteFriends,
  onCancelRideInvitation,
  onRegenerateQr,
  onRevokeQr,
  onUpdateJoiningSettings,
  onUpdateCredentials,
}) => {
  const [leaveConfirmOpen, setLeaveConfirmOpen] = useState(false);
  const [transferTargetUserId, setTransferTargetUserId] = useState<string | null>(null);
  const [removeTargetUserId, setRemoveTargetUserId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionFeedback, setActionFeedback] = useState<string | null>(null);

  // Leader joining management local UI state
  const [qrModalOpen, setQrModalOpen] = useState(false);
  const [selectedFriendIds, setSelectedFriendIds] = useState<string[]>([]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [draftAllowQr, setDraftAllowQr] = useState(ride.allowQrJoining ?? true);
  const [draftAllowCreds, setDraftAllowCreds] = useState(ride.allowCredentialJoining ?? false);
  const [draftAllowFriends, setDraftAllowFriends] = useState(ride.allowFriendInvitations ?? true);
  const [rotateUsername, setRotateUsername] = useState(ride.groupUsername ?? '');
  const [rotatePassword, setRotatePassword] = useState('');
  const [rotateConfirmPassword, setRotateConfirmPassword] = useState('');
  const [showRotatePassword, setShowRotatePassword] = useState(false);

  useAndroidBackHandler(() => {
    if (qrModalOpen) {
      setQrModalOpen(false);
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
  const removeTarget = removeTargetUserId
    ? visibleParticipants.find((p) => p.userId === removeTargetUserId) ?? null
    : null;

  const isStarting = busyActionKey === `start-ride:${ride.id}`;
  const isLeaving = busyActionKey === `leave-ride:${ride.id}`;
  const isUpdatingRoles =
    busyActionKey === `sweep:${ride.id}` || busyActionKey === `leader:${ride.id}`;
  const isUpdatingReadiness = busyActionKey === `readiness:${ride.id}`;

  const effectiveError = actionError || error;
  const isLeaderWithOtherRiders = isLeader && otherParticipants.length > 0;

  const qrSvg = useMemo(() => {
    if (!leaderQrToken?.qrToken) return null;
    try {
      const payload = encodeGroupRideQrPayload(leaderQrToken.qrToken);
      const matrix = generateQrCodeMatrix(payload);
      return {
        matrix,
        svg: renderQrCodeSvgPath(matrix, 4),
      };
    } catch {
      return null;
    }
  }, [leaderQrToken?.qrToken]);

  const participantUserIds = useMemo(
    () => new Set(visibleParticipants.map((p) => p.userId)),
    [visibleParticipants]
  );
  const pendingInvitedUserIds = useMemo(
    () => new Set(rideInvitations.map((inv) => inv.invitedUserId)),
    [rideInvitations]
  );
  const invitableFriends = useMemo(
    () =>
      friends.filter(
        (f) => !participantUserIds.has(f.friendUserId) && !pendingInvitedUserIds.has(f.friendUserId)
      ),
    [friends, participantUserIds, pendingInvitedUserIds]
  );

  const runAction = async (fn: () => Promise<void> | void) => {
    setActionError(null);
    setActionFeedback(null);
    try {
      await fn();
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : 'Action could not be completed.'
      );
    }
  };

  const handleCopyQrToken = async () => {
    if (!leaderQrToken?.qrToken) return;
    try {
      await navigator.clipboard.writeText(leaderQrToken.qrToken);
      setActionFeedback('Group Ride QR token copied to clipboard.');
    } catch {
      setActionError('Clipboard copy unavailable. Riders can scan the QR directly.');
    }
  };

  const handleDownloadQrPng = () => {
    if (!qrSvg) return;
    try {
      const rgba = renderQrCodeRgbaBuffer(qrSvg.matrix, 8, 4);
      const canvas = document.createElement('canvas');
      canvas.width = rgba.width;
      canvas.height = rgba.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const imgData = new ImageData(
        new Uint8ClampedArray(rgba.data),
        rgba.width,
        rgba.height
      );
      ctx.putImageData(imgData, 0, 0);
      canvas.toBlob((blob) => {
        if (!blob) return;
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `${ride.groupUsername ?? 'group-ride'}-qr.png`;
        link.click();
        URL.revokeObjectURL(url);
      }, 'image/png');
    } catch {
      setActionError('Could not save QR PNG image.');
    }
  };

  const handleSendFriendInvites = async () => {
    if (!onInviteFriends || selectedFriendIds.length === 0) return;
    await runAction(async () => {
      const sentCount = await onInviteFriends(ride.id, selectedFriendIds);
      setSelectedFriendIds([]);
      setActionFeedback(
        typeof sentCount === 'number' && sentCount > 0
          ? `Sent ${sentCount} friend invitation${sentCount === 1 ? '' : 's'}.`
          : 'Selected friends already have pending invitations.'
      );
    });
  };

  const handleSaveJoiningSettings = async () => {
    if (!onUpdateJoiningSettings) return;
    await runAction(async () => {
      await onUpdateJoiningSettings({
        rideId: ride.id,
        allowQrJoining: draftAllowQr,
        allowCredentialJoining: draftAllowCreds,
        allowFriendInvitations: draftAllowFriends,
      });
      setActionFeedback('Group Ride joining settings updated.');
    });
  };

  const handleRotateCredentials = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!onUpdateCredentials) return;
    const unameSource = rotateUsername.trim() || ride.groupUsername || '';
    const unameErr = validateGroupUsername(unameSource);
    if (unameErr) {
      setActionError(unameErr);
      return;
    }
    const pwErr = validateGroupPassword(rotatePassword, rotateConfirmPassword);
    if (pwErr.passwordError || pwErr.confirmError) {
      setActionError(pwErr.passwordError ?? pwErr.confirmError ?? 'Invalid password.');
      return;
    }
    await runAction(async () => {
      const res = await onUpdateCredentials({
        rideId: ride.id,
        groupPassword: rotatePassword,
        groupUsername: normalizeGroupUsername(unameSource),
      });
      setRotatePassword('');
      setRotateConfirmPassword('');
      const invalidated =
        res && typeof res.invalidatedRequestCount === 'number'
          ? res.invalidatedRequestCount
          : 0;
      setActionFeedback(
        invalidated > 0
          ? `Credentials updated. ${invalidated} pending credential request(s) invalidated.`
          : 'Group Username and Password updated.'
      );
    });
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
              {ride.groupUsername ? `@${ride.groupUsername} · ` : ''}
              {transport.label} · {ride.status === 'active' ? 'Live' : 'Lobby'} · Restricted ·{' '}
              <span className="font-mono tabular-nums">{capacity.label}</span>
            </p>
          </div>
        </div>

        {actionFeedback && (
          <div
            role="status"
            className="w3d-status-success rounded-2xl border border-emerald-300/80 dark:border-emerald-800/70 bg-emerald-50/90 dark:bg-emerald-950/60 p-3.5 flex items-start gap-3 text-xs sm:text-sm text-emerald-950 dark:text-emerald-100"
            data-testid="ride-lobby-feedback"
          >
            <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" />
            <span>{actionFeedback}</span>
          </div>
        )}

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
                <span>Restricted (Leader-approved)</span>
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

        {/* LEADER-ONLY: Join Requests Queue */}
        {isLeader && joinRequests.length > 0 && (
          <section
            aria-labelledby="ride-lobby-join-requests-heading"
            className="w3d-card rounded-3xl border border-blue-200/80 dark:border-blue-800/60 bg-white/90 dark:bg-slate-900/90 backdrop-blur-xl shadow-[0_10px_30px_rgba(15,23,42,0.06)] p-5 space-y-3"
            data-testid="ride-lobby-join-requests"
          >
            <div className="flex items-center justify-between gap-2">
              <div>
                <h2
                  id="ride-lobby-join-requests-heading"
                  className="text-base font-bold text-slate-900 dark:text-white"
                >
                  Pending Join Requests ({joinRequests.length})
                </h2>
                <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400">
                  Approve or decline riders requesting access via QR or credentials.
                </p>
              </div>
              <ShieldAlert className="w-5 h-5 text-blue-600 dark:text-blue-400 shrink-0" />
            </div>

            <div className="space-y-2.5">
              {joinRequests.map((req) => {
                const approving = busyActionKey === `join-request:approve:${req.requestId}`;
                const rejecting = busyActionKey === `join-request:reject:${req.requestId}`;
                return (
                  <div
                    key={req.requestId}
                    className="w3d-row-card rounded-2xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-950/60 p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                    data-testid={`pending-join-request-${req.requestId}`}
                  >
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-slate-900 dark:text-white truncate">
                        {req.requesterDisplayName} (@{req.requesterUsername})
                      </p>
                      <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400">
                        Requested via {req.joinMethod === 'qr' ? 'QR Code' : 'Group Credentials'}
                      </p>
                    </div>
                    <div className="flex gap-2 shrink-0">
                      <button
                        type="button"
                        disabled={approving || rejecting}
                        onClick={() =>
                          void runAction(() => onRespondJoinRequest?.(req.requestId, 'reject'))
                        }
                        className="w3d-btn-secondary min-h-[44px] px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-semibold text-slate-800 dark:text-slate-200 inline-flex items-center gap-1.5 disabled:opacity-60"
                        data-testid={`reject-join-request-${req.requestId}`}
                      >
                        <X className="w-4 h-4" />
                        <span>Decline</span>
                      </button>
                      <button
                        type="button"
                        disabled={approving || rejecting || capacity.isFull}
                        onClick={() =>
                          void runAction(() => onRespondJoinRequest?.(req.requestId, 'approve'))
                        }
                        className="w3d-btn-primary min-h-[44px] px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-60"
                        data-testid={`approve-join-request-${req.requestId}`}
                      >
                        {approving ? (
                          <Loader2 className="w-4 h-4 animate-spin" />
                        ) : (
                          <Check className="w-4 h-4" />
                        )}
                        <span>{capacity.isFull ? 'Ride Full' : 'Approve'}</span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {/* LEADER-ONLY: QR Code & Friend Invites & Joining Settings */}
        {isLeader && (
          <section
            aria-labelledby="ride-lobby-access-heading"
            className="w3d-card rounded-3xl border border-white/80 dark:border-white/10 bg-white/85 dark:bg-slate-900/85 backdrop-blur-xl shadow-[0_10px_30px_rgba(15,23,42,0.06)] p-5 space-y-4"
            data-testid="ride-lobby-leader-access"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2
                  id="ride-lobby-access-heading"
                  className="text-base font-bold text-slate-900 dark:text-white"
                >
                  Invite Riders &amp; Access Controls
                </h2>
                <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400">
                  Manage in-person QR access, invite friends, or update group credentials.
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                {onRegenerateQr && (
                  <button
                    type="button"
                    onClick={() => setQrModalOpen(true)}
                    className="w3d-btn-secondary min-h-[44px] px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 text-xs font-semibold text-slate-900 dark:text-white inline-flex items-center gap-1.5"
                    data-testid="ride-lobby-open-qr-btn"
                  >
                    <QrCode className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                    <span>Show Ride QR</span>
                  </button>
                )}
                {(onUpdateJoiningSettings || onUpdateCredentials) && (
                  <button
                    type="button"
                    onClick={() => {
                      setDraftAllowQr(ride.allowQrJoining ?? true);
                      setDraftAllowCreds(ride.allowCredentialJoining ?? false);
                      setDraftAllowFriends(ride.allowFriendInvitations ?? true);
                      setRotateUsername(ride.groupUsername ?? '');
                      setSettingsOpen((prev) => !prev);
                    }}
                    className="w3d-btn-secondary min-h-[44px] px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 text-xs font-semibold text-slate-900 dark:text-white inline-flex items-center gap-1.5"
                    data-testid="ride-lobby-toggle-settings-btn"
                  >
                    <KeyRound className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                    <span>{settingsOpen ? 'Hide Controls' : 'Credentials & Settings'}</span>
                  </button>
                )}
              </div>
            </div>

            {/* Invite Accepted Friends */}
            {ride.allowFriendInvitations !== false && onInviteFriends && (
              <div className="border-t border-slate-200/70 dark:border-slate-800 pt-4 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-xs font-semibold text-slate-800 dark:text-slate-200 inline-flex items-center gap-1.5">
                    <UserPlus className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                    <span>Invite ChaTrack Friends</span>
                  </p>
                  {selectedFriendIds.length > 0 && (
                    <button
                      type="button"
                      disabled={busyActionKey === `invite-friends:${ride.id}`}
                      onClick={() => void handleSendFriendInvites()}
                      className="min-h-[40px] px-3.5 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold disabled:opacity-60"
                      data-testid="ride-lobby-send-friend-invites-btn"
                    >
                      Invite Selected ({selectedFriendIds.length})
                    </button>
                  )}
                </div>

                {invitableFriends.length === 0 ? (
                  <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400">
                    All accepted friends are already in this ride or have pending invitations.
                  </p>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {invitableFriends.map((friend) => {
                      const checked = selectedFriendIds.includes(friend.friendUserId);
                      return (
                        <label
                          key={friend.friendUserId}
                          className={`min-h-[48px] px-3 py-2 rounded-xl border flex items-center gap-2.5 cursor-pointer transition-colors ${
                            checked
                              ? 'border-blue-500 bg-blue-50/80 dark:bg-blue-950/50'
                              : 'border-slate-200/80 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/50'
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={(e) => {
                              setSelectedFriendIds((prev) =>
                                e.target.checked
                                  ? [...prev, friend.friendUserId]
                                  : prev.filter((id) => id !== friend.friendUserId)
                              );
                            }}
                            className="w-4 h-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                          />
                          <div className="min-w-0 flex-1">
                            <p className="text-xs font-semibold text-slate-900 dark:text-white truncate">
                              {friend.displayName?.trim() || `@${friend.username}`}
                            </p>
                            <p className="text-[11px] font-mono text-slate-500 dark:text-slate-400 truncate">
                              @{friend.username}
                            </p>
                          </div>
                        </label>
                      );
                    })}
                  </div>
                )}

                {rideInvitations.length > 0 && (
                  <div className="space-y-1.5 pt-1">
                    <p className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                      Pending Friend Invites ({rideInvitations.length})
                    </p>
                    <div className="flex flex-wrap gap-2">
                      {rideInvitations.map((inv) => (
                        <div
                          key={inv.invitationId}
                          className="inline-flex items-center gap-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 pl-3 pr-1 py-1 text-xs"
                        >
                          <span className="font-medium text-slate-800 dark:text-slate-200">
                            {inv.invitedDisplayName} (@{inv.invitedUsername})
                          </span>
                          {onCancelRideInvitation && (
                            <button
                              type="button"
                              aria-label={`Cancel invite for ${inv.invitedDisplayName}`}
                              onClick={() =>
                                void runAction(() => onCancelRideInvitation(inv.invitationId))
                              }
                              className="w-7 h-7 rounded-lg flex items-center justify-center text-slate-500 hover:bg-slate-200 dark:hover:bg-slate-800"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Collapsible Joining Settings & Password Rotation */}
            {settingsOpen && (
              <div
                className="border-t border-slate-200/70 dark:border-slate-800 pt-4 space-y-4"
                data-testid="ride-lobby-settings-panel"
              >
                {onUpdateJoiningSettings && (
                  <div className="space-y-3">
                    <p className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                      Enabled Joining Methods
                    </p>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                      <label className="min-h-[44px] px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-800 flex items-center gap-2 text-xs font-medium">
                        <input
                          type="checkbox"
                          checked={draftAllowQr}
                          onChange={(e) => setDraftAllowQr(e.target.checked)}
                        />
                        <span>QR Code Joining</span>
                      </label>
                      <label className="min-h-[44px] px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-800 flex items-center gap-2 text-xs font-medium">
                        <input
                          type="checkbox"
                          checked={draftAllowCreds}
                          onChange={(e) => setDraftAllowCreds(e.target.checked)}
                        />
                        <span>Group Credentials</span>
                      </label>
                      <label className="min-h-[44px] px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-800 flex items-center gap-2 text-xs font-medium">
                        <input
                          type="checkbox"
                          checked={draftAllowFriends}
                          onChange={(e) => setDraftAllowFriends(e.target.checked)}
                        />
                        <span>Friend Invites</span>
                      </label>
                    </div>
                    <button
                      type="button"
                      disabled={busyActionKey === `settings:${ride.id}`}
                      onClick={() => void handleSaveJoiningSettings()}
                      className="min-h-[44px] px-4 py-2 rounded-xl bg-slate-900 dark:bg-blue-600 text-white text-xs font-semibold disabled:opacity-60"
                      data-testid="ride-lobby-save-settings-btn"
                    >
                      Save Joining Settings
                    </button>
                  </div>
                )}

                {onUpdateCredentials && (
                  <form
                    onSubmit={handleRotateCredentials}
                    className="border-t border-slate-200/70 dark:border-slate-800 pt-4 space-y-3"
                  >
                    <div>
                      <p className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                        Set or Rotate Group Credentials
                      </p>
                      <p className="w3d-muted text-[11px] text-slate-500 dark:text-slate-400">
                        Rotating the Group Password automatically invalidates any pending credential join requests.
                      </p>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                      <input
                        type="text"
                        value={rotateUsername}
                        onChange={(e) => setRotateUsername(e.target.value)}
                        placeholder="group_username"
                        aria-label="Group Username"
                        className="min-h-[44px] px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs font-mono"
                      />
                      <div className="relative">
                        <input
                          type={showRotatePassword ? 'text' : 'password'}
                          value={rotatePassword}
                          onChange={(e) => setRotatePassword(e.target.value)}
                          placeholder="New Group Password"
                          aria-label="New Group Password"
                          className="w-full min-h-[44px] pl-3 pr-10 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs"
                        />
                        <button
                          type="button"
                          onClick={() => setShowRotatePassword((p) => !p)}
                          aria-label="Toggle password visibility"
                          className="absolute right-1 top-1/2 -translate-y-1/2 w-8 h-8 flex items-center justify-center text-slate-500"
                        >
                          {showRotatePassword ? (
                            <EyeOff className="w-3.5 h-3.5" />
                          ) : (
                            <Eye className="w-3.5 h-3.5" />
                          )}
                        </button>
                      </div>
                      <input
                        type={showRotatePassword ? 'text' : 'password'}
                        value={rotateConfirmPassword}
                        onChange={(e) => setRotateConfirmPassword(e.target.value)}
                        placeholder="Confirm Password"
                        aria-label="Confirm New Group Password"
                        className="min-h-[44px] px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs"
                      />
                    </div>
                    <button
                      type="submit"
                      disabled={busyActionKey === `credentials:${ride.id}`}
                      className="min-h-[44px] px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold disabled:opacity-60"
                      data-testid="ride-lobby-rotate-credentials-btn"
                    >
                      {ride.hasPassword ? 'Rotate Group Password' : 'Set Group Credentials'}
                    </button>
                  </form>
                )}
              </div>
            )}
          </section>
        )}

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

              const canRemoveThisParticipant =
                isLeader &&
                Boolean(onRemoveParticipant) &&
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

                  {(canAssignParticipantAsSweep ||
                    canTransferLeaderToParticipant ||
                    canRemoveThisParticipant) && (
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
                          className="w3d-btn-secondary min-h-[40px] px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-xs font-semibold text-slate-800 dark:text-slate-100 inline-flex items-center gap-1.5 disabled:opacity-60"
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
                          className="w3d-btn-secondary min-h-[40px] px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-xs font-semibold text-slate-800 dark:text-slate-100 inline-flex items-center gap-1.5 disabled:opacity-60"
                          data-testid={`transfer-leader-${participant.userId}`}
                        >
                          <Crown className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400 shrink-0" />
                          <span>Transfer Leader</span>
                        </button>
                      )}
                      {canRemoveThisParticipant && (
                        <button
                          type="button"
                          disabled={
                            busyActionKey === `remove-participant:${participant.userId}`
                          }
                          onClick={() => setRemoveTargetUserId(participant.userId)}
                          className="min-h-[40px] px-3 py-1.5 rounded-xl border border-rose-200 dark:border-rose-900/60 bg-rose-50 hover:bg-rose-100 dark:bg-rose-950/40 text-xs font-semibold text-rose-700 dark:text-rose-200 inline-flex items-center gap-1.5 disabled:opacity-60"
                          data-testid={`remove-participant-${participant.userId}`}
                        >
                          <UserMinus className="w-3.5 h-3.5 shrink-0" />
                          <span>Remove</span>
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
                className={`min-h-[44px] px-4 py-2 rounded-xl text-xs font-semibold transition-colors whitespace-nowrap ${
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
              Sweep designation and leadership transfer unlock once additional participants join this ride.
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

      {/* Leader QR Access Modal */}
      {qrModalOpen && isLeader && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="leader-qr-dialog-title"
          className="fixed inset-0 z-[150] bg-slate-950/60 backdrop-blur-sm flex items-center justify-center p-4"
          data-testid="ride-lobby-qr-modal"
        >
          <div className="w-full max-w-md rounded-3xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-2xl p-5 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2
                  id="leader-qr-dialog-title"
                  className="text-lg font-bold text-slate-900 dark:text-white"
                >
                  Group Ride QR Code
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Scanning previews the ride and sends a join request for your approval.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setQrModalOpen(false)}
                aria-label="Close QR dialog"
                className="w-10 h-10 rounded-xl flex items-center justify-center text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {ride.allowQrJoining && ride.qrActive && qrSvg && leaderQrToken ? (
              <div className="space-y-3">
                <div className="mx-auto w-60 h-60 rounded-2xl bg-white p-3 border border-slate-200 shadow-inner flex items-center justify-center">
                  <svg
                    viewBox={`0 0 ${qrSvg.svg.viewBoxSize} ${qrSvg.svg.viewBoxSize}`}
                    className="w-full h-full"
                    role="img"
                    aria-label={`QR code for ${ride.name}`}
                  >
                    <rect
                      x={0}
                      y={0}
                      width={qrSvg.svg.viewBoxSize}
                      height={qrSvg.svg.viewBoxSize}
                      fill="#ffffff"
                    />
                    <path d={qrSvg.svg.pathData} fill="#0f172a" />
                  </svg>
                </div>

                <p className="text-center text-[11px] font-mono text-slate-500 dark:text-slate-400 break-all">
                  Version #{leaderQrToken.qrTokenVersion} · Token: {leaderQrToken.qrToken}
                </p>

                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => void handleCopyQrToken()}
                    className="min-h-[44px] px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 text-xs font-semibold text-slate-800 dark:text-slate-200 inline-flex items-center justify-center gap-1.5"
                  >
                    <Copy className="w-4 h-4" />
                    <span>Copy Token</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleDownloadQrPng}
                    className="min-h-[44px] px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 text-xs font-semibold text-slate-800 dark:text-slate-200 inline-flex items-center justify-center gap-1.5"
                  >
                    <Download className="w-4 h-4" />
                    <span>Save PNG</span>
                  </button>
                </div>
              </div>
            ) : (
              <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-4 text-center space-y-2">
                <p className="text-sm font-semibold text-slate-800 dark:text-slate-200">
                  QR joining is currently inactive
                </p>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Regenerate the QR code to activate a fresh token and invalidate prior scans.
                </p>
              </div>
            )}

            <div className="flex gap-2 pt-1">
              {onRegenerateQr && (
                <button
                  type="button"
                  disabled={busyActionKey === `qr-regenerate:${ride.id}`}
                  onClick={() =>
                    void runAction(async () => {
                      await onRegenerateQr(ride.id);
                    })
                  }
                  className="flex-1 min-h-[44px] px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 disabled:opacity-60"
                  data-testid="ride-lobby-regenerate-qr-btn"
                >
                  <RefreshCw className="w-4 h-4" />
                  <span>{ride.qrActive ? 'Regenerate QR' : 'Activate Fresh QR'}</span>
                </button>
              )}
              {onRevokeQr && ride.qrActive && (
                <button
                  type="button"
                  disabled={busyActionKey === `qr-revoke:${ride.id}`}
                  onClick={() => void runAction(() => onRevokeQr(ride.id))}
                  className="min-h-[44px] px-4 py-2 rounded-xl border border-rose-200 dark:border-rose-900/60 bg-rose-50 dark:bg-rose-950/40 text-xs font-semibold text-rose-700 dark:text-rose-200 disabled:opacity-60"
                  data-testid="ride-lobby-revoke-qr-btn"
                >
                  Revoke QR
                </button>
              )}
            </div>
          </div>
        </div>
      )}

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
              : 'You will leave this ride lobby and return to the Group Ride dashboard.'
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
            ? `${transferTarget.displayName} will become the leader of "${ride.name}" with full ride role and lifecycle controls.`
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

      <ConfirmDialog
        open={Boolean(removeTarget)}
        title="Remove rider from Group Ride?"
        description={
          removeTarget
            ? `${removeTarget.displayName} will be removed from "${ride.name}" immediately.`
            : ''
        }
        confirmLabel="Remove Rider"
        destructive
        onConfirm={() => {
          const targetId = removeTarget?.userId;
          setRemoveTargetUserId(null);
          if (targetId && onRemoveParticipant) {
            void runAction(() => onRemoveParticipant(ride.id, targetId));
          }
        }}
        onCancel={() => setRemoveTargetUserId(null)}
      />
    </div>
  );
};
