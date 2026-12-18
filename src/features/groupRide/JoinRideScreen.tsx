import React, { useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  AtSign,
  Check,
  CheckCircle2,
  Clock,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  QrCode,
  ShieldCheck,
  UserCheck,
  UsersRound,
  X,
} from 'lucide-react';
import type { AuthState } from '../../services/auth/authState';
import { useAndroidBackHandler } from '../../utils/androidBackNavigation';
import type {
  GroupRideJoiningMethod,
  GroupRideSafePreview,
  MyGroupRideInvitationItem,
  MyGroupRideRequestItem,
} from './groupRideTypes';
import {
  getTransportCategoryOption,
  normalizeGroupUsername,
  validateGroupUsername,
} from './groupRideLogic';
import { GroupRideTransportIcon } from './GroupRideTransportIcon';
import { QrScannerPanel } from './QrScannerPanel';

type JoinTab = 'invites' | 'qr' | 'credentials';

interface JoinRideScreenProps {
  auth: AuthState;
  myInvitations?: readonly MyGroupRideInvitationItem[];
  myJoinRequests?: readonly MyGroupRideRequestItem[];
  busyActionKey?: string | null;
  serverError?: string | null;
  onBack: () => void;
  onOpenProfile?: () => void;
  onPreviewByQr?: (qrToken: string) => Promise<GroupRideSafePreview>;
  onPreviewByCredentials?: (
    groupUsername: string,
    groupPassword: string
  ) => Promise<GroupRideSafePreview>;
  onRequestJoin?: (params: {
    rideId: string;
    joinMethod: GroupRideJoiningMethod;
    secret: string;
  }) => Promise<{ outcome: 'created' | 'already_pending' }>;
  onCancelJoinRequest?: (requestId: string) => Promise<void>;
  onRespondInvitation?: (
    invitationId: string,
    decision: 'accept' | 'decline'
  ) => Promise<string | null>;
  onOpenJoinedRide?: (rideId: string) => void;
}

export const JoinRideScreen: React.FC<JoinRideScreenProps> = ({
  auth,
  myInvitations = [],
  myJoinRequests = [],
  busyActionKey = null,
  serverError = null,
  onBack,
  onOpenProfile,
  onPreviewByQr,
  onPreviewByCredentials,
  onRequestJoin,
  onCancelJoinRequest,
  onRespondInvitation,
  onOpenJoinedRide,
}) => {
  const [activeTab, setActiveTab] = useState<JoinTab>(
    myInvitations.length > 0 ? 'invites' : 'qr'
  );
  const [credentialUsername, setCredentialUsername] = useState('');
  const [credentialPassword, setCredentialPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  const [previewState, setPreviewState] = useState<{
    preview: GroupRideSafePreview;
    method: GroupRideJoiningMethod;
    secret: string;
  } | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [feedbackBanner, setFeedbackBanner] = useState<string | null>(null);

  useAndroidBackHandler(() => {
    onBack();
    return true;
  }, true, 15);

  const isSignedOut =
    auth.phase === 'signed-out' || auth.phase === 'profile-setup';
  const effectiveError = localError || serverError;

  const isPreviewBusy =
    busyActionKey === 'preview-qr' || busyActionKey === 'preview-credentials';
  const isSubmittingRequest =
    previewState !== null &&
    busyActionKey === `request-join:${previewState.preview.rideId}`;

  const handleQrTokenScanned = async (qrToken: string) => {
    setLocalError(null);
    setFeedbackBanner(null);
    if (isSignedOut) {
      setLocalError('Sign in on My Profile before previewing or joining a Group Ride.');
      return;
    }
    if (!onPreviewByQr) return;
    try {
      const preview = await onPreviewByQr(qrToken);
      setPreviewState({ preview, method: 'qr', secret: qrToken });
    } catch (err) {
      setPreviewState(null);
      setLocalError(
        err instanceof Error ? err.message : 'Unable to preview that Group Ride QR.'
      );
    }
  };

  const handleCredentialsLookup = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setLocalError(null);
    setFeedbackBanner(null);
    if (isSignedOut) {
      setLocalError('Sign in on My Profile before verifying Group Ride credentials.');
      return;
    }
    const usernameError = validateGroupUsername(credentialUsername);
    if (usernameError) {
      setLocalError(usernameError);
      return;
    }
    if (!credentialPassword) {
      setLocalError('Enter the Group Password provided by your ride leader.');
      return;
    }
    if (!onPreviewByCredentials) return;
    const normalized = normalizeGroupUsername(credentialUsername);
    try {
      const preview = await onPreviewByCredentials(normalized, credentialPassword);
      setPreviewState({
        preview,
        method: 'credentials',
        secret: credentialPassword,
      });
    } catch (err) {
      setPreviewState(null);
      setLocalError(
        err instanceof Error ? err.message : 'Invalid Group Username or Group Password.'
      );
    }
  };

  const handleSendJoinRequest = async () => {
    if (!previewState || !onRequestJoin) return;
    setLocalError(null);
    setFeedbackBanner(null);
    try {
      const res = await onRequestJoin({
        rideId: previewState.preview.rideId,
        joinMethod: previewState.method,
        secret: previewState.secret,
      });
      const rideTitle = previewState.preview.name;
      setPreviewState(null);
      setCredentialPassword('');
      setFeedbackBanner(
        res.outcome === 'already_pending'
          ? `Your join request for "${rideTitle}" is already pending leader approval.`
          : `Join request sent for "${rideTitle}". You will enter once the ride leader approves.`
      );
    } catch (err) {
      setLocalError(
        err instanceof Error ? err.message : 'Could not send join request.'
      );
    }
  };

  const handleInvitationAction = async (
    invitation: MyGroupRideInvitationItem,
    decision: 'accept' | 'decline'
  ) => {
    if (!onRespondInvitation) return;
    setLocalError(null);
    setFeedbackBanner(null);
    try {
      const joinedRideId = await onRespondInvitation(invitation.invitationId, decision);
      if (decision === 'accept' && joinedRideId) {
        onOpenJoinedRide?.(joinedRideId);
      } else {
        setFeedbackBanner(`Declined invitation to "${invitation.rideName}".`);
      }
    } catch (err) {
      setLocalError(
        err instanceof Error ? err.message : 'Could not update ride invitation.'
      );
    }
  };

  const previewCanRequest =
    previewState !== null &&
    previewState.preview.callerMembershipStatus !== 'active' &&
    previewState.preview.existingRequestStatus !== 'pending' &&
    (previewState.preview.status === 'lobby' || previewState.preview.status === 'active') &&
    previewState.preview.participantCount < previewState.preview.maxParticipants &&
    (previewState.method === 'qr'
      ? previewState.preview.allowQrJoining
      : previewState.preview.allowCredentialJoining);

  return (
    <div
      className="w3d-screen h-full w-full overflow-y-auto pb-[calc(66px+28px+env(safe-area-inset-bottom,0px))] md:pb-8 bg-gradient-to-br from-slate-100 via-slate-50 to-blue-50 dark:from-slate-950 dark:via-slate-950 dark:to-blue-950/30"
      data-testid="join-ride-screen"
    >
      <div className="max-w-3xl mx-auto px-3 sm:px-6 pt-[calc(10mm+12px)] pb-6 md:py-8 space-y-5">
        {/* Header */}
        <div className="flex items-start gap-3">
          <button
            type="button"
            onClick={onBack}
            aria-label="Back to Group Ride"
            className="w3d-btn-pill w-11 h-11 rounded-2xl border border-white/80 dark:border-white/10 bg-white/85 dark:bg-slate-900/85 backdrop-blur-xl shadow-sm flex items-center justify-center text-slate-700 dark:text-slate-200 hover:bg-white dark:hover:bg-slate-800 active:scale-95 transition-all shrink-0"
            data-testid="join-ride-back-btn"
          >
            <ArrowLeft className="w-5 h-5" />
          </button>
          <div className="min-w-0 flex-1">
            <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 dark:text-white text-balance">
              Join Group Ride
            </h1>
            <p className="w3d-canvas-muted mt-0.5 text-xs sm:text-sm text-slate-600 dark:text-slate-400">
              Accept a friend invitation, scan a leader&apos;s Group Ride QR, or verify with Group Username &amp; Password.
            </p>
          </div>
        </div>

        {/* Signed-out Notice */}
        {isSignedOut && (
          <div
            role="status"
            className="w3d-status-warning rounded-2xl border border-amber-200/80 dark:border-amber-800/60 bg-amber-50/85 dark:bg-amber-950/55 backdrop-blur-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-sm text-amber-950 dark:text-amber-100"
            data-testid="join-ride-auth-permission-state"
          >
            <div className="flex items-start gap-3">
              <UserCheck className="w-5 h-5 mt-0.5 shrink-0 text-amber-600 dark:text-amber-300" />
              <div>
                <p className="font-semibold">Account sign-in required</p>
                <p className="text-xs opacity-90 mt-0.5">
                  Sign in and complete your ChaTrack profile on My Profile to join a Group Ride.
                </p>
              </div>
            </div>
            {onOpenProfile && (
              <button
                type="button"
                onClick={onOpenProfile}
                className="w3d-btn-secondary min-h-[44px] px-4 py-2 rounded-xl bg-white dark:bg-slate-900 border border-amber-300/80 dark:border-amber-700 text-xs font-semibold text-amber-950 dark:text-amber-100 whitespace-nowrap shrink-0"
                data-testid="join-ride-open-profile-btn"
              >
                Open My Profile
              </button>
            )}
          </div>
        )}

        {feedbackBanner && (
          <div
            role="status"
            className="w3d-status-success rounded-2xl border border-emerald-300/80 dark:border-emerald-800/70 bg-emerald-50/90 dark:bg-emerald-950/60 p-3.5 flex items-start gap-3 text-xs sm:text-sm text-emerald-950 dark:text-emerald-100"
            data-testid="join-ride-feedback"
          >
            <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" />
            <span>{feedbackBanner}</span>
          </div>
        )}

        {effectiveError && (
          <div
            role="alert"
            className="w3d-status-danger rounded-2xl border border-rose-300/80 dark:border-rose-800/70 bg-rose-50/90 dark:bg-rose-950/60 p-3.5 flex items-start gap-3 text-xs sm:text-sm text-rose-950 dark:text-rose-100"
            data-testid="join-ride-error"
          >
            <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
            <span>{effectiveError}</span>
          </div>
        )}

        {/* Mode Switcher */}
        <div
          role="tablist"
          aria-label="Join ride methods"
          className="grid grid-cols-3 gap-1.5 p-1.5 rounded-2xl bg-white/80 dark:bg-slate-900/80 border border-white/80 dark:border-white/10 shadow-sm"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'invites'}
            onClick={() => {
              setActiveTab('invites');
              setLocalError(null);
            }}
            className={`min-h-[44px] px-2.5 py-2 rounded-xl text-xs font-semibold transition-all inline-flex items-center justify-center gap-1.5 whitespace-nowrap ${
              activeTab === 'invites'
                ? 'bg-blue-600 text-white shadow-sm'
                : 'text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
            }`}
            data-testid="join-tab-invites"
          >
            <UsersRound className="w-4 h-4 shrink-0" />
            <span>
              Invites{myInvitations.length > 0 ? ` (${myInvitations.length})` : ''}
            </span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'qr'}
            onClick={() => {
              setActiveTab('qr');
              setLocalError(null);
            }}
            className={`min-h-[44px] px-2.5 py-2 rounded-xl text-xs font-semibold transition-all inline-flex items-center justify-center gap-1.5 whitespace-nowrap ${
              activeTab === 'qr'
                ? 'bg-blue-600 text-white shadow-sm'
                : 'text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
            }`}
            data-testid="join-tab-qr"
          >
            <QrCode className="w-4 h-4 shrink-0" />
            <span>Scan QR</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'credentials'}
            onClick={() => {
              setActiveTab('credentials');
              setLocalError(null);
            }}
            className={`min-h-[44px] px-2.5 py-2 rounded-xl text-xs font-semibold transition-all inline-flex items-center justify-center gap-1.5 whitespace-nowrap ${
              activeTab === 'credentials'
                ? 'bg-blue-600 text-white shadow-sm'
                : 'text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
            }`}
            data-testid="join-tab-credentials"
          >
            <KeyRound className="w-4 h-4 shrink-0" />
            <span>Credentials</span>
          </button>
        </div>

        {/* Active Joining Panel */}
        <section className="w3d-card rounded-3xl border border-white/80 dark:border-white/10 bg-white/85 dark:bg-slate-900/85 backdrop-blur-xl shadow-[0_10px_30px_rgba(15,23,42,0.06)] p-5 space-y-4">
          {activeTab === 'invites' && (
            <div className="space-y-3" data-testid="join-invites-panel">
              <div>
                <h2 className="text-base font-bold text-slate-900 dark:text-white">
                  Friend Invitations
                </h2>
                <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400">
                  Direct invitations from accepted ChaTrack friends enter the ride lobby immediately when accepted.
                </p>
              </div>

              {myInvitations.length === 0 ? (
                <div className="w3d-surface-secondary rounded-2xl border border-slate-200/70 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-950/50 p-5 text-center space-y-1.5">
                  <UsersRound className="w-6 h-6 mx-auto text-slate-400" />
                  <p className="text-sm font-semibold text-slate-800 dark:text-slate-200">
                    No pending friend invitations
                  </p>
                  <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400">
                    Ask a ride leader who is in your ChaTrack Friends list to invite you, or scan their Group Ride QR code.
                  </p>
                </div>
              ) : (
                <div className="space-y-2.5">
                  {myInvitations.map((inv) => {
                    const transport = getTransportCategoryOption(inv.transportCategory);
                    const acceptBusy =
                      busyActionKey === `friend-invite:accept:${inv.invitationId}`;
                    const declineBusy =
                      busyActionKey === `friend-invite:decline:${inv.invitationId}`;
                    return (
                      <div
                        key={inv.invitationId}
                        className="w3d-row-card rounded-2xl border border-slate-200/80 dark:border-slate-800 bg-white/90 dark:bg-slate-950/60 p-4 space-y-3"
                        data-testid={`friend-invite-card-${inv.invitationId}`}
                      >
                        <div className="flex items-start gap-3">
                          <div className="w3d-surface-secondary w-10 h-10 rounded-xl bg-blue-50 dark:bg-blue-950/60 text-blue-600 dark:text-blue-300 flex items-center justify-center shrink-0">
                            <GroupRideTransportIcon category={inv.transportCategory} className="w-5 h-5" />
                          </div>
                          <div className="min-w-0 flex-1">
                            <p className="text-sm font-bold text-slate-900 dark:text-white truncate">
                              {inv.rideName}
                            </p>
                            <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400">
                              From {inv.inviterDisplayName} (@{inv.inviterUsername}) · {transport.label} ·{' '}
                              <span className="font-mono tabular-nums">
                                {inv.participantCount} / {inv.maxParticipants} riders
                              </span>
                            </p>
                            {inv.destination && (
                              <p className="w3d-muted text-xs text-slate-600 dark:text-slate-300 mt-1">
                                Destination: {inv.destination}
                              </p>
                            )}
                          </div>
                        </div>

                        <div className="flex gap-2.5">
                          <button
                            type="button"
                            disabled={acceptBusy || declineBusy}
                            onClick={() => void handleInvitationAction(inv, 'decline')}
                            className="w3d-btn-secondary min-h-[44px] px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-xs font-semibold text-slate-800 dark:text-slate-200 inline-flex items-center justify-center gap-1.5 disabled:opacity-60"
                            data-testid={`decline-invite-${inv.invitationId}`}
                          >
                            <X className="w-4 h-4" />
                            <span>Decline</span>
                          </button>
                          <button
                            type="button"
                            disabled={acceptBusy || declineBusy}
                            onClick={() => void handleInvitationAction(inv, 'accept')}
                            className="w3d-btn-primary flex-1 min-h-[44px] px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 disabled:opacity-60"
                            data-testid={`accept-invite-${inv.invitationId}`}
                          >
                            {acceptBusy ? (
                              <Loader2 className="w-4 h-4 animate-spin" />
                            ) : (
                              <Check className="w-4 h-4" />
                            )}
                            <span>{acceptBusy ? 'Joining…' : 'Accept & Join Ride'}</span>
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {activeTab === 'qr' && (
            <div className="space-y-4" data-testid="join-qr-panel">
              <QrScannerPanel
                isBusy={isPreviewBusy || isSubmittingRequest}
                onTokenScanned={(token) => void handleQrTokenScanned(token)}
              />
            </div>
          )}

          {activeTab === 'credentials' && (
            <form
              onSubmit={handleCredentialsLookup}
              className="space-y-4"
              data-testid="join-credentials-panel"
            >
              <div>
                <h2 className="text-base font-bold text-slate-900 dark:text-white">
                  Join by Group Credentials
                </h2>
                <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400">
                  Enter the Group Username and Password shared by your ride leader. After verification, you can review the ride and request leader approval.
                </p>
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="join-group-username"
                  className="block text-sm font-semibold text-slate-900 dark:text-white"
                >
                  Group Username
                </label>
                <div className="relative">
                  <AtSign className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    id="join-group-username"
                    type="text"
                    value={credentialUsername}
                    disabled={isPreviewBusy}
                    placeholder="sunday_coastal_loop"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    onChange={(e) => {
                      setCredentialUsername(e.target.value);
                      if (localError) setLocalError(null);
                    }}
                    className="w3d-input w-full min-h-[44px] pl-9 pr-3.5 py-2.5 rounded-2xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-sm text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono"
                    data-testid="join-credentials-username-input"
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="join-group-password"
                  className="block text-sm font-semibold text-slate-900 dark:text-white"
                >
                  Group Password
                </label>
                <div className="relative">
                  <input
                    id="join-group-password"
                    type={showPassword ? 'text' : 'password'}
                    value={credentialPassword}
                    disabled={isPreviewBusy}
                    placeholder="Enter group password"
                    onChange={(e) => {
                      setCredentialPassword(e.target.value);
                      if (localError) setLocalError(null);
                    }}
                    className="w3d-input w-full min-h-[44px] pl-3.5 pr-11 py-2.5 rounded-2xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-sm text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500"
                    data-testid="join-credentials-password-input"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((prev) => !prev)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    className="absolute right-0.5 top-1/2 -translate-y-1/2 w-10 h-10 flex items-center justify-center text-slate-500 hover:text-slate-700 dark:text-slate-400"
                  >
                    {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              <button
                type="submit"
                disabled={isPreviewBusy || !credentialUsername.trim() || !credentialPassword}
                className="w3d-btn-primary w-full min-h-[44px] px-4 py-2.5 rounded-2xl bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold shadow-sm transition-all inline-flex items-center justify-center gap-2 disabled:opacity-60"
                data-testid="join-credentials-verify-btn"
              >
                {isPreviewBusy && <Loader2 className="w-4 h-4 animate-spin" />}
                <span>{isPreviewBusy ? 'Verifying…' : 'Verify & Preview Ride'}</span>
              </button>
            </form>
          )}

          {/* Safe Ride Preview Card */}
          {previewState && (
            <div
              className="w3d-surface-secondary rounded-2xl border border-blue-200 dark:border-blue-800 bg-blue-50/75 dark:bg-blue-950/40 p-4 space-y-3"
              data-testid="join-ride-safe-preview"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-start gap-3 min-w-0">
                  <div className="w-10 h-10 rounded-xl bg-blue-600 text-white flex items-center justify-center shrink-0">
                    <GroupRideTransportIcon
                      category={previewState.preview.transportCategory}
                      className="w-5 h-5"
                    />
                  </div>
                  <div className="min-w-0">
                    <p className="text-sm font-bold text-slate-900 dark:text-white truncate">
                      {previewState.preview.name}
                    </p>
                    <p className="w3d-muted text-xs text-slate-600 dark:text-slate-300">
                      Leader: {previewState.preview.leaderDisplayName} (@{previewState.preview.leaderUsername}) ·{' '}
                      <span className="font-mono tabular-nums">
                        {previewState.preview.participantCount} / {previewState.preview.maxParticipants} riders
                      </span>
                    </p>
                    {previewState.preview.groupUsername && (
                      <p className="w3d-muted text-xs font-mono text-slate-500 dark:text-slate-400 mt-0.5">
                        @{previewState.preview.groupUsername}
                        {previewState.preview.destination
                          ? ` · ${previewState.preview.destination}`
                          : ''}
                      </p>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setPreviewState(null)}
                  aria-label="Dismiss preview"
                  className="w-9 h-9 rounded-xl flex items-center justify-center text-slate-500 hover:bg-white/60 dark:hover:bg-slate-800"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              {previewState.preview.callerMembershipStatus === 'active' ? (
                <div className="flex items-center justify-between gap-3 pt-1">
                  <span className="text-xs font-medium text-emerald-700 dark:text-emerald-300">
                    You are already an active participant in this Group Ride.
                  </span>
                  {onOpenJoinedRide && (
                    <button
                      type="button"
                      onClick={() => onOpenJoinedRide(previewState.preview.rideId)}
                      className="min-h-[44px] px-4 py-2 rounded-xl bg-blue-600 text-white text-xs font-semibold"
                    >
                      Open Ride
                    </button>
                  )}
                </div>
              ) : previewState.preview.existingRequestStatus === 'pending' ? (
                <p className="text-xs font-medium text-amber-800 dark:text-amber-300">
                  Your join request is already pending approval from the ride leader.
                </p>
              ) : previewState.preview.participantCount >= previewState.preview.maxParticipants ? (
                <p className="text-xs font-medium text-rose-700 dark:text-rose-300">
                  This Group Ride has already reached its 20-rider capacity limit.
                </p>
              ) : (
                <button
                  type="button"
                  disabled={!previewCanRequest || isSubmittingRequest}
                  onClick={() => void handleSendJoinRequest()}
                  className="w3d-btn-primary w-full min-h-[44px] px-4 py-2.5 rounded-2xl bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold inline-flex items-center justify-center gap-2 disabled:opacity-60"
                  data-testid="join-ride-submit-request-btn"
                >
                  {isSubmittingRequest ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <ShieldCheck className="w-4 h-4" />
                  )}
                  <span>
                    {isSubmittingRequest
                      ? 'Sending Request…'
                      : 'Request Leader Approval to Join'}
                  </span>
                </button>
              )}
            </div>
          )}
        </section>

        {/* My Pending / Recent Join Requests */}
        {myJoinRequests.length > 0 && (
          <section
            aria-labelledby="my-join-requests-heading"
            className="w3d-card rounded-3xl border border-white/80 dark:border-white/10 bg-white/85 dark:bg-slate-900/85 backdrop-blur-xl shadow-[0_10px_30px_rgba(15,23,42,0.06)] p-5 space-y-3"
            data-testid="my-join-requests-section"
          >
            <div className="flex items-center justify-between gap-2">
              <h2
                id="my-join-requests-heading"
                className="text-base font-bold text-slate-900 dark:text-white"
              >
                Your Join Requests
              </h2>
              <span className="w3d-muted text-xs font-mono tabular-nums text-slate-500">
                {myJoinRequests.length}
              </span>
            </div>

            <div className="space-y-2.5">
              {myJoinRequests.map((req) => {
                const statusLabel =
                  req.status === 'pending'
                    ? 'Waiting for leader'
                    : req.status === 'rejected'
                      ? 'Declined'
                      : 'Reset after credential rotation';
                const isCancelling = busyActionKey === `cancel-request:${req.requestId}`;
                return (
                  <div
                    key={req.requestId}
                    className="w3d-row-card rounded-2xl border border-slate-200/80 dark:border-slate-800 bg-white/90 dark:bg-slate-950/60 p-3.5 flex items-center justify-between gap-3"
                    data-testid={`my-join-request-${req.requestId}`}
                  >
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-slate-900 dark:text-white truncate">
                        {req.rideName}
                      </p>
                      <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400">
                        {req.joinMethod === 'qr' ? 'QR Code' : 'Credentials'} · {statusLabel}
                      </p>
                    </div>

                    {req.status === 'pending' ? (
                      <button
                        type="button"
                        disabled={isCancelling}
                        onClick={() => void onCancelJoinRequest?.(req.requestId)}
                        className="w3d-btn-secondary min-h-[44px] px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 text-xs font-semibold text-slate-800 dark:text-slate-200 shrink-0 disabled:opacity-60"
                        data-testid={`cancel-join-request-${req.requestId}`}
                      >
                        {isCancelling ? 'Cancelling…' : 'Cancel'}
                      </button>
                    ) : (
                      <Clock className="w-4 h-4 text-slate-400 shrink-0" />
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        )}
      </div>
    </div>
  );
};
