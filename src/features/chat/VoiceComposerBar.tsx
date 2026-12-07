import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, Lock, Pause, Play, RotateCcw, Send, Settings, Square, Trash2, X } from 'lucide-react';
import {
  VOICE_TAP_MAX_MOVE_PX,
  VOICE_TAP_MAX_MS,
  classifyHoldDragGesture,
  downsampleWaveform,
  formatVoiceDuration,
  type CapturedVoiceRecording,
  type VoiceComposerPhase,
} from '../../services/chat/voiceAudioLogic';
import {
  openVoicePermissionSettings,
  startVoiceRecordingSession,
  type ActiveVoiceRecorderSession,
  type MicPermissionState,
} from '../../services/chat/voiceRecorder';

export interface VoiceSendResult {
  ok: boolean;
  mediaPath?: string;
  error?: string;
}

export interface VoiceComposerController {
  phase: VoiceComposerPhase;
  elapsedMs: number;
  meterBars: number[];
  dragHint: 'none' | 'cancel' | 'lock';
  recording: CapturedVoiceRecording | null;
  uploadProgress: number;
  errorMessage: string | null;
  permissionState: MicPermissionState | null;
  isPreviewPlaying: boolean;
  previewPositionMs: number;
  handleMicPointerDown: (event: React.PointerEvent<HTMLButtonElement>) => void;
  handleMicPointerMove: (event: React.PointerEvent<HTMLButtonElement>) => void;
  handleMicPointerUp: (event: React.PointerEvent<HTMLButtonElement>) => void;
  handleMicPointerCancel: () => void;
  handleMicKeyDown: (event: React.KeyboardEvent<HTMLButtonElement>) => void;
  beginHoldFromSharedGesture?: (pointerId: number, startX: number, startY: number, startedAtMs: number) => void;
  stopLockedRecording: () => Promise<void>;
  sendLockedRecording: () => Promise<void>;
  cancelActiveRecording: () => Promise<void>;
  togglePreviewPlayback: () => void;
  discardRecording: () => void;
  sendOrRetryVoice: () => Promise<void>;
  dismissErrorState: () => void;
  openSettingsForPermission: () => Promise<void>;
}

interface UseVoiceComposerParams {
  conversationId: string | null;
  canCompose: boolean;
  replyToMessageId: string | null;
  onClearReply?: () => void;
  onSendVoiceMessage?: (
    recording: CapturedVoiceRecording,
    options?: {
      mediaPath?: string | null;
      replyToMessageId?: string | null;
      onProgress?: (percent: number) => void;
    }
  ) => Promise<VoiceSendResult>;
}

const INITIAL_METER_BARS = Array.from({ length: 18 }, () => 0.16);

export function useVoiceComposerController({
  conversationId,
  canCompose,
  replyToMessageId,
  onClearReply,
  onSendVoiceMessage,
}: UseVoiceComposerParams): VoiceComposerController {
  const [phase, setPhase] = useState<VoiceComposerPhase>('idle');
  const [elapsedMs, setElapsedMs] = useState(0);
  const [meterBars, setMeterBars] = useState<number[]>(INITIAL_METER_BARS);
  const [dragHint, setDragHint] = useState<'none' | 'cancel' | 'lock'>('none');
  const [recording, setRecording] = useState<CapturedVoiceRecording | null>(null);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [permissionState, setPermissionState] = useState<MicPermissionState | null>(null);
  const [isPreviewPlaying, setIsPreviewPlaying] = useState(false);
  const [previewPositionMs, setPreviewPositionMs] = useState(0);

  const sessionRef = useRef<ActiveVoiceRecorderSession | null>(null);
  const phaseRef = useRef<VoiceComposerPhase>('idle');
  phaseRef.current = phase;

  const pendingMediaPathRef = useRef<string | null>(null);
  const previewUrlRef = useRef<string | null>(null);
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);

  const gestureRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startedAtMs: number;
    maxTravelPx: number;
    pendingResolution: 'hold' | 'released_send' | 'locked' | 'cancelled';
  } | null>(null);

  const cleanupPreviewAudio = useCallback(() => {
    const audio = previewAudioRef.current;
    if (audio) {
      try {
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
      } catch {
        // ignore
      }
      previewAudioRef.current = null;
    }
    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = null;
    }
    setIsPreviewPlaying(false);
    setPreviewPositionMs(0);
  }, []);

  const resetAll = useCallback(() => {
    gestureRef.current = null;
    const active = sessionRef.current;
    sessionRef.current = null;
    if (active) {
      void active.cancel();
    }
    cleanupPreviewAudio();
    pendingMediaPathRef.current = null;
    setPhase('idle');
    setElapsedMs(0);
    setMeterBars(INITIAL_METER_BARS);
    setDragHint('none');
    setRecording(null);
    setUploadProgress(0);
    setErrorMessage(null);
    setPermissionState(null);
  }, [cleanupPreviewAudio]);

  useEffect(() => {
    resetAll();
  }, [conversationId, resetAll]);

  useEffect(() => {
    return () => {
      const active = sessionRef.current;
      sessionRef.current = null;
      if (active) {
        void active.cancel();
      }
      cleanupPreviewAudio();
    };
  }, [cleanupPreviewAudio]);

  const enterPreview = useCallback(
    (captured: CapturedVoiceRecording) => {
      cleanupPreviewAudio();
      pendingMediaPathRef.current = null;
      setRecording(captured);
      setElapsedMs(captured.durationMs);
      setDragHint('none');
      setErrorMessage(null);
      setPhase('preview');
    },
    [cleanupPreviewAudio]
  );

  const uploadCapturedRecording = useCallback(
    async (captured: CapturedVoiceRecording) => {
      if (!onSendVoiceMessage || phaseRef.current === 'uploading') return;

      cleanupPreviewAudio();
      setRecording(captured);
      setElapsedMs(captured.durationMs);
      setDragHint('none');
      setErrorMessage(null);
      setUploadProgress(5);
      setPhase('uploading');

      try {
        const result = await onSendVoiceMessage(captured, {
          mediaPath: pendingMediaPathRef.current,
          replyToMessageId,
          onProgress: (pct) => setUploadProgress(pct),
        });

        if (result.mediaPath) {
          pendingMediaPathRef.current = result.mediaPath;
        }

        if (result.ok) {
          onClearReply?.();
          resetAll();
        } else {
          setErrorMessage(result.error ?? 'Could not send voice message. Tap Retry to try again.');
          setPhase('upload_failed');
        }
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'Could not send voice message. Tap Retry to try again.');
        setPhase('upload_failed');
      }
    },
    [cleanupPreviewAudio, onClearReply, onSendVoiceMessage, replyToMessageId, resetAll]
  );

  const finalizeRecordingToPreview = useCallback(async () => {
    const active = sessionRef.current;
    sessionRef.current = null;
    if (!active) return;
    try {
      const captured = await active.stop();
      enterPreview(captured);
    } catch (err) {
      setDragHint('none');
      setMeterBars(INITIAL_METER_BARS);
      setPhase('idle');
      setErrorMessage(err instanceof Error ? err.message : 'Recording was too short.');
    }
  }, [enterPreview]);

  const finalizeRecordingAndSend = useCallback(async () => {
    const active = sessionRef.current;
    sessionRef.current = null;
    if (!active) return;
    try {
      const captured = await active.stop();
      await uploadCapturedRecording(captured);
    } catch (err) {
      setDragHint('none');
      setMeterBars(INITIAL_METER_BARS);
      setPhase('idle');
      setErrorMessage(err instanceof Error ? err.message : 'Recording was too short.');
    }
  }, [uploadCapturedRecording]);

  const cancelActiveRecording = useCallback(async () => {
    if (gestureRef.current) {
      gestureRef.current.pendingResolution = 'cancelled';
    }
    const active = sessionRef.current;
    sessionRef.current = null;
    if (active) {
      await active.cancel().catch(() => undefined);
    }
    setDragHint('none');
    setElapsedMs(0);
    setMeterBars(INITIAL_METER_BARS);
    setPhase('idle');
  }, []);

  const beginRecording = useCallback(
    async (initialMode: 'recording_hold' | 'recording_locked') => {
      if (!canCompose || !onSendVoiceMessage) return;
      if (phaseRef.current !== 'idle' && phaseRef.current !== 'permission_denied') return;

      cleanupPreviewAudio();
      setErrorMessage(null);
      setPermissionState(null);
      setElapsedMs(0);
      setMeterBars(INITIAL_METER_BARS);
      setDragHint('none');
      setPhase('requesting_permission');

      try {
        const session = await startVoiceRecordingSession({
          onMeter: (level, nextElapsedMs) => {
            setElapsedMs(nextElapsedMs);
            setMeterBars((prev) => [...prev.slice(1), level]);
          },
          onInterrupted: (_reason, recoveredRecording) => {
            sessionRef.current = null;
            if (recoveredRecording) {
              enterPreview(recoveredRecording);
            } else {
              setPhase('idle');
              setElapsedMs(0);
              setMeterBars(INITIAL_METER_BARS);
              setDragHint('none');
              setErrorMessage('Voice recording stopped because audio was interrupted.');
            }
          },
        });

        const pending = gestureRef.current?.pendingResolution;
        if (pending === 'cancelled') {
          gestureRef.current = null;
          await session.cancel();
          setPhase('idle');
          return;
        }

        sessionRef.current = session;
        if (pending === 'released_send') {
          gestureRef.current = null;
          sessionRef.current = null;
          await session.cancel().catch(() => undefined);
          setPhase('idle');
          setElapsedMs(0);
          setMeterBars(INITIAL_METER_BARS);
          setErrorMessage('Microphone is ready. Hold the microphone to record.');
          return;
        }
        if (pending === 'locked' || initialMode === 'recording_locked') {
          gestureRef.current = null;
          setPhase('recording_locked');
        } else {
          setPhase('recording_hold');
        }
      } catch (err) {
        sessionRef.current = null;
        const permState =
          err && typeof err === 'object' && 'permissionState' in err
            ? (err as { permissionState?: MicPermissionState }).permissionState ?? null
            : null;
        const msg = err instanceof Error ? err.message : 'Unable to start microphone recording.';
        if (permState === 'denied' || permState === 'permanently_denied' || permState === 'unsupported') {
          setPermissionState(permState);
          setErrorMessage(msg);
          setPhase('permission_denied');
        } else {
          setErrorMessage(msg);
          setPhase('idle');
        }
      }
    },
    [canCompose, cleanupPreviewAudio, enterPreview, finalizeRecordingAndSend, finalizeRecordingToPreview, onSendVoiceMessage]
  );

  const beginHoldFromSharedGesture = useCallback(
    (pointerId: number, startX: number, startY: number, startedAtMs: number) => {
      if (!canCompose || !onSendVoiceMessage) return;
      if (phaseRef.current !== 'idle' && phaseRef.current !== 'permission_denied') return;
      gestureRef.current = {
        pointerId,
        startX,
        startY,
        startedAtMs,
        maxTravelPx: 0,
        pendingResolution: 'hold',
      };
      void beginRecording('recording_hold');
    },
    [beginRecording, canCompose, onSendVoiceMessage]
  );

  const handleMicPointerDown = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (!canCompose || !onSendVoiceMessage) return;
    if (phaseRef.current !== 'idle' && phaseRef.current !== 'permission_denied') return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);

    beginHoldFromSharedGesture(event.pointerId, event.clientX, event.clientY, Date.now());
  };

  const handleMicPointerMove = (event: React.PointerEvent<HTMLButtonElement>) => {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    if (phaseRef.current !== 'recording_hold' && phaseRef.current !== 'requesting_permission') return;

    const dx = event.clientX - gesture.startX;
    const dy = event.clientY - gesture.startY;
    gesture.maxTravelPx = Math.max(gesture.maxTravelPx, Math.hypot(dx, dy));

    const classified = classifyHoldDragGesture(dx, dy);
    if (classified === 'cancel') {
      setDragHint('cancel');
      gesture.pendingResolution = 'cancelled';
      return;
    }

    if (classified === 'lock') {
      setDragHint('lock');
      if (phaseRef.current === 'recording_hold') {
        gestureRef.current = null;
        setPhase('recording_locked');
      } else {
        gesture.pendingResolution = 'locked';
      }
      return;
    }

    gesture.pendingResolution = 'hold';
    if (dx <= -28) {
      setDragHint('cancel');
    } else if (dy <= -24) {
      setDragHint('lock');
    } else {
      setDragHint('none');
    }
  };

  const handleMicPointerUp = (event: React.PointerEvent<HTMLButtonElement>) => {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;

    const dx = event.clientX - gesture.startX;
    const dy = event.clientY - gesture.startY;
    gesture.maxTravelPx = Math.max(gesture.maxTravelPx, Math.hypot(dx, dy));
    const classified = classifyHoldDragGesture(dx, dy);
    const resolution = classified === 'cancel' ? 'cancelled' : classified === 'lock' ? 'locked' : gesture.pendingResolution;

    const isShortTap =
      Date.now() - gesture.startedAtMs <= VOICE_TAP_MAX_MS &&
      gesture.maxTravelPx <= VOICE_TAP_MAX_MOVE_PX;
    const finalResolution = isShortTap
      ? 'cancelled'
      : resolution === 'hold'
        ? 'released_send'
        : resolution;

    if (phaseRef.current === 'requesting_permission') {
      gesture.pendingResolution = finalResolution;
      return;
    }

    gestureRef.current = null;
    if (finalResolution === 'cancelled') {
      void cancelActiveRecording();
      return;
    }
    if (finalResolution === 'locked') {
      setDragHint('none');
      setPhase('recording_locked');
      return;
    }
    if (phaseRef.current !== 'recording_hold') return;

    void finalizeRecordingAndSend();
  };

  const handleMicPointerCancel = () => {
    if (phaseRef.current === 'recording_hold' || phaseRef.current === 'requesting_permission') {
      void cancelActiveRecording();
    } else {
      gestureRef.current = null;
    }
  };

  const handleMicKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    if (phaseRef.current === 'idle' || phaseRef.current === 'permission_denied') {
      void beginRecording('recording_locked');
    }
  };

  const stopLockedRecording = async () => {
    if (phaseRef.current !== 'recording_locked') return;
    await finalizeRecordingToPreview();
  };

  const sendLockedRecording = async () => {
    if (phaseRef.current !== 'recording_locked') return;
    await finalizeRecordingAndSend();
  };

  const togglePreviewPlayback = () => {
    if (!recording) return;
    let audio = previewAudioRef.current;
    if (!audio) {
      const objectUrl = URL.createObjectURL(recording.blob);
      previewUrlRef.current = objectUrl;
      audio = new Audio(objectUrl);
      audio.addEventListener('timeupdate', () => {
        if (Number.isFinite(audio!.currentTime)) {
          setPreviewPositionMs(Math.round(audio!.currentTime * 1000));
        }
      });
      audio.addEventListener('ended', () => {
        setIsPreviewPlaying(false);
        setPreviewPositionMs(0);
      });
      audio.addEventListener('pause', () => {
        setIsPreviewPlaying(false);
      });
      previewAudioRef.current = audio;
    }

    if (isPreviewPlaying) {
      audio.pause();
      setIsPreviewPlaying(false);
    } else {
      void audio.play()
        .then(() => setIsPreviewPlaying(true))
        .catch(() => setIsPreviewPlaying(false));
    }
  };

  const discardRecording = () => {
    resetAll();
  };

  const sendOrRetryVoice = async () => {
    if (!recording || !onSendVoiceMessage) return;
    await uploadCapturedRecording(recording);
  };

  const dismissErrorState = () => {
    setErrorMessage(null);
    setPermissionState(null);
    if (phaseRef.current === 'permission_denied') {
      setPhase('idle');
    }
  };

  const openSettingsForPermission = async () => {
    await openVoicePermissionSettings();
  };

  return {
    phase,
    elapsedMs,
    meterBars,
    dragHint,
    recording,
    uploadProgress,
    errorMessage,
    permissionState,
    isPreviewPlaying,
    previewPositionMs,
    handleMicPointerDown,
    handleMicPointerMove,
    handleMicPointerUp,
    handleMicPointerCancel,
    handleMicKeyDown,
    beginHoldFromSharedGesture,
    stopLockedRecording,
    sendLockedRecording,
    cancelActiveRecording,
    togglePreviewPlayback,
    discardRecording,
    sendOrRetryVoice,
    dismissErrorState,
    openSettingsForPermission,
  };
}

export interface VoiceComposerBarProps {
  controller: VoiceComposerController;
}

export const VoiceComposerBar: React.FC<VoiceComposerBarProps> = ({ controller }) => {
  const {
    phase,
    elapsedMs,
    meterBars,
    dragHint,
    recording,
    uploadProgress,
    errorMessage,
    permissionState,
    isPreviewPlaying,
    previewPositionMs,
  } = controller;

  const previewWaveform = useMemo(
    () => downsampleWaveform(recording?.waveform ?? [], 22),
    [recording?.waveform]
  );

  if (phase === 'idle') {
    if (!errorMessage) return null;
    return (
      <div
        role="alert"
        className="w3d-status-danger mb-2 px-3 py-2 rounded-2xl bg-rose-50/90 dark:bg-rose-950/75 border border-rose-200 dark:border-rose-800 text-xs text-rose-900 dark:text-rose-100 flex items-center justify-between gap-2"
        data-testid="voice-inline-error"
      >
        <span>{errorMessage}</span>
        <button
          type="button"
          onClick={controller.dismissErrorState}
          aria-label="Dismiss voice notice"
          className="w3d-btn-ghost p-1 rounded-lg"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
    );
  }

  if (phase === 'permission_denied') {
    const isPermanent = permissionState === 'permanently_denied';
    return (
      <div
        role="alert"
        className="w3d-status-warning mb-2 px-3 py-2.5 rounded-2xl bg-amber-50/90 dark:bg-amber-950/75 border border-amber-200 dark:border-amber-800 text-xs text-amber-950 dark:text-amber-100 flex items-center justify-between gap-2.5"
        data-testid="voice-permission-denied"
      >
        <div className="min-w-0 flex-1">
          <p className="font-semibold">Microphone access needed</p>
          <p className="mt-0.5 opacity-90">{errorMessage}</p>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {isPermanent && (
            <button
              type="button"
              onClick={() => void controller.openSettingsForPermission()}
              className="w3d-btn-secondary px-2.5 py-1.5 rounded-xl bg-white dark:bg-slate-900 border border-amber-300 dark:border-amber-700 text-[11px] font-semibold inline-flex items-center gap-1"
              data-testid="voice-open-settings-btn"
            >
              <Settings className="w-3.5 h-3.5" />
              <span>Settings</span>
            </button>
          )}
          <button
            type="button"
            onClick={controller.dismissErrorState}
            aria-label="Dismiss microphone permission notice"
            className="w3d-btn-ghost p-1 rounded-lg"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>
    );
  }

  if (phase === 'requesting_permission') {
    return (
      <div
        role="status"
        className="w3d-card-pill min-h-[44px] px-3.5 rounded-full bg-white/85 dark:bg-slate-900/85 border border-white/80 dark:border-white/10 shadow-sm flex items-center gap-2.5"
        data-testid="voice-requesting-permission"
      >
        <Loader2 className="w-4 h-4 animate-spin text-blue-600 dark:text-blue-400 shrink-0" />
        <span className="text-xs font-medium text-slate-700 dark:text-slate-200">
          Preparing microphone…
        </span>
        <button
          type="button"
          onClick={() => void controller.cancelActiveRecording()}
          className="w3d-btn-ghost ml-auto text-xs font-medium text-slate-500 hover:text-slate-800 dark:text-slate-400"
        >
          Cancel
        </button>
      </div>
    );
  }

  if (phase === 'recording_hold' || phase === 'recording_locked') {
    const isLocked = phase === 'recording_locked';
    return (
      <div
        className="w3d-voice-recorder-bar w3d-card-pill min-h-[46px] px-3 py-1.5 rounded-full bg-white/90 dark:bg-slate-900/90 backdrop-blur-xl border border-rose-200/90 dark:border-rose-900/60 shadow-sm flex items-center gap-2.5"
        data-testid={isLocked ? 'voice-recording-locked-bar' : 'voice-recording-hold-bar'}
      >
        <span className="relative flex h-2.5 w-2.5 shrink-0" aria-hidden="true">
          <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-rose-400 opacity-75" />
          <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-rose-600" />
        </span>

        <span
          className="text-xs font-semibold tabular-nums text-slate-900 dark:text-white shrink-0"
          data-testid="voice-recording-timer"
        >
          {formatVoiceDuration(elapsedMs)}
        </span>

        <div className="h-6 flex-1 min-w-[44px] flex items-center justify-center gap-[2px]" aria-hidden="true">
          {meterBars.map((level, index) => (
            <span
              key={index}
              style={{ height: `${Math.round(22 + level * 78)}%` }}
              className="w3d-voice-live-bar flex-1 min-w-[2px] max-w-[4px] rounded-full bg-rose-500/80 dark:bg-rose-400/80 transition-[height] duration-75"
            />
          ))}
        </div>

        {!isLocked ? (
          <div className="flex items-center gap-1 shrink-0" data-testid="voice-gesture-targets">
            <span
              aria-label="Swipe left to delete"
              title="Swipe left to delete"
              data-testid="voice-swipe-cancel-icon"
              className={`w-7 h-7 rounded-full flex items-center justify-center transition-colors ${
                dragHint === 'cancel'
                  ? 'bg-rose-100 dark:bg-rose-950 text-rose-600 dark:text-rose-300 ring-2 ring-rose-400/70'
                  : 'bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400'
              }`}
            >
              <span className="text-[10px] font-bold mr-0.5">←</span>
              <Trash2 className="w-3.5 h-3.5" />
            </span>
            <span
              aria-label="Swipe up to lock"
              title="Swipe up to lock"
              data-testid="voice-swipe-lock-icon"
              className={`w-7 h-7 rounded-full flex items-center justify-center transition-colors ${
                dragHint === 'lock'
                  ? 'bg-blue-100 dark:bg-blue-950 text-blue-600 dark:text-blue-300 ring-2 ring-blue-400/70'
                  : 'bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400'
              }`}
            >
              <span className="text-[10px] font-bold">↑</span>
              <Lock className="w-3.5 h-3.5" />
            </span>
          </div>
        ) : (
          <div className="flex items-center gap-1.5 shrink-0">
            <span className="hidden sm:inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-rose-50 dark:bg-rose-950/60 text-[10px] font-semibold text-rose-700 dark:text-rose-300">
              <Lock className="w-3 h-3" />
              Locked
            </span>
            <button
              type="button"
              onClick={() => void controller.cancelActiveRecording()}
              aria-label="Cancel voice recording"
              title="Cancel recording"
              data-testid="voice-cancel-btn"
              className="w3d-btn-danger-soft w-8 h-8 rounded-full bg-rose-50 dark:bg-rose-950/60 text-rose-600 dark:text-rose-300 flex items-center justify-center shrink-0"
            >
              <Trash2 className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => void controller.stopLockedRecording()}
              aria-label="Stop recording"
              title="Stop recording"
              data-testid="voice-stop-btn"
              className="w3d-btn-secondary w-9 h-9 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-100 flex items-center justify-center shrink-0"
            >
              <Square className="w-3.5 h-3.5 fill-current" />
            </button>
            <button
              type="button"
              onClick={() => void controller.sendLockedRecording()}
              aria-label="Send voice message"
              title="Send voice message"
              data-testid="voice-locked-send-btn"
              className="w3d-btn-primary w-9 h-9 rounded-full bg-blue-600 hover:bg-blue-700 text-white flex items-center justify-center shrink-0 shadow-sm"
            >
              <Send className="w-4 h-4" />
            </button>
          </div>
        )}
      </div>
    );
  }

  if (phase === 'preview' && recording) {
    const activeBars = Math.round(
      (Math.max(0, Math.min(1, previewPositionMs / Math.max(1, recording.durationMs)))) *
        previewWaveform.length
    );

    return (
      <div
        className="w3d-voice-preview-bar w3d-card-pill min-h-[46px] px-2.5 py-1.5 rounded-full bg-white/90 dark:bg-slate-900/90 backdrop-blur-xl border border-white/80 dark:border-white/10 shadow-sm flex items-center gap-2"
        data-testid="voice-preview-bar"
      >
        <button
          type="button"
          onClick={controller.discardRecording}
          aria-label="Discard voice recording"
          title="Discard"
          data-testid="voice-discard-btn"
          className="w3d-btn-danger-soft w-8 h-8 rounded-full bg-rose-50 dark:bg-rose-950/60 text-rose-600 dark:text-rose-300 flex items-center justify-center shrink-0"
        >
          <Trash2 className="w-4 h-4" />
        </button>

        <button
          type="button"
          onClick={controller.togglePreviewPlayback}
          aria-label={isPreviewPlaying ? 'Pause voice preview' : 'Play voice preview'}
          data-testid="voice-preview-play-btn"
          className="w3d-btn-secondary w-8 h-8 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-100 flex items-center justify-center shrink-0"
        >
          {isPreviewPlaying ? (
            <Pause className="w-3.5 h-3.5 fill-current" />
          ) : (
            <Play className="w-3.5 h-3.5 fill-current translate-x-[1px]" />
          )}
        </button>

        <div className="h-6 flex-1 min-w-[60px] flex items-center gap-[2px]" aria-hidden="true">
          {previewWaveform.map((level, index) => (
            <span
              key={index}
              style={{ height: `${Math.round(24 + level * 76)}%` }}
              className={`flex-1 min-w-[2px] rounded-full ${
                index < activeBars
                  ? 'w3d-voice-bar-active-peer bg-blue-600 dark:bg-blue-400 opacity-100'
                  : 'w3d-voice-bar-idle-peer bg-slate-400/50 dark:bg-slate-600 opacity-60'
              }`}
            />
          ))}
        </div>

        <span className="text-xs font-medium tabular-nums text-slate-700 dark:text-slate-200 shrink-0">
          {isPreviewPlaying || previewPositionMs > 0
            ? `${formatVoiceDuration(previewPositionMs)} / ${formatVoiceDuration(recording.durationMs)}`
            : formatVoiceDuration(recording.durationMs)}
        </span>

        <button
          type="button"
          onClick={() => void controller.sendOrRetryVoice()}
          aria-label="Send voice message"
          title="Send voice message"
          data-testid="voice-send-btn"
          className="w3d-btn-primary w-9 h-9 rounded-full bg-blue-600 hover:bg-blue-700 text-white flex items-center justify-center shrink-0 shadow-sm"
        >
          <Send className="w-4 h-4" />
        </button>
      </div>
    );
  }

  if (phase === 'uploading') {
    return (
      <div
        role="status"
        className="w3d-card-pill min-h-[46px] px-3.5 py-2 rounded-full bg-white/90 dark:bg-slate-900/90 backdrop-blur-xl border border-blue-200/70 dark:border-blue-900/60 shadow-sm flex items-center gap-3"
        data-testid="voice-uploading-bar"
      >
        <Loader2 className="w-4 h-4 animate-spin text-blue-600 dark:text-blue-400 shrink-0" />
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex items-center justify-between text-[11px] font-medium text-slate-700 dark:text-slate-200">
            <span>Sending voice message…</span>
            <span className="tabular-nums">{uploadProgress}%</span>
          </div>
          <div className="h-1.5 w-full rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
            <div
              className="h-full rounded-full bg-blue-600 dark:bg-blue-400 transition-[width] duration-150"
              style={{ width: `${Math.max(8, Math.min(100, uploadProgress))}%` }}
            />
          </div>
        </div>
      </div>
    );
  }

  if (phase === 'upload_failed') {
    return (
      <div
        role="alert"
        className="w3d-status-danger px-3 py-2 rounded-2xl bg-rose-50/95 dark:bg-rose-950/80 border border-rose-200 dark:border-rose-800 text-xs text-rose-900 dark:text-rose-100 flex items-center justify-between gap-2.5"
        data-testid="voice-upload-failed-bar"
      >
        <div className="min-w-0 flex-1">
          <p className="font-semibold">Voice message failed to send</p>
          <p className="mt-0.5 line-clamp-2 leading-snug opacity-90">{errorMessage ?? 'Check your connection and retry.'}</p>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={controller.discardRecording}
            aria-label="Discard failed voice recording"
            data-testid="voice-upload-discard-btn"
            className="w3d-btn-secondary px-2.5 py-1.5 rounded-xl bg-white dark:bg-slate-900 border border-rose-200 dark:border-rose-700 text-[11px] font-semibold"
          >
            Discard
          </button>
          <button
            type="button"
            onClick={() => void controller.sendOrRetryVoice()}
            data-testid="voice-upload-retry-btn"
            className="w3d-btn-primary px-2.5 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-[11px] font-semibold inline-flex items-center gap-1"
          >
            <RotateCcw className="w-3 h-3" />
            <span>Retry</span>
          </button>
        </div>
      </div>
    );
  }

  return null;
};
