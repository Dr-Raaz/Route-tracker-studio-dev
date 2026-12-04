import React, { useEffect, useRef, useState } from 'react';
import { CheckCircle2, UserRound } from 'lucide-react';
import type { UsernameAvailabilityResult } from '../../services/auth/authService';
import type { ProfileRow } from '../../services/supabase/database.types';
import { validateUsername } from '../../utils/username';
import { ChaTrackHorizontalLogo } from '../../components/ChaTrackBrand';

interface ProfileEditorProps {
  profile?: ProfileRow | null;
  email: string | null;
  isBusy: boolean;
  error: string | null;
  onCheckUsernameAvailability?: (username: string) => Promise<UsernameAvailabilityResult>;
  onSave: (values: { username: string; displayName: string }) => Promise<boolean>;
  onCancel?: () => void;
}

type AvailabilityState =
  | { status: 'idle'; normalized: string | null }
  | { status: 'checking'; normalized: string }
  | { status: 'available'; normalized: string }
  | { status: 'taken'; normalized: string }
  | { status: 'error'; normalized: string };

export const ProfileEditor: React.FC<ProfileEditorProps> = ({
  profile,
  email,
  isBusy,
  error,
  onCheckUsernameAvailability,
  onSave,
  onCancel,
}) => {
  const [username, setUsername] = useState(profile?.username ?? '');
  const [displayName, setDisplayName] = useState(profile?.display_name ?? '');
  const [validationError, setValidationError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [availability, setAvailability] = useState<AvailabilityState>({ status: 'idle', normalized: null });
  const checkRequestId = useRef(0);

  const usernameValidation = username ? validateUsername(username) : null;
  const normalizedCandidate = usernameValidation?.valid ? usernameValidation.normalized : null;
  const isCurrentUsername = Boolean(profile && normalizedCandidate === profile.username);

  useEffect(() => {
    if (!onCheckUsernameAvailability || !normalizedCandidate || isCurrentUsername) {
      checkRequestId.current++;
      setAvailability({ status: 'idle', normalized: normalizedCandidate });
      return;
    }

    const requestId = ++checkRequestId.current;
    setAvailability({ status: 'checking', normalized: normalizedCandidate });

    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const result = await onCheckUsernameAvailability(normalizedCandidate);
          if (requestId !== checkRequestId.current) return;
          setAvailability({
            status: result.available ? 'available' : 'taken',
            normalized: result.normalized,
          });
        } catch {
          if (requestId !== checkRequestId.current) return;
          setAvailability({ status: 'error', normalized: normalizedCandidate });
        }
      })();
    }, 350);

    return () => {
      window.clearTimeout(timer);
    };
  }, [isCurrentUsername, normalizedCandidate, onCheckUsernameAvailability]);

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isBusy || submitting) return;

    const validation = validateUsername(username);
    if (!validation.valid) {
      setValidationError(validation.error);
      return;
    }

    const trimmedDisplayName = displayName.replace(/^ +| +$/g, '');
    if (trimmedDisplayName.length > 60) {
      setValidationError('Display name must be 60 characters or fewer.');
      return;
    }

    setValidationError(null);
    setSubmitting(true);
    try {
      if (onCheckUsernameAvailability && !(profile && validation.normalized === profile.username)) {
        if (availability.status === 'taken' && availability.normalized === validation.normalized) {
          setValidationError('That username is already in use. Choose another one.');
          return;
        }
        if (availability.status !== 'available' || availability.normalized !== validation.normalized) {
          const requestId = ++checkRequestId.current;
          try {
            const result = await onCheckUsernameAvailability(validation.normalized);
            if (requestId === checkRequestId.current) {
              setAvailability({
                status: result.available ? 'available' : 'taken',
                normalized: result.normalized,
              });
            }
            if (!result.available) {
              setValidationError('That username is already in use. Choose another one.');
              return;
            }
          } catch {
            // If availability precheck fails transiently, fall through so saveOwnProfile enforces DB constraints and reports the real error.
          }
        }
      }

      await onSave({ username: validation.normalized, displayName: trimmedDisplayName });
    } finally {
      setSubmitting(false);
    }
  };

  const working = isBusy || submitting;
  const isTaken = Boolean(
    normalizedCandidate &&
    !isCurrentUsername &&
    availability.status === 'taken' &&
    availability.normalized === normalizedCandidate
  );

  return (
    <section className="w3d-card rounded-3xl bg-white/75 dark:bg-slate-950/70 backdrop-blur-2xl border border-white/70 dark:border-white/10 shadow-lg p-3.5 sm:p-4 space-y-3" data-testid="profile-editor">
      {!profile && (
        <div className="flex justify-center sm:justify-start pb-1">
          <ChaTrackHorizontalLogo className="h-[78px] w-[188px] sm:h-[84px] sm:w-[202px] rounded-2xl" />
        </div>
      )}
      <div className="flex items-start gap-3">
        <span className="w3d-icon-badge w-9 h-9 rounded-xl bg-blue-50/80 dark:bg-blue-950/60 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0">
          <UserRound className="w-5 h-5" />
        </span>
        <div>
          <h2 className="text-sm font-semibold text-slate-900 dark:text-white">{profile ? 'Edit your profile' : 'Choose your username'}</h2>
          <p className="w3d-muted mt-1 text-xs text-slate-500 dark:text-slate-400">Your email has been verified. Your username will be unique and shown to people you connect with.</p>
        </div>
      </div>

      {(error || validationError) && (
        <div role="alert" className="w3d-status-danger p-3 rounded-xl bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-800 text-xs text-rose-900 dark:text-rose-100">
          {validationError ?? error}
        </div>
      )}

      <form onSubmit={(event) => void handleSubmit(event)} className="space-y-3">
        <label className="block">
          <span className="block mb-1.5 text-xs font-medium text-slate-700 dark:text-slate-300">Username</span>
          <input
            type="text"
            autoComplete="username"
            minLength={3}
            maxLength={24}
            required
            value={username}
            onChange={(event) => { setUsername(event.target.value); setValidationError(null); }}
            disabled={working}
            placeholder="trail_rider"
            aria-invalid={Boolean((usernameValidation && !usernameValidation.valid) || isTaken)}
            className="w3d-input w-full min-h-[42px] px-3 rounded-2xl bg-white/70 dark:bg-slate-900/70 backdrop-blur-xl border border-white/70 dark:border-white/10 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500/40"
          />
          <span className="w3d-muted mt-1 block text-[11px] text-slate-500 dark:text-slate-400">3–24 ASCII letters, numbers, or underscores. Stored in lowercase.</span>
          {usernameValidation?.valid && username !== usernameValidation.normalized && (
            <span className="w3d-accent-text mt-1 block text-[11px] text-blue-700 dark:text-blue-300">Your username will be saved as <strong>{usernameValidation.normalized}</strong>.</span>
          )}
          {normalizedCandidate && !isCurrentUsername && availability.normalized === normalizedCandidate && availability.status === 'checking' && (
            <span className="w3d-muted mt-1 block text-[11px] text-slate-500 dark:text-slate-400">Checking username availability…</span>
          )}
          {normalizedCandidate && !isCurrentUsername && availability.normalized === normalizedCandidate && availability.status === 'available' && (
            <span className="w3d-success-text mt-1 block text-[11px] text-emerald-700 dark:text-emerald-400">@{normalizedCandidate} is available.</span>
          )}
          {isTaken && (
            <span className="w3d-danger-text mt-1 block text-[11px] text-rose-700 dark:text-rose-400">@{normalizedCandidate} is already in use. Choose another one.</span>
          )}
          {normalizedCandidate && !isCurrentUsername && availability.normalized === normalizedCandidate && availability.status === 'error' && (
            <span className="w3d-warning-text mt-1 block text-[11px] text-amber-700 dark:text-amber-400">Could not verify availability right now. Saving will still check uniqueness.</span>
          )}
        </label>

        <label className="block">
          <span className="block mb-1.5 text-xs font-medium text-slate-700 dark:text-slate-300">Display name <span className="w3d-muted font-normal text-slate-400">(optional)</span></span>
          <input
            type="text"
            autoComplete="name"
            maxLength={60}
            value={displayName}
            onChange={(event) => { setDisplayName(event.target.value); setValidationError(null); }}
            disabled={working}
            placeholder="How friends will see you"
            className="w3d-input w-full min-h-[42px] px-3 rounded-2xl bg-white/70 dark:bg-slate-900/70 backdrop-blur-xl border border-white/70 dark:border-white/10 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500/40"
          />
        </label>

        {email && (
          <div className="py-2 border-t border-slate-100 dark:border-slate-800">
            <p className="w3d-muted text-[11px] font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400">Verified email</p>
            <p className="mt-1 text-sm text-slate-700 dark:text-slate-200">{email}</p>
          </div>
        )}

        <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2 pt-1">
          {onCancel && (
            <button type="button" disabled={working} onClick={onCancel} className="w3d-btn-secondary min-h-[42px] px-4 rounded-2xl bg-white/60 dark:bg-slate-800/70 border border-white/60 dark:border-white/10 hover:bg-slate-200 dark:hover:bg-slate-700 disabled:opacity-50 text-slate-800 dark:text-slate-100 text-xs font-medium transition-colors">Cancel</button>
          )}
          <button type="submit" disabled={working || isTaken} className="w3d-btn-primary min-h-[42px] px-5 rounded-2xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-xs font-semibold flex items-center justify-center gap-2 transition-colors">
            <CheckCircle2 className="w-4 h-4" />
            {working ? 'Saving profile…' : profile ? 'Save Profile' : 'Create Profile'}
          </button>
        </div>
      </form>
    </section>
  );
};
