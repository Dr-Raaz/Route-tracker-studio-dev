import React, { useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  Loader2,
  Lock,
  ShieldCheck,
  UserCheck,
  UsersRound,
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
  resolveCurrentRiderIdentity,
  validateCreateRideInput,
  type CreateRideValidationErrors,
} from './groupRideLogic';
import { GroupRideTransportIcon } from './GroupRideTransportIcon';

interface CreateRideScreenProps {
  auth: AuthState;
  isSubmitting?: boolean;
  serverError?: string | null;
  onCancel: () => void;
  onCreateRide: (input: CreateGroupRideInput) => Promise<void> | void;
  onOpenProfile?: () => void;
}

export const CreateRideScreen: React.FC<CreateRideScreenProps> = ({
  auth,
  isSubmitting = false,
  serverError = null,
  onCancel,
  onCreateRide,
  onOpenProfile,
}) => {
  const [name, setName] = useState('');
  const [destination, setDestination] = useState('');
  const [description, setDescription] = useState('');
  const [transportCategory, setTransportCategory] =
    useState<GroupRideTransportCategory>('motorcycle');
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
    };
    const result = validateCreateRideInput(input);
    if (!result.valid) {
      setErrors(result.errors);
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
              Configure your ride details and transport mode. You become the ride leader automatically.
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
                  Sign in and complete your ChaTrack profile on My Profile to create a Group Ride and issue invitations.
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

          {/* Optional Destination */}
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

          {/* Optional Description */}
          <div className="space-y-1.5">
            <label
              htmlFor="group-ride-description"
              className="block text-sm font-semibold text-slate-900 dark:text-white"
            >
              Description <span className="w3d-muted font-normal text-xs text-slate-500">(optional)</span>
            </label>
            <textarea
              id="group-ride-description"
              rows={3}
              value={description}
              maxLength={280}
              disabled={isSubmitting}
              placeholder="Meetup notes, pace expectations, or planned fuel stops…"
              onChange={(e) => {
                setDescription(e.target.value);
                if (errors.description) setErrors((prev) => ({ ...prev, description: undefined }));
              }}
              className="w3d-input w-full px-3.5 py-2.5 rounded-2xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-sm text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500 resize-y disabled:opacity-60"
              data-testid="create-ride-description-input"
            />
            {errors.description && (
              <p role="alert" className="w3d-danger-text text-xs text-rose-600 dark:text-rose-400">
                {errors.description}
              </p>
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
                Invitation-only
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
