import React, { useEffect, useState } from 'react';
import { KeyRound, Mail, ShieldCheck } from 'lucide-react';
import {
  createOtpResendDeadline,
  getOtpResendRemainingSeconds,
} from '../../services/auth/authService';
import type { AuthState } from '../../services/auth/authState';
import { ChaTrackHorizontalLogo } from '../../components/ChaTrackBrand';

interface ProfileAuthCardProps {
  state: AuthState;
  isBusy: boolean;
  onSendOtp: (email: string) => Promise<boolean>;
  onVerifyOtp: (email: string, token: string) => Promise<boolean>;
  onClearError?: () => void;
}

export const ProfileAuthCard: React.FC<ProfileAuthCardProps> = ({
  state,
  isBusy,
  onSendOtp,
  onVerifyOtp,
  onClearError,
}) => {
  const [email, setEmail] = useState('');
  const [token, setToken] = useState('');
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [resentNotice, setResentNotice] = useState(false);
  const [resendDeadlineMs, setResendDeadlineMs] = useState<number | null>(null);
  const [remainingSeconds, setRemainingSeconds] = useState(0);

  useEffect(() => {
    if (resendDeadlineMs === null) {
      setRemainingSeconds(0);
      return;
    }

    const syncRemaining = () => {
      const next = getOtpResendRemainingSeconds(resendDeadlineMs);
      setRemainingSeconds(next);
      if (next <= 0) {
        setResendDeadlineMs(null);
      }
    };

    syncRemaining();
    const timer = window.setInterval(syncRemaining, 250);
    return () => {
      window.clearInterval(timer);
    };
  }, [resendDeadlineMs]);

  const handleSendCode = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isBusy) return;
    setResentNotice(false);
    const trimmedEmail = email.trim();
    if (await onSendOtp(trimmedEmail)) {
      setSentTo(trimmedEmail);
      setToken('');
      setResendDeadlineMs(createOtpResendDeadline());
    }
  };

  const handleResendCode = async () => {
    if (!sentTo || isBusy || remainingSeconds > 0) return;
    setResentNotice(false);
    const succeeded = await onSendOtp(sentTo);
    setResendDeadlineMs(createOtpResendDeadline());
    if (succeeded) {
      setToken('');
      setResentNotice(true);
    }
  };

  const handleVerify = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isBusy) return;
    setResentNotice(false);
    await onVerifyOtp(sentTo ?? email, token);
  };

  return (
    <section className="w3d-card rounded-3xl bg-white/75 dark:bg-slate-950/70 backdrop-blur-2xl border border-white/70 dark:border-white/10 shadow-lg p-3.5 sm:p-4 space-y-3" data-testid="profile-auth-card">
      <div className="flex justify-center sm:justify-start pb-1">
        <ChaTrackHorizontalLogo className="h-[78px] w-[188px] sm:h-[84px] sm:w-[202px] rounded-2xl" />
      </div>
      <div className="flex items-start gap-3">
        <span className="w3d-icon-badge w-9 h-9 rounded-xl bg-blue-50/80 dark:bg-blue-950/60 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0">
          <ShieldCheck className="w-5 h-5" />
        </span>
        <div>
          <h2 className="text-sm font-semibold text-slate-900 dark:text-white">Sign in or create an account</h2>
          <p className="w3d-muted mt-1 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
            Use your email to receive a 6-digit verification code. No password is required.
          </p>
        </div>
      </div>

      {state.error && (
        <div role="alert" className="w3d-status-danger p-3 rounded-xl bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-800 text-xs text-rose-900 dark:text-rose-100">
          {state.error}
        </div>
      )}

      {resentNotice && !state.error && (
        <div role="status" className="w3d-status-success p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/60 border border-emerald-200 dark:border-emerald-800 text-xs text-emerald-900 dark:text-emerald-100">
          A new 6-digit verification code has been sent to <span className="font-medium">{sentTo}</span>.
        </div>
      )}

      {!sentTo ? (
        <form onSubmit={(event) => void handleSendCode(event)} className="space-y-3">
          <label className="block">
            <span className="block mb-1.5 text-xs font-medium text-slate-700 dark:text-slate-300">Email address</span>
            <span className="relative block">
              <Mail className="w3d-inset-muted absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400 z-10 pointer-events-none" />
              <input
                type="email"
                autoComplete="email"
                required
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                disabled={isBusy}
                placeholder="you@example.com"
                className="w3d-input w-full min-h-[42px] pl-9 pr-3 rounded-2xl bg-white/70 dark:bg-slate-900/70 backdrop-blur-xl border border-white/70 dark:border-white/10 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500/40"
              />
            </span>
          </label>
          <button type="submit" disabled={isBusy} className="w3d-btn-primary min-h-[42px] w-full px-4 rounded-2xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-sm font-semibold transition-colors">
            {isBusy ? 'Sending code…' : 'Send verification code'}
          </button>
          <p className="w3d-muted text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
            We will send a 6-digit code to sign in or create your account. Your account is not active until the code is verified.
          </p>
        </form>
      ) : (
        <form onSubmit={(event) => void handleVerify(event)} className="space-y-3">
          <p className="w3d-muted text-xs text-slate-600 dark:text-slate-400">
            Enter the 6-digit code sent to <span className="font-medium text-slate-800 dark:text-slate-200">{sentTo}</span>.
          </p>
          <label className="block">
            <span className="block mb-1.5 text-xs font-medium text-slate-700 dark:text-slate-300">6-digit verification code</span>
            <span className="relative block">
              <KeyRound className="w3d-inset-muted absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400 z-10 pointer-events-none" />
              <input
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                pattern="[0-9]{6}"
                maxLength={6}
                required
                value={token}
                onChange={(event) => setToken(event.target.value.replace(/\D/g, '').slice(0, 6))}
                disabled={isBusy}
                placeholder="000000"
                className="w3d-input w-full min-h-[42px] pl-9 pr-3 rounded-2xl bg-white/70 dark:bg-slate-900/70 backdrop-blur-xl border border-white/70 dark:border-white/10 text-sm tracking-[0.25em] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500/40"
              />
            </span>
          </label>
          <button type="submit" disabled={isBusy || token.length !== 6} className="w3d-btn-primary min-h-[42px] w-full px-4 rounded-2xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-sm font-semibold transition-colors">
            {isBusy ? 'Verifying…' : 'Verify email and continue'}
          </button>
          <div className="flex flex-col sm:flex-row items-center justify-between gap-2 pt-1">
            <button
              type="button"
              disabled={isBusy || remainingSeconds > 0}
              onClick={() => void handleResendCode()}
              className="w3d-accent-link w3d-btn-ghost min-h-[36px] text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline disabled:opacity-50 disabled:no-underline"
            >
              {remainingSeconds > 0 ? `Resend code (${remainingSeconds}s)` : 'Resend code'}
            </button>
            <button
              type="button"
              disabled={isBusy}
              onClick={() => {
                setSentTo(null);
                setToken('');
                setResentNotice(false);
                setResendDeadlineMs(null);
                onClearError?.();
              }}
              className="w3d-btn-ghost w3d-muted min-h-[36px] text-xs font-medium text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white disabled:opacity-50"
            >
              Use a different email
            </button>
          </div>
        </form>
      )}
    </section>
  );
};
