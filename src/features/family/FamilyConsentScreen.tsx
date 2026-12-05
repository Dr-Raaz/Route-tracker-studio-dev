import React, { useState } from 'react';
import { ArrowLeft, Check, Info, Loader2, ShieldAlert, X } from 'lucide-react';
import {
  FAMILY_CONSENT_DISCLOSURES,
  FAMILY_CONSENT_NON_CLAIM,
  FAMILY_CONSENT_VERSION,
} from '../../services/family/familyLogic';
import type { FamilyInvitation } from '../../services/family/familyService';
import type { FamilyFeedback } from '../../hooks/useFamily';

export interface FamilyConsentScreenProps {
  invitation: FamilyInvitation;
  busyActionKey?: string | null;
  feedback?: FamilyFeedback;
  onAccept: (invitationId: string, consentAccepted: boolean) => Promise<boolean> | void;
  onDecline: (invitationId: string) => Promise<boolean> | void;
  onBack: () => void;
}

export const FamilyConsentScreen: React.FC<FamilyConsentScreenProps> = ({
  invitation,
  busyActionKey = null,
  feedback = null,
  onAccept,
  onDecline,
  onBack,
}) => {
  const [consentChecked, setConsentChecked] = useState(false);

  const inviterName = invitation.inviterDisplayName || `@${invitation.inviterUsername}`;
  const isAccepting = busyActionKey === `accept:${invitation.invitationId}`;
  const isDeclining = busyActionKey === `decline:${invitation.invitationId}`;
  const isBusy = isAccepting || isDeclining;

  return (
    <div
      className="w3d-screen h-full w-full overflow-y-auto bg-slate-50 dark:bg-slate-950"
      data-testid="family-consent-screen"
    >
      <div className="max-w-3xl mx-auto px-3 sm:px-6 pt-[10mm] pb-[calc(66px+36px+env(safe-area-inset-bottom,0px))] md:py-7 space-y-4">
        <div>
          <button
            type="button"
            onClick={onBack}
            className="w3d-btn-ghost mb-2 min-h-[36px] px-1 text-sm font-medium text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 flex items-center gap-2 transition-colors"
            data-testid="family-consent-back-btn"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Back to For Kids</span>
          </button>
          <h1 className="text-xl sm:text-3xl font-bold tracking-tight text-slate-900 dark:text-white">
            Review Family Consent
          </h1>
          <p className="w3d-canvas-muted mt-0.5 text-xs sm:text-sm text-slate-600 dark:text-slate-400">
            Required disclosure before joining{' '}
            <span className="font-semibold">{invitation.groupName}</span>
          </p>
        </div>

        <section className="w3d-card rounded-3xl bg-white/80 dark:bg-slate-950/75 backdrop-blur-2xl border border-white/70 dark:border-white/10 shadow-lg p-4 space-y-3">
          <div className="flex items-start gap-3">
            <span className="w3d-icon-badge w-9 h-9 rounded-2xl bg-blue-50 dark:bg-blue-950/60 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0">
              <Info className="w-4 h-4" />
            </span>
            <div className="min-w-0 flex-1 space-y-1">
              <p className="text-sm font-semibold text-slate-900 dark:text-white">
                Invitation from {inviterName} (@{invitation.inviterUsername})
              </p>
              <p className="w3d-muted text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                Group: <span className="font-semibold">{invitation.groupName}</span> · Policy
                version <span className="font-mono text-[11px]">{FAMILY_CONSENT_VERSION}</span>
              </p>
            </div>
          </div>

          <div
            role="note"
            className="w3d-status-warning p-3 rounded-2xl bg-amber-50/85 dark:bg-amber-950/45 border border-amber-200/80 dark:border-amber-800/60 text-xs text-amber-950 dark:text-amber-100 flex items-start gap-2.5"
            data-testid="family-consent-non-claim"
          >
            <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
            <span>{FAMILY_CONSENT_NON_CLAIM}</span>
          </div>
        </section>

        <section
          aria-label="Family location sharing disclosures"
          className="w3d-card rounded-3xl bg-white/80 dark:bg-slate-950/75 backdrop-blur-2xl border border-white/70 dark:border-white/10 shadow-lg p-4 space-y-3"
        >
          <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
            What joining means
          </h2>
          <ol className="space-y-2.5" data-testid="family-consent-disclosures">
            {FAMILY_CONSENT_DISCLOSURES.map((item, index) => (
              <li
                key={item.id}
                className="w3d-surface-secondary p-3 rounded-2xl bg-slate-50/90 dark:bg-slate-900/70 border border-slate-200/70 dark:border-slate-800/80 space-y-1"
              >
                <p className="text-xs font-semibold text-slate-900 dark:text-white">
                  {index + 1}. {item.title}
                </p>
                <p className="w3d-muted text-xs leading-relaxed text-slate-600 dark:text-slate-300">
                  {item.body}
                </p>
              </li>
            ))}
          </ol>
        </section>

        {feedback?.tone === 'error' && (
          <div
            role="alert"
            className="w3d-status-danger px-3.5 py-2.5 rounded-2xl bg-rose-50/85 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-800 text-xs text-rose-900 dark:text-rose-100"
            data-testid="family-consent-error"
          >
            {feedback.message}
          </div>
        )}

        <section className="w3d-card rounded-3xl bg-white/80 dark:bg-slate-950/75 backdrop-blur-2xl border border-white/70 dark:border-white/10 shadow-lg p-4 space-y-4">
          <label className="flex items-start gap-3 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={consentChecked}
              onChange={(event) => setConsentChecked(event.target.checked)}
              disabled={isBusy}
              className="mt-0.5 h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
              data-testid="family-consent-checkbox"
            />
            <span className="text-xs leading-relaxed text-slate-700 dark:text-slate-200">
              I have read and understand these disclosures and agree to share my available live
              location one-way with {inviterName} inside{' '}
              <span className="font-semibold">{invitation.groupName}</span>.
            </span>
          </label>

          <div className="flex flex-col-reverse sm:flex-row sm:items-center sm:justify-end gap-2.5">
            <button
              type="button"
              disabled={isBusy}
              onClick={() => void onDecline(invitation.invitationId)}
              className="w3d-btn-secondary min-h-[44px] px-4 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 disabled:opacity-50 text-xs font-semibold text-slate-800 dark:text-slate-100 inline-flex items-center justify-center gap-1.5 transition-colors"
              data-testid="family-consent-decline-btn"
            >
              {isDeclining ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <X className="w-4 h-4" />
              )}
              <span>{isDeclining ? 'Declining…' : 'Decline'}</span>
            </button>

            <button
              type="button"
              disabled={!consentChecked || isBusy}
              onClick={() => void onAccept(invitation.invitationId, consentChecked)}
              className="w3d-btn-primary min-h-[44px] px-4 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed text-xs font-semibold text-white inline-flex items-center justify-center gap-1.5 transition-colors shadow-sm"
              data-testid="family-consent-accept-btn"
            >
              {isAccepting ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Check className="w-4 h-4" />
              )}
              <span>{isAccepting ? 'Joining…' : 'Accept & Join'}</span>
            </button>
          </div>
        </section>
      </div>
    </div>
  );
};
