import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Camera,
  Loader2,
  Lock,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Send,
  Settings,
  Square,
  Trash2,
  Video,
  X,
} from 'lucide-react';
import {
  classifyVideoHoldDragGesture,
  formatVideoDuration,
  isShortModeToggleTap,
  VIDEO_MAX_DURATION_MS,
  type CapturedVideoRecording,
  type VideoFacingMode,
} from '../../services/chat/videoMediaLogic';
import {
  openVideoPermissionSettings,
  startVideoRecordingSession,
  type VideoPermissionState,
  type VideoRecorderSession,
} from '../../services/chat/videoRecorder';

export type VideoComposerPhase =
  | 'idle'
  | 'requesting_permission'
  | 'recording_hold'
  | 'recording_locked'
  | 'preview'
  | 'uploading'
  | 'upload_failed'
  | 'permission_denied';

export interface VideoSendResult {
  ok: boolean;
  mediaPath?: string;
  error?: string;
}

export interface VideoComposerController {
  phase: VideoComposerPhase;
  elapsedMs: number;
  dragHint: 'none' | 'cancel' | 'lock';
  facingMode: VideoFacingMode;
  canSwitchCamera: boolean;
  previewStream: MediaStream | null;
  recording: CapturedVideoRecording | null;
  previewObjectUrl: string | null;
  isPreviewPlaying: boolean;
  uploadProgress: number;
  errorMessage: string | null;
  permissionState: VideoPermissionState | null;
  beginHoldFromSharedGesture: (
    pointerId: number,
    startX: number,
    startY: number,
    startedAtMs: number
  ) => void;
  handleVideoPointerDown: (event: React.PointerEvent<HTMLButtonElement>) => void;
  handleVideoPointerMove: (event: React.PointerEvent<HTMLButtonElement>) => void;
  handleVideoPointerUp: (event: React.PointerEvent<HTMLButtonElement>) => void;
  handleVideoPointerCancel: () => void;
  handleVideoKeyDown: (event: React.KeyboardEvent<HTMLButtonElement>) => void;
  switchCamera: () => Promise<void>;
  stopLockedRecording: () => Promise<void>;
  sendLockedRecording: () => Promise<void>;
  cancelActiveRecording: () => Promise<void>;
  togglePreviewPlayback: () => void;
  setPreviewPlayingState: (playing: boolean) => void;
  discardRecording: () => void;
  sendOrRetryVideo: () => Promise<void>;
  dismissErrorState: () => void;
  openSettingsForPermission: () => Promise<void>;
}

interface UseVideoComposerParams {
  conversationId: string | null;
  canCompose: boolean;
  replyToMessageId: string | null;
  onClearReply?: () => void;
  onSendVideoMessage?: (
    recording: CapturedVideoRecording,
    options?: {
      mediaPath?: string | null;
      replyToMessageId?: string | null;
      onProgress?: (percent: number) => void;
    }
  ) => Promise<VideoSendResult>;
}

export function useVideoComposerController({
  conversationId,
  canCompose,
  replyToMessageId,
  onClearReply,
  onSendVideoMessage,
}: UseVideoComposerParams): VideoComposerController {
  const [phase, setPhase] = useState<VideoComposerPhase>('idle');
  const [elapsedMs, setElapsedMs] = useState(0);
  const [dragHint, setDragHint] = useState<'none' | 'cancel' | 'lock'>('none');
  const [facingMode, setFacingMode] = useState<VideoFacingMode>('user');
  const [canSwitchCamera, setCanSwitchCamera] = useState(false);
  const [previewStream, setPreviewStream] = useState<MediaStream | null>(null);
  const [recording, setRecording] = useState<CapturedVideoRecording | null>(null);
  const [previewObjectUrl, setPreviewObjectUrl] = useState<string | null>(null);
  const [isPreviewPlaying, setIsPreviewPlaying] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [permissionState, setPermissionState] = useState<VideoPermissionState | null>(null);

  const sessionRef = useRef<VideoRecorderSession | null>(null);
  const phaseRef = useRef<VideoComposerPhase>('idle');
  phaseRef.current = phase;

  const pendingMediaPathRef = useRef<string | null>(null);
  const previewUrlRef = useRef<string | null>(null);
  const facingModeRef = useRef<VideoFacingMode>('user');
  facingModeRef.current = facingMode;

  const gestureRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startedAtMs: number;
    maxTravelPx: number;
    pendingResolution: 'hold' | 'released_send' | 'locked' | 'cancelled';
  } | null>(null);

  const cleanupPreviewMedia = useCallback(() => {
    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = null;
    }
    setPreviewObjectUrl(null);
    setIsPreviewPlaying(false);
  }, []);

  const resetAll = useCallback(() => {
    gestureRef.current = null;
    const active = sessionRef.current;
    sessionRef.current = null;
    if (active) {
      void active.cancel();
    }
    cleanupPreviewMedia();
    pendingMediaPathRef.current = null;
    setPreviewStream(null);
    setPhase('idle');
    setElapsedMs(0);
    setDragHint('none');
    setRecording(null);
    setUploadProgress(0);
    setErrorMessage(null);
    setPermissionState(null);
  }, [cleanupPreviewMedia]);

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
      cleanupPreviewMedia();
    };
  }, [cleanupPreviewMedia]);

  const enterPreview = useCallback(
    (captured: CapturedVideoRecording) => {
      cleanupPreviewMedia();
      pendingMediaPathRef.current = null;
      const url = typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
        ? URL.createObjectURL(captured.blob)
        : null;
      previewUrlRef.current = url;
      setPreviewObjectUrl(url);
      setPreviewStream(null);
      setRecording(captured);
      setElapsedMs(captured.durationMs);
      setDragHint('none');
      setErrorMessage(null);
      setIsPreviewPlaying(false);
      setPhase('preview');
    },
    [cleanupPreviewMedia]
  );

  const uploadCapturedRecording = useCallback(
    async (captured: CapturedVideoRecording) => {
      if (!onSendVideoMessage || phaseRef.current === 'uploading') return;

      cleanupPreviewMedia();
      setPreviewStream(null);
      setRecording(captured);
      setElapsedMs(captured.durationMs);
      setDragHint('none');
      setErrorMessage(null);
      setUploadProgress(5);
      setPhase('uploading');

      try {
        const result = await onSendVideoMessage(captured, {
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
          setErrorMessage(result.error ?? 'Could not send video message. Tap Retry to try again.');
          setPhase('upload_failed');
        }
      } catch (err) {
        setErrorMessage(
          err instanceof Error ? err.message : 'Could not send video message. Tap Retry to try again.'
        );
        setPhase('upload_failed');
      }
    },
    [cleanupPreviewMedia, onClearReply, onSendVideoMessage, replyToMessageId, resetAll]
  );

  const finalizeRecordingToPreview = useCallback(async () => {
    const active = sessionRef.current;
    sessionRef.current = null;
    if (!active) return;
    try {
      const captured = await active.stop();
      enterPreview(captured);
    } catch (err) {
      setPreviewStream(null);
      setDragHint('none');
      setPhase('idle');
      setErrorMessage(err instanceof Error ? err.message : 'Video recording was too short.');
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
      setPreviewStream(null);
      setDragHint('none');
      setPhase('idle');
      setErrorMessage(err instanceof Error ? err.message : 'Video recording was too short.');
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
    setPreviewStream(null);
    setDragHint('none');
    setElapsedMs(0);
    setPhase('idle');
  }, []);

  const beginRecording = useCallback(
    async (initialMode: 'recording_hold' | 'recording_locked') => {
      if (!canCompose || !onSendVideoMessage) return;
      if (phaseRef.current !== 'idle' && phaseRef.current !== 'permission_denied') return;

      cleanupPreviewMedia();
      setErrorMessage(null);
      setPermissionState(null);
      setElapsedMs(0);
      setDragHint('none');
      setPhase('requesting_permission');

      try {
        const session = await startVideoRecordingSession(
          {
            onDurationTick: (ms) => {
              setElapsedMs(ms);
            },
            onPreviewStreamChange: (stream, nextFacing) => {
              setPreviewStream(stream);
              setFacingMode(nextFacing);
            },
            onCapabilitiesChange: ({ hasMultipleCameras }) => {
              setCanSwitchCamera(hasMultipleCameras);
            },
            onInterruption: (reason) => {
              sessionRef.current = null;
              gestureRef.current = null;
              setPreviewStream(null);
              setDragHint('none');
              setElapsedMs(0);
              setErrorMessage(reason);
              setPhase('idle');
            },
          },
          facingModeRef.current
        );

        const pendingGesture = gestureRef.current;
        if (initialMode === 'recording_hold' && pendingGesture?.pendingResolution === 'cancelled') {
          await session.cancel();
          gestureRef.current = null;
          setPreviewStream(null);
          setPhase('idle');
          return;
        }

        sessionRef.current = session;
        setCanSwitchCamera(session.canSwitchCamera());

        if (initialMode === 'recording_hold' && pendingGesture?.pendingResolution === 'released_send') {
          gestureRef.current = null;
          setPhase('recording_hold');
          await finalizeRecordingAndSend();
          return;
        }

        if (initialMode === 'recording_hold' && pendingGesture?.pendingResolution === 'locked') {
          gestureRef.current = null;
          setPhase('recording_locked');
          return;
        }

        setPhase(initialMode);
      } catch (err) {
        sessionRef.current = null;
        setPreviewStream(null);
        const permState =
          err && typeof err === 'object' && 'permissionState' in err
            ? ((err as { permissionState?: VideoPermissionState }).permissionState ?? null)
            : null;
        const msg = err instanceof Error ? err.message : 'Unable to start camera recording.';
        if (
          permState === 'denied' ||
          permState === 'permanently_denied' ||
          permState === 'unsupported'
        ) {
          setPermissionState(permState);
          setErrorMessage(msg);
          setPhase('permission_denied');
        } else {
          setErrorMessage(msg);
          setPhase('idle');
        }
      }
    },
    [canCompose, cleanupPreviewMedia, finalizeRecordingAndSend, onSendVideoMessage]
  );

  const beginHoldFromSharedGesture = useCallback(
    (pointerId: number, startX: number, startY: number, startedAtMs: number) => {
      if (!canCompose || !onSendVideoMessage) return;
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
    [beginRecording, canCompose, onSendVideoMessage]
  );

  const handleVideoPointerDown = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (!canCompose || !onSendVideoMessage) return;
    if (phaseRef.current !== 'idle' && phaseRef.current !== 'permission_denied') return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    beginHoldFromSharedGesture(event.pointerId, event.clientX, event.clientY, Date.now());
  };

  const handleVideoPointerMove = (event: React.PointerEvent<HTMLButtonElement>) => {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    if (phaseRef.current !== 'recording_hold' && phaseRef.current !== 'requesting_permission') return;

    const dx = event.clientX - gesture.startX;
    const dy = event.clientY - gesture.startY;
    gesture.maxTravelPx = Math.max(gesture.maxTravelPx, Math.hypot(dx, dy));

    const classified = classifyVideoHoldDragGesture(dx, dy);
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

  const handleVideoPointerUp = (event: React.PointerEvent<HTMLButtonElement>) => {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;

    const dx = event.clientX - gesture.startX;
    const dy = event.clientY - gesture.startY;
    gesture.maxTravelPx = Math.max(gesture.maxTravelPx, Math.hypot(dx, dy));
    const classified = classifyVideoHoldDragGesture(dx, dy);
    const resolution =
      classified === 'cancel'
        ? 'cancelled'
        : classified === 'lock'
          ? 'locked'
          : gesture.pendingResolution;

    const isShortTap = isShortModeToggleTap(Date.now() - gesture.startedAtMs, gesture.maxTravelPx);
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

  const handleVideoPointerCancel = () => {
    if (phaseRef.current === 'recording_hold' || phaseRef.current === 'requesting_permission') {
      void cancelActiveRecording();
    } else {
      gestureRef.current = null;
    }
  };

  const handleVideoKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    if (phaseRef.current === 'idle' || phaseRef.current === 'permission_denied') {
      void beginRecording('recording_locked');
    }
  };

  const switchCamera = async () => {
    const active = sessionRef.current;
    if (!active) {
      setFacingMode((prev) => (prev === 'user' ? 'environment' : 'user'));
      return;
    }
    const nextFacing = await active.switchCamera();
    setFacingMode(nextFacing);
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
    setIsPreviewPlaying((prev) => !prev);
  };

  const discardRecording = () => {
    resetAll();
  };

  const sendOrRetryVideo = async () => {
    if (!recording) return;
    await uploadCapturedRecording(recording);
  };

  const dismissErrorState = () => {
    setErrorMessage(null);
    setPermissionState(null);
    if (phase === 'permission_denied') {
      setPhase('idle');
    }
  };

  const openSettingsForPermission = async () => {
    await openVideoPermissionSettings();
  };

  return {
    phase,
    elapsedMs,
    dragHint,
    facingMode,
    canSwitchCamera,
    previewStream,
    recording,
    previewObjectUrl,
    isPreviewPlaying,
    uploadProgress,
    errorMessage,
    permissionState,
    beginHoldFromSharedGesture,
    handleVideoPointerDown,
    handleVideoPointerMove,
    handleVideoPointerUp,
    handleVideoPointerCancel,
    handleVideoKeyDown,
    switchCamera,
    stopLockedRecording,
    sendLockedRecording,
    cancelActiveRecording,
    togglePreviewPlayback,
    setPreviewPlayingState: setIsPreviewPlaying,
    discardRecording,
    sendOrRetryVideo,
    dismissErrorState,
    openSettingsForPermission,
  };
}

export interface VideoComposerBarProps {
  controller: VideoComposerController;
}

export const VideoComposerBar: React.FC<VideoComposerBarProps> = ({ controller }) => {
  const {
    phase,
    elapsedMs,
    dragHint,
    facingMode,
    canSwitchCamera,
    previewStream,
    recording,
    previewObjectUrl,
    isPreviewPlaying,
    uploadProgress,
    errorMessage,
    permissionState,
  } = controller;

  const liveVideoRef = useRef<HTMLVideoElement | null>(null);
  const reviewVideoRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    const el = liveVideoRef.current;
    if (!el) return;
    if (previewStream) {
      el.srcObject = previewStream;
      void el.play().catch(() => undefined);
    } else {
      el.srcObject = null;
    }
  }, [previewStream, phase]);

  useEffect(() => {
    const el = reviewVideoRef.current;
    if (!el || phase !== 'preview') return;
    if (isPreviewPlaying) {
      void el.play().catch(() => controller.setPreviewPlayingState(false));
    } else {
      el.pause();
    }
  }, [controller, isPreviewPlaying, phase]);

  if (phase === 'idle') {
    if (!errorMessage) return null;
    return (
      <div
        role="status"
        className="w3d-status-warning mb-2 px-3 py-2 rounded-2xl bg-amber-50/95 dark:bg-amber-950/80 border border-amber-200 dark:border-amber-800 text-xs text-amber-950 dark:text-amber-100 flex items-center justify-between gap-2 shadow-sm"
        data-testid="video-transient-notice"
      >
        <span>{errorMessage}</span>
        <button
          type="button"
          onClick={controller.dismissErrorState}
          aria-label="Dismiss video notice"
          className="w3d-btn-ghost p-1 rounded-lg hover:bg-black/5 dark:hover:bg-white/10"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
    );
  }

  if (phase === 'permission_denied') {
    return (
      <div
        role="alert"
        className="w3d-status-danger mb-2 px-3 py-2.5 rounded-2xl bg-rose-50/95 dark:bg-rose-950/75 border border-rose-200 dark:border-rose-800 text-xs text-rose-950 dark:text-rose-100 flex flex-wrap items-center justify-between gap-2 shadow-sm"
        data-testid="video-permission-denied"
      >
        <span className="flex-1 min-w-[180px]">
          {errorMessage || 'Camera and microphone access are required to record video messages.'}
        </span>
        <div className="flex items-center gap-1.5 shrink-0">
          {permissionState === 'permanently_denied' && (
            <button
              type="button"
              onClick={() => void controller.openSettingsForPermission()}
              data-testid="video-open-settings-btn"
              className="w3d-btn-secondary min-h-[32px] px-2.5 rounded-xl bg-white dark:bg-slate-900 border border-rose-200 dark:border-rose-700 text-rose-800 dark:text-rose-200 font-semibold inline-flex items-center gap-1"
            >
              <Settings className="w-3.5 h-3.5" />
              <span>Open Settings</span>
            </button>
          )}
          <button
            type="button"
            onClick={controller.dismissErrorState}
            aria-label="Dismiss camera permission notice"
            data-testid="video-permission-dismiss-btn"
            className="w3d-btn-ghost p-1 rounded-lg hover:bg-black/5 dark:hover:bg-white/10"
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
        className="w3d-card min-h-[42px] px-4 rounded-full bg-white/85 dark:bg-slate-900/85 backdrop-blur-xl border border-white/80 dark:border-white/10 shadow-sm flex items-center gap-2 text-xs text-slate-700 dark:text-slate-200"
        data-testid="video-requesting-permission"
      >
        <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-600 dark:text-blue-400" />
        <span>Preparing camera…</span>
      </div>
    );
  }

  if (phase === 'recording_hold' || phase === 'recording_locked') {
    const isLocked = phase === 'recording_locked';
    return (
      <div className="relative flex flex-col">
        {/* Square 1:1 live camera preview HUD */}
        <div className="mb-2 flex justify-center">
          <div
            className="w3d-video-live-frame relative w-44 h-44 sm:w-52 sm:h-52 aspect-square rounded-2xl overflow-hidden bg-slate-950 border-2 border-white/80 dark:border-white/15 shadow-xl"
            data-testid="video-live-preview-box"
          >
            <video
              ref={liveVideoRef}
              muted
              autoPlay
              playsInline
              data-testid="video-live-preview"
              className={`w-full h-full object-cover ${facingMode === 'user' ? '-scale-x-100' : ''}`}
            />
            {!previewStream && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-1.5 text-white/80 bg-slate-900/90">
                <Camera className="w-6 h-6 text-white/70" />
                <span className="text-[11px] font-medium">Camera preview</span>
              </div>
            )}
            <div className="absolute top-2 left-2 right-2 flex items-center justify-between gap-2 pointer-events-none">
              <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-lg bg-slate-950/75 text-white text-[11px] font-semibold tabular-nums backdrop-blur-sm">
                <span className="w-2 h-2 rounded-full bg-rose-500 animate-pulse" aria-hidden="true" />
                <span>Video · {formatVideoDuration(elapsedMs)}</span>
                <span className="text-white/60 text-[10px]">
                  /{formatVideoDuration(VIDEO_MAX_DURATION_MS)}
                </span>
              </span>
              {canSwitchCamera && (
                <button
                  type="button"
                  onClick={() => void controller.switchCamera()}
                  aria-label="Switch camera"
                  data-testid="video-switch-camera-btn"
                  className="pointer-events-auto w-7 h-7 rounded-lg bg-slate-950/75 hover:bg-slate-900 text-white flex items-center justify-center backdrop-blur-sm transition-colors"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>
        </div>

        {!isLocked ? (
          <div
            className="w3d-card min-h-[42px] px-3 rounded-full bg-white/90 dark:bg-slate-900/90 backdrop-blur-xl border border-rose-200 dark:border-rose-900/60 shadow-sm flex items-center gap-2.5"
            data-testid="video-recording-hold-bar"
          >
            <span className="w-2.5 h-2.5 rounded-full bg-rose-500 animate-pulse shrink-0" aria-hidden="true" />
            <span className="text-xs font-semibold tabular-nums text-slate-900 dark:text-white shrink-0">
              {formatVideoDuration(elapsedMs)}
            </span>

            <span className="w3d-muted text-[11px] text-slate-500 dark:text-slate-400 truncate flex-1">
              Release to send
            </span>

            <div className="flex items-center gap-1.5 shrink-0" data-testid="video-gesture-targets">
              <span
                data-testid="video-swipe-cancel-icon"
                className={`inline-flex items-center gap-1 px-2 py-1 rounded-full text-[11px] font-medium transition-colors ${
                  dragHint === 'cancel'
                    ? 'bg-rose-100 dark:bg-rose-950/80 text-rose-700 dark:text-rose-200 ring-1 ring-rose-300 dark:ring-rose-700'
                    : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
                }`}
              >
                <span aria-hidden="true">←</span>
                <Trash2 className="w-3.5 h-3.5" />
                <span>Cancel</span>
              </span>
              <span
                data-testid="video-swipe-lock-icon"
                className={`inline-flex items-center gap-1 px-2 py-1 rounded-full text-[11px] font-medium transition-colors ${
                  dragHint === 'lock'
                    ? 'bg-blue-100 dark:bg-blue-950/80 text-blue-700 dark:text-blue-200 ring-1 ring-blue-300 dark:ring-blue-700'
                    : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
                }`}
              >
                <span aria-hidden="true">↑</span>
                <Lock className="w-3.5 h-3.5" />
                <span>Lock</span>
              </span>
            </div>
          </div>
        ) : (
          <div
            className="w3d-card min-h-[42px] px-2.5 rounded-full bg-white/90 dark:bg-slate-900/90 backdrop-blur-xl border border-rose-200 dark:border-rose-900/60 shadow-sm flex items-center gap-2"
            data-testid="video-recording-locked-bar"
          >
            <button
              type="button"
              onClick={() => void controller.cancelActiveRecording()}
              aria-label="Cancel video recording"
              data-testid="video-cancel-btn"
              className="w3d-btn-danger-soft w-8 h-8 rounded-full bg-rose-50 dark:bg-rose-950/60 text-rose-600 dark:text-rose-300 hover:bg-rose-100 flex items-center justify-center shrink-0"
            >
              <Trash2 className="w-4 h-4" />
            </button>

            <span className="w-2.5 h-2.5 rounded-full bg-rose-500 animate-pulse shrink-0" aria-hidden="true" />
            <span className="text-xs font-semibold tabular-nums text-slate-900 dark:text-white shrink-0">
              {formatVideoDuration(elapsedMs)}
            </span>

            <span className="w3d-muted text-[11px] font-medium text-slate-500 dark:text-slate-400 truncate flex-1">
              Locked · Video
            </span>

            <button
              type="button"
              onClick={() => void controller.stopLockedRecording()}
              aria-label="Stop video recording"
              data-testid="video-stop-btn"
              className="w3d-btn-secondary w-8 h-8 rounded-full bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100 flex items-center justify-center shrink-0"
              title="Stop and review"
            >
              <Square className="w-3.5 h-3.5 fill-current" />
            </button>

            <button
              type="button"
              onClick={() => void controller.sendLockedRecording()}
              aria-label="Send video message"
              data-testid="video-locked-send-btn"
              className="w3d-btn-primary w-8 h-8 rounded-full bg-blue-600 hover:bg-blue-700 text-white flex items-center justify-center shrink-0"
            >
              <Send className="w-3.5 h-3.5" />
            </button>
          </div>
        )}
      </div>
    );
  }

  if (phase === 'preview' && recording) {
    return (
      <div className="relative flex flex-col">
        <div className="mb-2 flex justify-center">
          <div
            className="w3d-video-live-frame relative w-44 h-44 sm:w-52 sm:h-52 aspect-square rounded-2xl overflow-hidden bg-slate-950 border border-white/75 dark:border-white/15 shadow-lg"
            data-testid="video-review-box"
          >
            {previewObjectUrl ? (
              <video
                ref={reviewVideoRef}
                src={previewObjectUrl}
                playsInline
                onEnded={() => controller.setPreviewPlayingState(false)}
                className="w-full h-full object-cover"
              />
            ) : (
              <div className="w-full h-full flex items-center justify-center text-white/75">
                <Video className="w-7 h-7" />
              </div>
            )}
            <button
              type="button"
              onClick={controller.togglePreviewPlayback}
              aria-label={isPreviewPlaying ? 'Pause video preview' : 'Play video preview'}
              data-testid="video-preview-play-btn"
              className="absolute inset-0 m-auto w-11 h-11 rounded-full bg-slate-950/70 hover:bg-slate-950/85 text-white flex items-center justify-center backdrop-blur-sm transition-transform active:scale-95"
            >
              {isPreviewPlaying ? (
                <Pause className="w-5 h-5 fill-current" />
              ) : (
                <Play className="w-5 h-5 fill-current translate-x-[1px]" />
              )}
            </button>
            <span className="absolute bottom-2 left-2 px-1.5 py-0.5 rounded-lg bg-slate-950/75 text-white text-[11px] font-medium tabular-nums">
              {formatVideoDuration(recording.durationMs)}
            </span>
          </div>
        </div>

        <div
          className="w3d-card min-h-[42px] px-2.5 rounded-full bg-white/90 dark:bg-slate-900/90 backdrop-blur-xl border border-white/80 dark:border-white/10 shadow-sm flex items-center gap-2"
          data-testid="video-preview-bar"
        >
          <button
            type="button"
            onClick={controller.discardRecording}
            aria-label="Discard video recording"
            data-testid="video-discard-btn"
            className="w3d-btn-danger-soft w-8 h-8 rounded-full bg-rose-50 dark:bg-rose-950/60 text-rose-600 dark:text-rose-300 hover:bg-rose-100 flex items-center justify-center shrink-0"
          >
            <Trash2 className="w-4 h-4" />
          </button>

          <Video className="w3d-accent-icon w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
          <span className="text-xs font-medium text-slate-700 dark:text-slate-200 flex-1 truncate">
            Ready to send · {formatVideoDuration(recording.durationMs)}
          </span>

          <button
            type="button"
            onClick={() => void controller.sendOrRetryVideo()}
            aria-label="Send video message"
            data-testid="video-send-btn"
            className="w3d-btn-primary w-8 h-8 rounded-full bg-blue-600 hover:bg-blue-700 text-white flex items-center justify-center shrink-0 shadow-sm"
          >
            <Send className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    );
  }

  if (phase === 'uploading') {
    return (
      <div
        className="w3d-card min-h-[42px] px-3.5 rounded-full bg-white/90 dark:bg-slate-900/90 backdrop-blur-xl border border-blue-200 dark:border-blue-900/60 shadow-sm flex items-center gap-2.5"
        data-testid="video-uploading-bar"
      >
        <Loader2 className="w3d-accent-icon w-4 h-4 animate-spin text-blue-600 dark:text-blue-400 shrink-0" />
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex items-center justify-between text-[11px] font-medium text-slate-700 dark:text-slate-200">
            <span>Sending video message…</span>
            <span className="tabular-nums">{Math.min(100, Math.max(0, Math.round(uploadProgress)))}%</span>
          </div>
          <div className="w-full h-1.5 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
            <div
              className="h-full bg-blue-600 dark:bg-blue-400 transition-all duration-200"
              style={{ width: `${Math.min(100, Math.max(8, uploadProgress))}%` }}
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
        className="w3d-status-danger min-h-[42px] px-2.5 py-1.5 rounded-2xl bg-rose-50/95 dark:bg-rose-950/75 border border-rose-200 dark:border-rose-800 text-xs text-rose-950 dark:text-rose-100 flex items-center gap-2 shadow-sm"
        data-testid="video-upload-failed-bar"
      >
        <button
          type="button"
          onClick={controller.discardRecording}
          aria-label="Discard failed video recording"
          data-testid="video-upload-discard-btn"
          className="w3d-btn-ghost p-1.5 rounded-full hover:bg-black/5 dark:hover:bg-white/10 shrink-0"
        >
          <Trash2 className="w-4 h-4" />
        </button>

        <span className="flex-1 min-w-0 truncate">
          {errorMessage || 'Video upload failed.'}
        </span>

        <button
          type="button"
          onClick={() => void controller.sendOrRetryVideo()}
          data-testid="video-upload-retry-btn"
          className="w3d-btn-primary min-h-[30px] px-2.5 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-[11px] font-semibold inline-flex items-center gap-1 shrink-0"
        >
          <RotateCcw className="w-3 h-3" />
          <span>Retry</span>
        </button>
      </div>
    );
  }

  return null;
};
