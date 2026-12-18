import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  AtSign,
  CheckCircle2,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Lock,
  QrCode,
  ShieldCheck,
  UserCheck,
  UsersRound,
  XCircle,
} from 'lucide-react';
import type { AuthState } from '../../services/auth/authState';
import { useAndroidBackHandler } from '../../utils/androidBackNavigation';
import {
  GROUP_RIDE_MAX_PARTICIPANTS,
  GROUP_RIDE_TRANSPORT_OPTIONS,
  type CreateGroupRideInput,
  type GroupRideTransportCategory,
} from './groupRideTypes';
import {
  normalizeGroupUsername,
  resolveCurrentRiderIdentity,
  validateCreateRideInput,
  validateGroupUsername,
  type CreateRideValidationErrors,
} from './groupRideLogic';
import { GroupRideTransportIcon } from './GroupRideTransportIcon';

interface CreateRideScreenProps {
  auth: AuthState;
  isSubmitting?: boolean;
  serverError?: string | null;
  onCancel: () => void;
  onCreateRide: (input: CreateGroupRideInput) => Promise<void> | void;
  onCheckUsernameAvailability?: (username: string) => Promise<boolean>;
  onOpenProfile?: () => void;
}

export const CreateRideScreen: React.FC<CreateRideScreenProps> = ({
  auth,
  isSubmitting = false,
  serverError = null,
  onCancel,
  onCreateRide,
  onCheckUsernameAvailability,
  onOpenProfile,
}) => {
  const [name, setName] = useState('');
  const [destination, setDestination] = useState('');
  const [description, setDescription] = useState('');
  const [transportCategory, setTransportCategory] =
    useState<GroupRideTransportCategory>('motorcycle');

  const [allowQrJoining, setAllowQrJoining] = useState(true);
  const [allowCredentialJoining, setAllowCredentialJoining] = useState(true);
  const [allowFriendInvitations, setAllowFriendInvitations] = useState(true);
  const [groupUsername, setGroupUsername] = useState('');
  const [groupPassword, setGroupPassword] = useState('');
  const [confirmGroupPassword, setConfirmGroupPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  const [usernameStatus, setUsernameStatus] = useState<
    'idle' | 'checking' | 'available' | 'taken'
  >('idle');
  const [errors, setErrors] = useState<CreateRideValidationErrors>({});
  const [localError, setLocalError] = useState<string | null>(null);

  useAndroidBackHandler(() => {
    onCancel();
    return true;
  }, true, 15);

  const isSignedOut =
    auth.phase === 'signed-out' || auth.phase === 'profile-setup';
  const leaderIdentity = resolveCurrentRiderIdentity(auth);
  const effectiveError = localError || serverError;

  useEffect(() => {
    if (
      !onCheckUsernameAvailability ||
      isSignedOut ||
      (!allowCredentialJoining && !groupUsername.trim())
    ) {
      setUsernameStatus('idle');
      return;
    }
    const formatErr = validateGroupUsername(groupUsername);
    if (formatErr) {
      setUsernameStatus('idle');
      return;
    }
    const normalized = normalizeGroupUsername(groupUsername);
    let cancelled = false;
    setUsernameStatus('checking');
    const timer = window.setTimeout(() => {
      void onCheckUsernameAvailability(normalized)
        .then((available) => {
          if (!cancelled) {
            setUsernameStatus(available ? 'available' : 'taken');
          }
        })
        .catch(() => {
          if (!cancelled) setUsernameStatus('idle');
        });
    }, 320);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    allowCredentialJoining,
    groupUsername,
    isSignedOut,
    onCheckUsernameAvailability,
  ]);

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setLocalError(null);
    if (isSignedOut) {
      setLocalError(
        'Sign in and complete your ChaTrack profile on My Profile before creating a Group Ride.'
      );
      return;
    }

    const input: CreateGroupRideInput = {
      name,
      destination,
      description,
      transportCategory,
      groupUsername: groupUsername.trim() ? normalizeGroupUsername(groupUsername) : '',
      groupPassword,
      confirmGroupPassword,
      allowQrJoining,
      allowCredentialJoining,
      allowFriendInvitations,
    };
    const result = validateCreateRideInput(input);
    if (!result.valid) {
      setErrors(result.errors);
      return;
    }
    if (usernameStatus === 'taken') {
      setErrors({
        groupUsername: 'That Group Username is already in use by another active ride.',
      });
      return;
    }
    setErrors({});
    try {
      await onCreateRide(input);
    } catch (err) {
      setLocalError(
        err instanceof Error ? err.message : 'Could not create the Group Ride right now.'
      );
    }
  };

  return (
    <div
      className="w3d-screen h-full w-full overflow-y-auto pb-[calc(66px+28px+env(safe-area-inset-bottom,0px))] md:pb-8 bg-gradient-to-br from-slate-100 via-slate-50 to-blue-50 dark:from-slate-950 dark:via-slate-950 dark:to-blue-950/30"
      data-testid="create-ride-screen"
    >
      <div className="max-w-3xl mx-auto px-3 sm:px-6 pt-[calc(10mm+12px)] pb-6 md:py-8 space-y-5">
        {/* Header */}
        <div className="flex items-start gap-3">
          <button
            type="button"
            onClick={onCancel}
            aria-label="Back to Group Ride"
            className="w3d-btn-pill w-11 h-11 rounded-2xl border border-white/80 dark:border-white/10 bg-white/85 dark:bg-slate-900/85 backdrop-blur-xl shadow-sm flex items-center justify-center text-slate-700 dark:text-slate-200 hover:bg-white dark:hover:bg-slate-800 active:scale-95 transition-all shrink-0"
            data-testid="create-ride-back-btn"
          >
            <ArrowLeft className="w-5 h-5" />
          </button>
          <div className="min-w-0 flex-1">
            <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 dark:text-white text-balance">
              Create Group Ride
            </h1>
            <p className="w3d-canvas-muted mt-0.5 text-xs sm:text-sm text-slate-600 dark:text-slate-400">
              Configure your ride details, joining controls, and transport mode. You become the ride leader automatically.
            </p>
          </div>
        </div>

        {/* Account Sign-in Requirement */}
        {isSignedOut && (
          <div
            role="status"
            className="w3d-status-warning rounded-2xl border border-amber-200/80 dark:border-amber-800/60 bg-amber-50/85 dark:bg-amber-950/55 backdrop-blur-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-sm text-amber-950 dark:text-amber-100"
            data-testid="create-ride-auth-permission-state"
          >
            <div className="flex items-start gap-3">
              <UserCheck className="w-5 h-5 mt-0.5 shrink-0 text-amber-600 dark:text-amber-300" />
              <div>
                <p className="font-semibold">Account sign-in required</p>
                <p className="text-xs opacity-90 mt-0.5">
                  Sign in and complete your ChaTrack profile on My Profile to create a Group Ride.
                </p>
              </div>
            </div>
            {onOpenProfile && (
              <button
                type="button"
                onClick={onOpenProfile}
                className="w3d-btn-secondary min-h-[44px] px-4 py-2 rounded-xl bg-white dark:bg-slate-900 border border-amber-300/80 dark:border-amber-700 text-xs font-semibold text-amber-950 dark:text-amber-100 whitespace-nowrap shrink-0"
                data-testid="create-ride-open-profile-btn"
              >
                Open My Profile
              </button>
            )}
          </div>
        )}

        <form
          onSubmit={handleSubmit}
          noValidate
          className="w3d-card rounded-3xl border border-white/80 dark:border-white/10 bg-white/85 dark:bg-slate-900/85 backdrop-blur-xl shadow-[0_10px_30px_rgba(15,23,42,0.06)] p-5 sm:p-6 space-y-5"
        >
          {/* Ride Name (required) */}
          <div className="space-y-1.5">
            <label
              htmlFor="group-ride-name"
              className="block text-sm font-semibold text-slate-900 dark:text-white"
            >
              Ride name <span className="text-rose-600 dark:text-rose-400">*</span>
            </label>
            <input
              id="group-ride-name"
              type="text"
              value={name}
              maxLength={80}
              disabled={isSubmitting}
              placeholder="e.g. Sunday Coastal Loop"
              onChange={(e) => {
                setName(e.target.value);
                if (errors.name) setErrors((prev) => ({ ...prev, name: undefined }));
                if (localError) setLocalError(null);
              }}
              aria-invalid={Boolean(errors.name)}
              aria-describedby={errors.name ? 'group-ride-name-error' : undefined}
              className="w3d-input w-full min-h-[44px] px-3.5 py-2.5 rounded-2xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-sm text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-60"
              data-testid="create-ride-name-input"
            />
            {errors.name && (
              <p
                id="group-ride-name-error"
                role="alert"
                className="w3d-danger-text text-xs font-medium text-rose-600 dark:text-rose-400"
                data-testid="create-ride-name-error"
              >
                {errors.name}
              </p>
            )}
          </div>

          {/* Transport Category */}
          <fieldset className="space-y-2.5" disabled={isSubmitting}>
            <legend className="text-sm font-semibold text-slate-900 dark:text-white">
              Transport category
            </legend>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              {GROUP_RIDE_TRANSPORT_OPTIONS.map((option) => {
                const selected = transportCategory === option.id;
                return (
                  <button
                    key={option.id}
                    type="button"
                    onClick={() => setTransportCategory(option.id)}
                    aria-pressed={selected}
                    className={`min-h-[60px] p-3.5 rounded-2xl border text-left transition-all flex items-start gap-3 ${
                      selected
                        ? 'w3d-row-selected border-blue-600 bg-blue-50/90 dark:bg-blue-950/60 dark:border-blue-400 text-blue-950 dark:text-blue-50 shadow-sm'
                        : 'w3d-row-card border-slate-200/80 dark:border-slate-800 bg-white/80 dark:bg-slate-950/50 text-slate-800 dark:text-slate-200 hover:border-slate-300 dark:hover:border-slate-700'
                    }`}
                    data-testid={`transport-option-${option.id}`}
                  >
                    <div
                      className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${
                        selected
                          ? 'bg-blue-600 text-white'
                          : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
                      }`}
                    >
                      <GroupRideTransportIcon category={option.id} className="w-5 h-5" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-semibold leading-snug">{option.label}</p>
                      <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400 leading-snug mt-0.5">
                        {option.description}
                      </p>
                    </div>
                  </button>
                );
              })}
            </div>
            {errors.transportCategory && (
              <p role="alert" className="w3d-danger-text text-xs text-rose-600 dark:text-rose-400">
                {errors.transportCategory}
              </p>
            )}
          </fieldset>

          {/* Optional Destination & Description */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <label
                htmlFor="group-ride-destination"
                className="block text-sm font-semibold text-slate-900 dark:text-white"
              >
                Destination <span className="w3d-muted font-normal text-xs text-slate-500">(optional)</span>
              </label>
              <input
                id="group-ride-destination"
                type="text"
                value={destination}
                maxLength={120}
                disabled={isSubmitting}
                placeholder="e.g. Half Moon Bay Overlook"
                onChange={(e) => {
                  setDestination(e.target.value);
                  if (errors.destination) setErrors((prev) => ({ ...prev, destination: undefined }));
                }}
                className="w3d-input w-full min-h-[44px] px-3.5 py-2.5 rounded-2xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-sm text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-60"
                data-testid="create-ride-destination-input"
              />
              {errors.destination && (
                <p role="alert" className="w3d-danger-text text-xs text-rose-600 dark:text-rose-400">
                  {errors.destination}
                </p>
              )}
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="group-ride-description"
                className="block text-sm font-semibold text-slate-900 dark:text-white"
              >
                Notes <span className="w3d-muted font-normal text-xs text-slate-500">(optional)</span>
              </label>
              <input
                id="group-ride-description"
                type="text"
                value={description}
                maxLength={280}
                disabled={isSubmitting}
                placeholder="Meetup notes, pace, or fuel stops…"
                onChange={(e) => {
                  setDescription(e.target.value);
                  if (errors.description) setErrors((prev) => ({ ...prev, description: undefined }));
                }}
                className="w3d-input w-full min-h-[44px] px-3.5 py-2.5 rounded-2xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-sm text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-60"
                data-testid="create-ride-description-input"
              />
              {errors.description && (
                <p role="alert" className="w3d-danger-text text-xs text-rose-600 dark:text-rose-400">
                  {errors.description}
                </p>
              )}
            </div>
          </div>

          {/* Joining Methods & Security Setup */}
          <div className="border-t border-slate-200/80 dark:border-slate-800 pt-5 space-y-4">
            <div>
              <h2 className="text-sm font-bold text-slate-900 dark:text-white">
                Joining &amp; Approval Controls
              </h2>
              <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                QR and credential requests always require your approval in the lobby before joining. Friend invites let friends accept directly.
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <label className="min-h-[48px] px-3.5 py-2.5 rounded-2xl border border-slate-200/90 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-950/50 flex items-center gap-2.5 cursor-pointer text-xs font-semibold text-slate-800 dark:text-slate-200">
                <input
                  type="checkbox"
                  checked={allowQrJoining}
                  disabled={isSubmitting}
                  onChange={(e) => setAllowQrJoining(e.target.checked)}
                  className="w-4 h-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                  data-testid="create-ride-allow-qr"
                />
                <QrCode className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
                <span>Allow QR Joining</span>
              </label>

              <label className="min-h-[48px] px-3.5 py-2.5 rounded-2xl border border-slate-200/90 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-950/50 flex items-center gap-2.5 cursor-pointer text-xs font-semibold text-slate-800 dark:text-slate-200">
                <input
                  type="checkbox"
                  checked={allowCredentialJoining}
                  disabled={isSubmitting}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setAllowCredentialJoining(checked);
                    if (!checked) {
                      setErrors((prev) => ({
                        ...prev,
                        groupPassword: undefined,
                        confirmGroupPassword: undefined,
                      }));
                    }
                  }}
                  className="w-4 h-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                  data-testid="create-ride-allow-credentials"
                />
                <KeyRound className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                <span>Group Credentials</span>
              </label>

              <label className="min-h-[48px] px-3.5 py-2.5 rounded-2xl border border-slate-200/90 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-950/50 flex items-center gap-2.5 cursor-pointer text-xs font-semibold text-slate-800 dark:text-slate-200">
                <input
                  type="checkbox"
                  checked={allowFriendInvitations}
                  disabled={isSubmitting}
                  onChange={(e) => setAllowFriendInvitations(e.target.checked)}
                  className="w-4 h-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                  data-testid="create-ride-allow-friends"
                />
                <UsersRound className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
                <span>Friend Invites</span>
              </label>
            </div>

            {allowCredentialJoining && (
              <div className="space-y-4 pt-1">
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <label
                      htmlFor="create-ride-group-username"
                      className="block text-sm font-semibold text-slate-900 dark:text-white"
                    >
                      Group Username <span className="text-rose-600 dark:text-rose-400">*</span>
                    </label>
                    {usernameStatus === 'checking' && (
                      <span className="text-xs text-slate-500 inline-flex items-center gap-1">
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        Checking…
                      </span>
                    )}
                    {usernameStatus === 'available' && (
                      <span className="text-xs font-medium text-emerald-700 dark:text-emerald-400 inline-flex items-center gap-1">
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        Available
                      </span>
                    )}
                    {usernameStatus === 'taken' && (
                      <span className="text-xs font-medium text-rose-600 dark:text-rose-400 inline-flex items-center gap-1">
                        <XCircle className="w-3.5 h-3.5" />
                        In use by active ride
                      </span>
                    )}
                  </div>
                  <div className="relative">
                    <AtSign className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      id="create-ride-group-username"
                      type="text"
                      value={groupUsername}
                      maxLength={33}
                      disabled={isSubmitting}
                      placeholder="sunday_coastal_loop"
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      onChange={(e) => {
                        setGroupUsername(e.target.value);
                        if (errors.groupUsername) {
                          setErrors((prev) => ({ ...prev, groupUsername: undefined }));
                        }
                      }}
                      className="w3d-input w-full min-h-[44px] pl-9 pr-3.5 py-2.5 rounded-2xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-sm text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono"
                      data-testid="create-ride-group-username-input"
                    />
                  </div>
                  <p className="w3d-muted text-[11px] text-slate-500 dark:text-slate-400">
                    3–32 lowercase letters, numbers, or underscores. Automatically released when the ride ends.
                  </p>
                  {errors.groupUsername && (
                    <p
                      role="alert"
                      className="w3d-danger-text text-xs font-medium text-rose-600 dark:text-rose-400"
                      data-testid="create-ride-group-username-error"
                    >
                      {errors.groupUsername}
                    </p>
                  )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1.5">
                    <label
                      htmlFor="create-ride-group-password"
                      className="block text-sm font-semibold text-slate-900 dark:text-white"
                    >
                      Group Password <span className="text-rose-600 dark:text-rose-400">*</span>
                    </label>
                    <div className="relative">
                      <input
                        id="create-ride-group-password"
                        type={showPassword ? 'text' : 'password'}
                        value={groupPassword}
                        maxLength={128}
                        disabled={isSubmitting}
                        placeholder="At least 6 characters"
                        onChange={(e) => {
                          setGroupPassword(e.target.value);
                          if (errors.groupPassword) {
                            setErrors((prev) => ({ ...prev, groupPassword: undefined }));
                          }
                        }}
                        className="w3d-input w-full min-h-[44px] pl-3.5 pr-11 py-2.5 rounded-2xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-sm text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500"
                        data-testid="create-ride-group-password-input"
                      />
                      <button
                        type="button"
                        onClick={() => setShowPassword((prev) => !prev)}
                        aria-label={showPassword ? 'Hide Group Password' : 'Show Group Password'}
                        className="absolute right-0.5 top-1/2 -translate-y-1/2 w-10 h-10 flex items-center justify-center text-slate-500 hover:text-slate-700 dark:text-slate-400"
                      >
                        {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                      </button>
                    </div>
                    {errors.groupPassword && (
                      <p
                        role="alert"
                        className="w3d-danger-text text-xs font-medium text-rose-600 dark:text-rose-400"
                        data-testid="create-ride-group-password-error"
                      >
                        {errors.groupPassword}
                      </p>
                    )}
                  </div>

                  <div className="space-y-1.5">
                    <label
                      htmlFor="create-ride-confirm-password"
                      className="block text-sm font-semibold text-slate-900 dark:text-white"
                    >
                      Confirm Password <span className="text-rose-600 dark:text-rose-400">*</span>
                    </label>
                    <input
                      id="create-ride-confirm-password"
                      type={showPassword ? 'text' : 'password'}
                      value={confirmGroupPassword}
                      maxLength={128}
                      disabled={isSubmitting}
                      placeholder="Re-enter Group Password"
                      onChange={(e) => {
                        setConfirmGroupPassword(e.target.value);
                        if (errors.confirmGroupPassword) {
                          setErrors((prev) => ({
                            ...prev,
                            confirmGroupPassword: undefined,
                          }));
                        }
                      }}
                      className="w3d-input w-full min-h-[44px] px-3.5 py-2.5 rounded-2xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-sm text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500"
                      data-testid="create-ride-confirm-password-input"
                    />
                    {errors.confirmGroupPassword && (
                      <p
                        role="alert"
                        className="w3d-danger-text text-xs font-medium text-rose-600 dark:text-rose-400"
                        data-testid="create-ride-confirm-password-error"
                      >
                        {errors.confirmGroupPassword}
                      </p>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Enforced Policy & Leader Summary */}
          <div className="w3d-surface-secondary rounded-2xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/90 dark:bg-slate-950/60 p-4 space-y-2.5 text-xs sm:text-sm">
            <div className="flex items-center justify-between gap-2">
              <span className="w3d-muted flex items-center gap-2 text-slate-600 dark:text-slate-400">
                <UsersRound className="w-4 h-4 shrink-0" />
                <span>Maximum participants</span>
              </span>
              <span className="font-semibold font-mono tabular-nums text-slate-900 dark:text-white">
                {GROUP_RIDE_MAX_PARTICIPANTS} (including leader)
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="w3d-muted flex items-center gap-2 text-slate-600 dark:text-slate-400">
                <Lock className="w-4 h-4 shrink-0" />
                <span>Joining policy</span>
              </span>
              <span className="font-semibold text-slate-900 dark:text-white">
                Restricted (Leader-approved)
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="w3d-muted flex items-center gap-2 text-slate-600 dark:text-slate-400">
                <ShieldCheck className="w-4 h-4 shrink-0" />
                <span>Ride leader</span>
              </span>
              <span className="font-semibold text-slate-900 dark:text-white truncate max-w-[200px]">
                {leaderIdentity.displayName} (Automatic)
              </span>
            </div>
          </div>

          {effectiveError && (
            <div
              role="alert"
              className="w3d-status-danger rounded-2xl border border-rose-300/80 dark:border-rose-800/70 bg-rose-50/90 dark:bg-rose-950/60 p-3.5 flex items-start gap-3 text-xs sm:text-sm text-rose-950 dark:text-rose-100"
              data-testid="create-ride-submit-error"
            >
              <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
              <span>{effectiveError}</span>
            </div>
          )}

          {/* Clear Create / Cancel actions */}
          <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2.5 pt-2">
            <button
              type="button"
              onClick={onCancel}
              disabled={isSubmitting}
              className="w3d-btn-secondary min-h-[44px] px-5 py-2.5 rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-sm font-semibold text-slate-800 dark:text-slate-100 transition-colors whitespace-nowrap disabled:opacity-60"
              data-testid="create-ride-cancel-btn"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              className="w3d-btn-primary min-h-[44px] px-5 py-2.5 rounded-2xl bg-blue-600 hover:bg-blue-700 active:scale-[0.98] text-white text-sm font-semibold shadow-sm transition-all whitespace-nowrap inline-flex items-center justify-center gap-2 disabled:opacity-60"
              data-testid="create-ride-submit-btn"
            >
              {isSubmitting && <Loader2 className="w-4 h-4 animate-spin shrink-0" />}
              <span>{isSubmitting ? 'Creating Ride…' : 'Create Group Ride'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
