import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Camera,
  KeyRound,
  Link2,
  Loader2,
  Lock,
  QrCode,
  ShieldAlert,
  UserCheck,
} from 'lucide-react';
import type { AuthState } from '../../services/auth/authState';
import { useAndroidBackHandler } from '../../utils/androidBackNavigation';
import {
  parseIncomingGroupRideInviteUrl,
  validateJoinRideInvitation,
  type JoinInvitationOutcome,
} from './groupRideLogic';

interface JoinRideScreenProps {
  auth: AuthState;
  initialInviteValue?: string | null;
  isSubmitting?: boolean;
  serverError?: string | null;
  onBack: () => void;
  onRedeemInvitation: (tokenOrCode: string) => Promise<void> | void;
  onOpenProfile?: () => void;
}

interface BarcodeDetectorLike {
  detect: (source: CanvasImageSource) => Promise<Array<{ rawValue?: string }>>;
}

type BarcodeDetectorCtor = new (options?: { formats?: string[] }) => BarcodeDetectorLike;

function getBarcodeDetectorCtor(): BarcodeDetectorCtor | null {
  if (typeof window === 'undefined') return null;
  const candidate = (window as unknown as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector;
  return typeof candidate === 'function' ? candidate : null;
}

export const JoinRideScreen: React.FC<JoinRideScreenProps> = ({
  auth,
  initialInviteValue = null,
  isSubmitting = false,
  serverError = null,
  onBack,
  onRedeemInvitation,
  onOpenProfile,
}) => {
  const [mode, setMode] = useState<'code' | 'link'>(() =>
    initialInviteValue && /^(https?|com\.wayline\.gps):\/\//i.test(initialInviteValue)
      ? 'link'
      : 'code'
  );
  const [rawValue, setRawValue] = useState(initialInviteValue ?? '');
  const [outcome, setOutcome] = useState<JoinInvitationOutcome | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [qrPanelOpen, setQrPanelOpen] = useState(false);
  const [cameraActive, setCameraActive] = useState(false);
  const [qrFeedback, setQrFeedback] = useState<string | null>(null);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const scanTimerRef = useRef<number | null>(null);

  const stopCameraScan = () => {
    if (scanTimerRef.current !== null && typeof window !== 'undefined') {
      window.clearInterval(scanTimerRef.current);
      scanTimerRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
    setCameraActive(false);
  };

  useEffect(() => {
    return () => {
      stopCameraScan();
    };
  }, []);

  useEffect(() => {
    if (!initialInviteValue) return;
    setRawValue(initialInviteValue);
    setMode(
      /^(https?|com\.wayline\.gps):\/\//i.test(initialInviteValue) ||
        initialInviteValue.startsWith('gri_')
        ? 'link'
        : 'code'
    );
    setOutcome(null);
    setSubmitError(null);
  }, [initialInviteValue]);

  useAndroidBackHandler(() => {
    if (qrPanelOpen) {
      stopCameraScan();
      setQrPanelOpen(false);
      return true;
    }
    onBack();
    return true;
  }, true, 15);

  const isSignedOut =
    auth.phase === 'signed-out' || auth.phase === 'profile-setup';

  const linkPlaceholder =
    typeof window !== 'undefined' && window.location?.origin
      ? `${window.location.origin}/?grInvite=gri_...`
      : 'com.wayline.gps://group-ride/join?grInvite=gri_...';

  const redeemExtractedToken = async (tokenOrCode: string) => {
    setSubmitError(null);
    try {
      await onRedeemInvitation(tokenOrCode);
    } catch (err) {
      setSubmitError(
        err instanceof Error ? err.message : 'Could not verify that Group Ride invitation.'
      );
    }
  };

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSubmitError(null);
    const result = validateJoinRideInvitation({
      mode,
      rawValue,
      authPhase: auth.phase,
    });
    setOutcome(result);
    if (result.status !== 'ready') return;
    await redeemExtractedToken(result.extractedToken);
  };

  const handleStartCameraScan = async () => {
    setQrFeedback(null);
    const Detector = getBarcodeDetectorCtor();
    if (
      !Detector ||
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices?.getUserMedia
    ) {
      setQrFeedback(
        'Live camera QR detection is not supported in this browser. Paste the invitation link or enter the code manually.'
      );
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment' },
      });
      streamRef.current = stream;
      setCameraActive(true);

      const detector = new Detector({ formats: ['qr_code'] });
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play();
      }

      scanTimerRef.current = window.setInterval(() => {
        const video = videoRef.current;
        if (!video || video.readyState < 2) return;
        void detector
          .detect(video)
          .then((codes) => {
            const raw = codes[0]?.rawValue?.trim();
            if (!raw) return;
            stopCameraScan();
            setQrPanelOpen(false);
            const parsedToken = parseIncomingGroupRideInviteUrl(raw);
            if (parsedToken) {
              setMode('link');
              setRawValue(raw);
              setOutcome({ status: 'ready', extractedToken: parsedToken });
              if (!isSignedOut) {
                void redeemExtractedToken(parsedToken);
              }
            } else {
              setMode('code');
              setRawValue(raw);
            }
          })
          .catch(() => {
            // Ignore transient frame decode errors while scanning.
          });
      }, 450);
    } catch {
      stopCameraScan();
      setQrFeedback(
        'Camera access was denied or unavailable. Paste the invitation link or enter the code manually.'
      );
    }
  };

  const effectiveServerError = submitError || serverError;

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
            onClick={() => {
              stopCameraScan();
              onBack();
            }}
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
              Invitation-only access. Enter a leader&apos;s invitation code, paste an invitation link, or scan a QR invite.
            </p>
          </div>
        </div>

        {/* Invitation-only Policy Notice */}
        <div
          className="w3d-surface-secondary rounded-2xl border border-slate-200/80 dark:border-slate-800 bg-white/75 dark:bg-slate-900/75 backdrop-blur-xl p-3.5 flex items-start gap-3 text-xs sm:text-sm text-slate-700 dark:text-slate-300"
          data-testid="join-ride-policy-notice"
        >
          <Lock className="w-4 h-4 mt-0.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
          <p className="w3d-muted">
            Group Rides do not permit open directory browsing or joining with a bare ride ID. Only active invitations issued by a ride leader are accepted.
          </p>
        </div>

        {/* Signed-out Permission Notice */}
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
                  Sign in and complete your ChaTrack username on My Profile so ride leaders can verify your invitation permission.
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

        {/* Invitation Form Card */}
        <section className="w3d-card rounded-3xl border border-white/80 dark:border-white/10 bg-white/85 dark:bg-slate-900/85 backdrop-blur-xl shadow-[0_10px_30px_rgba(15,23,42,0.06)] p-5 sm:p-6 space-y-5">
          {/* Interactive segmented mode tabs */}
          <div
            role="tablist"
            aria-label="Invitation input method"
            className="grid grid-cols-2 gap-1.5 p-1 rounded-2xl bg-slate-100 dark:bg-slate-950 border border-slate-200/80 dark:border-slate-800"
          >
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'code'}
              onClick={() => {
                setMode('code');
                setOutcome(null);
                setSubmitError(null);
              }}
              className={`min-h-[44px] px-3 py-2 rounded-xl text-xs sm:text-sm font-semibold transition-all flex items-center justify-center gap-2 whitespace-nowrap ${
                mode === 'code'
                  ? 'w3d-btn-primary bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-sm'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
              data-testid="join-mode-code-tab"
            >
              <KeyRound className="w-4 h-4 shrink-0" />
              <span>Invitation Code</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'link'}
              onClick={() => {
                setMode('link');
                setOutcome(null);
                setSubmitError(null);
              }}
              className={`min-h-[44px] px-3 py-2 rounded-xl text-xs sm:text-sm font-semibold transition-all flex items-center justify-center gap-2 whitespace-nowrap ${
                mode === 'link'
                  ? 'w3d-btn-primary bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-sm'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
              data-testid="join-mode-link-tab"
            >
              <Link2 className="w-4 h-4 shrink-0" />
              <span>Invitation Link</span>
            </button>
          </div>

          <form onSubmit={handleSubmit} noValidate className="space-y-4">
            <div className="space-y-1.5">
              <label
                htmlFor="join-ride-invitation-input"
                className="block text-sm font-semibold text-slate-900 dark:text-white"
              >
                {mode === 'code' ? 'Invitation code' : 'Invitation link'}
              </label>
              <input
                id="join-ride-invitation-input"
                type={mode === 'link' ? 'url' : 'text'}
                value={rawValue}
                disabled={isSubmitting}
                onChange={(e) => {
                  setRawValue(e.target.value);
                  if (outcome) setOutcome(null);
                  if (submitError) setSubmitError(null);
                }}
                placeholder={mode === 'code' ? 'e.g. GRP-84K2-91MZ-7X3Q' : linkPlaceholder}
                aria-invalid={
                  Boolean(
                    effectiveServerError ||
                      (outcome &&
                        (outcome.status === 'empty' ||
                          outcome.status === 'invalid-format' ||
                          outcome.status === 'access-denied'))
                  )
                }
                className="w3d-input w-full min-h-[44px] px-3.5 py-2.5 rounded-2xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-sm text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono disabled:opacity-60"
                data-testid="join-ride-input"
              />
              <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400">
                {mode === 'code'
                  ? 'Enter the signed alphanumeric code generated by the ride leader.'
                  : 'Paste a full ChaTrack invitation link containing its invite token.'}
              </p>
            </div>

            {/* Client Validation / Permission / Access-Denied Outcome */}
            {outcome && outcome.status !== 'ready' && (
              <div
                role="alert"
                className={`rounded-2xl border p-3.5 flex items-start gap-3 text-xs sm:text-sm ${
                  outcome.status === 'permission-required'
                    ? 'w3d-status-warning border-amber-300/80 dark:border-amber-800/70 bg-amber-50/90 dark:bg-amber-950/60 text-amber-950 dark:text-amber-100'
                    : 'w3d-status-danger border-rose-300/80 dark:border-rose-800/70 bg-rose-50/90 dark:bg-rose-950/60 text-rose-950 dark:text-rose-100'
                }`}
                data-testid={`join-ride-outcome-${outcome.status}`}
              >
                {outcome.status === 'access-denied' ? (
                  <ShieldAlert className="w-5 h-5 mt-0.5 shrink-0" />
                ) : (
                  <AlertTriangle className="w-5 h-5 mt-0.5 shrink-0" />
                )}
                <div className="space-y-0.5 min-w-0">
                  <p className="font-semibold">{outcome.title}</p>
                  <p className="opacity-90 leading-relaxed">{outcome.message}</p>
                </div>
              </div>
            )}

            {/* Server Redemption Error */}
            {effectiveServerError && (
              <div
                role="alert"
                className="w3d-status-danger rounded-2xl border border-rose-300/80 dark:border-rose-800/70 bg-rose-50/90 dark:bg-rose-950/60 p-3.5 flex items-start gap-3 text-xs sm:text-sm text-rose-950 dark:text-rose-100"
                data-testid="join-ride-server-error"
              >
                <ShieldAlert className="w-5 h-5 mt-0.5 shrink-0" />
                <div className="space-y-0.5 min-w-0">
                  <p className="font-semibold">Unable to join ride</p>
                  <p className="opacity-90 leading-relaxed">{effectiveServerError}</p>
                </div>
              </div>
            )}

            <div className="flex flex-col sm:flex-row gap-2.5 pt-1">
              <button
                type="submit"
                disabled={isSubmitting}
                className="w3d-btn-primary flex-1 min-h-[44px] px-5 py-2.5 rounded-2xl bg-blue-600 hover:bg-blue-700 active:scale-[0.98] text-white text-sm font-semibold shadow-sm transition-all whitespace-nowrap inline-flex items-center justify-center gap-2 disabled:opacity-60"
                data-testid="join-ride-submit-btn"
              >
                {isSubmitting && <Loader2 className="w-4 h-4 animate-spin shrink-0" />}
                <span>{isSubmitting ? 'Verifying Invitation…' : 'Join Group Ride'}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  if (qrPanelOpen) {
                    stopCameraScan();
                    setQrPanelOpen(false);
                  } else {
                    setQrFeedback(null);
                    setQrPanelOpen(true);
                  }
                }}
                aria-expanded={qrPanelOpen}
                className="w3d-btn-secondary min-h-[44px] px-4 py-2.5 rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-sm font-semibold text-slate-800 dark:text-slate-100 transition-colors inline-flex items-center justify-center gap-2 whitespace-nowrap"
                data-testid="join-ride-qr-btn"
              >
                <QrCode className="w-4 h-4 shrink-0" />
                <span>Scan QR Code</span>
              </button>
            </div>
          </form>

          {/* QR Code Scanner Entry Point State */}
          {qrPanelOpen && (
            <div
              role="status"
              className="w3d-surface-secondary rounded-2xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/90 dark:bg-slate-950/70 p-4 space-y-3 text-xs sm:text-sm"
              data-testid="join-ride-qr-panel"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 font-semibold text-slate-900 dark:text-white">
                  <QrCode className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
                  <span>QR Invitation Scanner</span>
                </div>
                {!cameraActive ? (
                  <button
                    type="button"
                    onClick={() => void handleStartCameraScan()}
                    className="w3d-btn-primary min-h-[38px] px-3 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold inline-flex items-center gap-1.5"
                    data-testid="join-ride-start-camera-btn"
                  >
                    <Camera className="w-3.5 h-3.5 shrink-0" />
                    <span>Start Camera Scan</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={stopCameraScan}
                    className="w3d-btn-secondary min-h-[38px] px-3 py-1.5 rounded-xl border border-slate-300 dark:border-slate-700 text-xs font-semibold"
                  >
                    Stop Camera
                  </button>
                )}
              </div>

              {cameraActive && (
                <div className="rounded-xl overflow-hidden bg-slate-950 aspect-video max-h-56">
                  <video
                    ref={videoRef}
                    muted
                    playsInline
                    className="w-full h-full object-cover"
                  />
                </div>
              )}

              <p className="w3d-muted text-slate-600 dark:text-slate-300 leading-relaxed">
                {qrFeedback ??
                  'Camera permission is requested only when you start scanning. Point your camera at the ride leader’s QR code or paste the invite link above.'}
              </p>
            </div>
          )}
        </section>
      </div>
    </div>
  );
};
