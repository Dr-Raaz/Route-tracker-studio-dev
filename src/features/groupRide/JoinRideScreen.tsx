import React from 'react';
import {
  ArrowLeft,
  Clock,
  Lock,
  UserCheck,
  UsersRound,
} from 'lucide-react';
import type { AuthState } from '../../services/auth/authState';
import { useAndroidBackHandler } from '../../utils/androidBackNavigation';

interface JoinRideScreenProps {
  auth: AuthState;
  onBack: () => void;
  onOpenProfile?: () => void;
}

export const JoinRideScreen: React.FC<JoinRideScreenProps> = ({
  auth,
  onBack,
  onOpenProfile,
}) => {
  useAndroidBackHandler(() => {
    onBack();
    return true;
  }, true, 15);

  const isSignedOut =
    auth.phase === 'signed-out' || auth.phase === 'profile-setup';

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
              Controlled joining options are being updated for ChaTrack Group Ride.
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
                  Sign in and complete your ChaTrack profile on My Profile to create rides and connect with friends.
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

        {/* Honest Joining Transition Notice */}
        <section
          aria-labelledby="join-ride-status-heading"
          className="w3d-card rounded-3xl border border-white/80 dark:border-white/10 bg-white/85 dark:bg-slate-900/85 backdrop-blur-xl shadow-[0_10px_30px_rgba(15,23,42,0.06)] p-5 sm:p-6 space-y-4"
          data-testid="join-ride-preparing-notice"
        >
          <div className="flex items-start gap-3.5">
            <div className="w3d-surface-secondary w-11 h-11 rounded-2xl bg-blue-50 dark:bg-blue-950/60 border border-blue-200/70 dark:border-blue-800/50 text-blue-600 dark:text-blue-300 flex items-center justify-center shrink-0">
              <Clock className="w-5 h-5" />
            </div>
            <div className="space-y-1 min-w-0">
              <h2
                id="join-ride-status-heading"
                className="text-base sm:text-lg font-bold text-slate-900 dark:text-white"
              >
                New group joining methods are coming next
              </h2>
              <p className="w3d-muted text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
                Invitation links, codes, and QR invitations have been removed. Group Ride joining will soon support adding riders directly through your ChaTrack Friends list or verifying with a ride&apos;s Group Username and Password.
              </p>
            </div>
          </div>

          <div className="w3d-surface-secondary rounded-2xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/90 dark:bg-slate-950/60 p-4 space-y-2.5 text-xs sm:text-sm text-slate-700 dark:text-slate-300">
            <div className="flex items-start gap-2.5">
              <UsersRound className="w-4 h-4 mt-0.5 shrink-0 text-blue-600 dark:text-blue-400" />
              <p>
                <span className="font-semibold text-slate-900 dark:text-white">Adding Friends:</span>{' '}
                Leaders will be able to invite accepted ChaTrack friends directly into a ride lobby.
              </p>
            </div>
            <div className="flex items-start gap-2.5">
              <Lock className="w-4 h-4 mt-0.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
              <p>
                <span className="font-semibold text-slate-900 dark:text-white">Group Username &amp; Password:</span>{' '}
                Riders will be able to join private convoys using leader-configured group credentials protected by rate limiting.
              </p>
            </div>
          </div>

          <div className="pt-1 flex justify-end">
            <button
              type="button"
              onClick={onBack}
              className="w3d-btn-secondary min-h-[44px] px-5 py-2.5 rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-sm font-semibold text-slate-900 dark:text-white transition-colors whitespace-nowrap"
              data-testid="join-ride-return-dashboard-btn"
            >
              Back to Group Ride
            </button>
          </div>
        </section>
      </div>
    </div>
  );
};
