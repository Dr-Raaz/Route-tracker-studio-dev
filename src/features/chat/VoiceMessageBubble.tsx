import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, Check, CheckCheck, Loader2, Pause, Play, RotateCcw, Trash2 } from 'lucide-react';
import type { ChatMessage } from '../../services/chat/chatService';
import {
  downsampleWaveform,
  formatVoiceDuration,
  getNextPlaybackRate,
  VoicePlaybackCoordinator,
  type VoicePlaybackRate,
} from '../../services/chat/voiceAudioLogic';

export interface VoiceMessageBubbleProps {
  message: ChatMessage;
  isOwn: boolean;
  formattedTime: string;
  fullTimestampLabel: string;
  coordinator?: VoicePlaybackCoordinator | null;
  resolvePlaybackUrl?: (mediaPath: string, forceRefresh?: boolean) => Promise<string>;
  onRetryUpload?: (messageId: string) => void;
  onDiscardFailedUpload?: (messageId: string) => void;
}

export const VoiceMessageBubble: React.FC<VoiceMessageBubbleProps> = ({
  message,
  isOwn,
  formattedTime,
  fullTimestampLabel,
  coordinator = null,
  resolvePlaybackUrl,
  onRetryUpload,
  onDiscardFailedUpload,
}) => {
  const totalDurationMs = Math.max(0, message.mediaDurationMs ?? 0);
  const waveformBars = useMemo(() => {
    if (message.mediaWaveform && message.mediaWaveform.length > 0) {
      return downsampleWaveform(message.mediaWaveform, 24);
    }
    return downsampleWaveform([], 24);
  }, [message.mediaWaveform]);

  const [isPlaying, setIsPlaying] = useState(false);
  const [isLoadingAudio, setIsLoadingAudio] = useState(false);
  const [playbackError, setPlaybackError] = useState<string | null>(null);
  const [positionMs, setPositionMs] = useState(0);
  const [durationMs, setDurationMs] = useState(totalDurationMs);
  const [playbackRate, setPlaybackRate] = useState<VoicePlaybackRate>(1);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const activeUrlRef = useRef<string | null>(null);
  const refreshedThisAttemptRef = useRef(false);
  const seekBarRef = useRef<HTMLDivElement | null>(null);
  const scrubbingRef = useRef(false);
  const playbackRateRef = useRef<VoicePlaybackRate>(1);
  playbackRateRef.current = playbackRate;

  const stopAudioElement = useCallback(() => {
    const audio = audioRef.current;
    if (audio) {
      try {
        audio.pause();
      } catch {
        // ignore
      }
    }
    setIsPlaying(false);
    setIsLoadingAudio(false);
  }, []);

  useEffect(() => {
    setDurationMs(totalDurationMs);
    setPositionMs(0);
    setPlaybackError(null);
    stopAudioElement();
    if (audioRef.current) {
      audioRef.current.removeAttribute('src');
      try {
        audioRef.current.load();
      } catch {
        // ignore
      }
    }
    activeUrlRef.current = null;
    refreshedThisAttemptRef.current = false;
  }, [message.id, message.mediaPath, totalDurationMs, stopAudioElement]);

  useEffect(() => {
    return () => {
      coordinator?.deactivate(message.id);
      const audio = audioRef.current;
      if (audio) {
        try {
          audio.pause();
          audio.removeAttribute('src');
          audio.load();
        } catch {
          // ignore
        }
        audioRef.current = null;
      }
    };
  }, [coordinator, message.id]);

  const fetchSignedUrl = useCallback(
    async (forceRefresh = false): Promise<string> => {
      const mediaPath = message.mediaPath;
      if (!mediaPath) {
        throw new Error('Voice audio is unavailable.');
      }
      if (!resolvePlaybackUrl) {
        throw new Error('Audio playback service is unavailable.');
      }
      return resolvePlaybackUrl(mediaPath, forceRefresh);
    },
    [message.mediaPath, resolvePlaybackUrl]
  );

  const ensureAudioElement = useCallback((): HTMLAudioElement => {
    if (audioRef.current) return audioRef.current;
    const audio = new Audio();
    audio.preload = 'metadata';

    audio.addEventListener('loadedmetadata', () => {
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        setDurationMs(Math.round(audio.duration * 1000));
      }
    });

    audio.addEventListener('timeupdate', () => {
      if (!scrubbingRef.current && Number.isFinite(audio.currentTime)) {
        setPositionMs(Math.round(audio.currentTime * 1000));
      }
    });

    audio.addEventListener('playing', () => {
      setIsLoadingAudio(false);
      setIsPlaying(true);
      setPlaybackError(null);
    });

    audio.addEventListener('pause', () => {
      setIsPlaying(false);
      coordinator?.deactivate(message.id);
    });

    audio.addEventListener('ended', () => {
      setIsPlaying(false);
      setPositionMs(0);
      audio.currentTime = 0;
      coordinator?.deactivate(message.id);
    });

    audio.addEventListener('error', () => {
      if (!refreshedThisAttemptRef.current && message.mediaPath) {
        refreshedThisAttemptRef.current = true;
        setIsLoadingAudio(true);
        void fetchSignedUrl(true)
          .then((freshUrl) => {
            activeUrlRef.current = freshUrl;
            audio.src = freshUrl;
            audio.playbackRate = playbackRateRef.current;
            return audio.play();
          })
          .catch(() => {
            setIsPlaying(false);
            setIsLoadingAudio(false);
            setPlaybackError('Playback failed');
            coordinator?.deactivate(message.id);
          });
        return;
      }
      setIsPlaying(false);
      setIsLoadingAudio(false);
      setPlaybackError('Playback failed');
      coordinator?.deactivate(message.id);
    });

    audioRef.current = audio;
    return audio;
  }, [coordinator, fetchSignedUrl, message.id, message.mediaPath]);

  const startPlayback = useCallback(
    async (forceRefresh = false) => {
      if (isLoadingAudio) return;
      setPlaybackError(null);
      setIsLoadingAudio(true);
      refreshedThisAttemptRef.current = forceRefresh;

      try {
        const audio = ensureAudioElement();
        if (forceRefresh || !activeUrlRef.current || !audio.src) {
          const url = await fetchSignedUrl(forceRefresh);
          activeUrlRef.current = url;
          audio.src = url;
        }
        audio.playbackRate = playbackRateRef.current;
        if (positionMs > 0 && durationMs > 0 && positionMs < durationMs - 150) {
          audio.currentTime = positionMs / 1000;
        }
        coordinator?.activate(message.id, () => {
          stopAudioElement();
        });
        await audio.play();
      } catch {
        setIsPlaying(false);
        setIsLoadingAudio(false);
        setPlaybackError('Playback failed');
        coordinator?.deactivate(message.id);
      }
    },
    [
      coordinator,
      durationMs,
      ensureAudioElement,
      fetchSignedUrl,
      isLoadingAudio,
      message.id,
      positionMs,
      stopAudioElement,
    ]
  );

  const handleTogglePlay = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (isPlaying) {
      stopAudioElement();
      coordinator?.deactivate(message.id);
      return;
    }
    void startPlayback(false);
  };

  const handleRetry = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    void startPlayback(true);
  };

  const handleToggleSpeed = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    const next = getNextPlaybackRate(playbackRate);
    setPlaybackRate(next);
    if (audioRef.current) {
      audioRef.current.playbackRate = next;
    }
  };

  const effectiveDurationMs = Math.max(durationMs, 1);
  const progressRatio = Math.max(0, Math.min(1, positionMs / effectiveDurationMs));

  const updateSeekFromClientX = (clientX: number) => {
    const bar = seekBarRef.current;
    if (!bar) return;
    const rect = bar.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const nextMs = Math.round(ratio * effectiveDurationMs);
    setPositionMs(nextMs);
    if (audioRef.current && Number.isFinite(audioRef.current.duration) && audioRef.current.duration > 0) {
      audioRef.current.currentTime = nextMs / 1000;
    }
  };

  const handleSeekKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    let nextMs: number | null = null;
    if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
      nextMs = Math.min(effectiveDurationMs, positionMs + 5000);
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
      nextMs = Math.max(0, positionMs - 5000);
    } else if (event.key === 'Home') {
      nextMs = 0;
    } else if (event.key === 'End') {
      nextMs = effectiveDurationMs;
    }
    if (nextMs === null) return;
    event.preventDefault();
    event.stopPropagation();
    setPositionMs(nextMs);
    if (audioRef.current && Number.isFinite(audioRef.current.duration) && audioRef.current.duration > 0) {
      audioRef.current.currentTime = nextMs / 1000;
    }
  };

  const activeBarsCount = Math.round(progressRatio * waveformBars.length);
  const uploadStatus = message.localUploadStatus;
  const uploadProgressPct = Math.max(0, Math.min(100, Math.round(message.localUploadProgress ?? 0)));

  if (uploadStatus === 'uploading' || uploadStatus === 'sending') {
    const uploadBarsCount = Math.round((uploadProgressPct / 100) * waveformBars.length);
    return (
      <div
        className="w3d-voice-bubble min-w-[218px] max-w-[280px] sm:min-w-[244px] sm:max-w-[310px] select-none"
        data-testid={`voice-message-bubble-${message.id}`}
        data-upload-status={uploadStatus}
      >
        <div className="flex items-center gap-2.5">
          <div
            aria-label={uploadStatus === 'sending' ? 'Sending voice message' : 'Uploading voice message'}
            data-testid="voice-upload-spinner"
            className={`w3d-voice-play-btn w-9 h-9 rounded-full flex items-center justify-center shrink-0 ${
              isOwn
                ? 'bg-white/20 text-white'
                : 'bg-blue-600/80 text-white'
            }`}
          >
            <Loader2 className="w-4 h-4 animate-spin" />
          </div>

          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="w3d-voice-waveform relative h-7 flex items-center gap-[2px]" aria-hidden="true">
              {waveformBars.map((level, index) => {
                const isFilled = index < uploadBarsCount;
                const heightPct = Math.round(24 + level * 76);
                return (
                  <span
                    key={index}
                    style={{ height: `${heightPct}%` }}
                    className={`w3d-voice-bar flex-1 min-w-[2px] rounded-full transition-opacity ${
                      isFilled
                        ? isOwn
                          ? 'w3d-voice-bar-active-own bg-white opacity-95'
                          : 'w3d-voice-bar-active-peer bg-blue-600 dark:bg-blue-400 opacity-95'
                        : isOwn
                          ? 'w3d-voice-bar-idle-own bg-white/40 opacity-50'
                          : 'w3d-voice-bar-idle-peer bg-slate-400/50 dark:bg-slate-500/55 opacity-50'
                    }`}
                  />
                );
              })}
            </div>

            <div className="h-1 w-full rounded-full bg-black/20 overflow-hidden" aria-hidden="true">
              <div
                className="h-full rounded-full bg-white/90 transition-[width] duration-150"
                style={{ width: `${Math.max(8, uploadProgressPct)}%` }}
              />
            </div>

            <div className="flex items-center justify-between gap-2 text-[11px] leading-none">
              <span
                className={isOwn ? 'text-white/90 font-medium tabular-nums' : 'w3d-muted text-slate-600 dark:text-slate-300 font-medium tabular-nums'}
                data-testid="voice-upload-status"
              >
                {uploadStatus === 'sending' ? 'Sending…' : `Uploading ${uploadProgressPct}%`}
              </span>
              <span className={isOwn ? 'text-white/80 tabular-nums' : 'w3d-muted text-slate-500 tabular-nums'}>
                {formatVoiceDuration(effectiveDurationMs)}
              </span>
            </div>
          </div>
        </div>

        <div className="mt-1 flex items-center justify-end gap-1 whitespace-nowrap text-[10px] leading-none">
          <time
            dateTime={message.createdAt}
            title={fullTimestampLabel}
            className={isOwn ? 'w3d-canvas-muted text-white/70' : 'w3d-muted text-slate-400 dark:text-slate-500'}
          >
            {formattedTime}
          </time>
        </div>
      </div>
    );
  }

  if (uploadStatus === 'failed') {
    return (
      <div
        className="w3d-voice-bubble min-w-[218px] max-w-[280px] sm:min-w-[244px] sm:max-w-[310px] select-none"
        data-testid={`voice-message-bubble-${message.id}`}
        data-upload-status="failed"
      >
        <div className="flex items-center gap-2.5">
          <div
            aria-hidden="true"
            className="w3d-voice-play-btn w-9 h-9 rounded-full bg-black/25 text-white flex items-center justify-center shrink-0"
          >
            <AlertCircle className="w-4 h-4" />
          </div>

          <div className="min-w-0 flex-1 space-y-1">
            <p className="text-xs font-semibold leading-tight">
              Voice message not sent
            </p>
            <p
              className="text-[11px] leading-snug opacity-90 line-clamp-2"
              data-testid="voice-upload-error"
            >
              {message.localUploadError || 'Upload failed. Tap Retry to try again.'}
            </p>
          </div>
        </div>

        <div className="mt-2 flex items-center justify-between gap-2">
          <span className={isOwn ? 'text-[11px] text-white/80 tabular-nums' : 'w3d-muted text-[11px] text-slate-500 tabular-nums'}>
            {formatVoiceDuration(effectiveDurationMs)}
          </span>
          <div className="flex items-center gap-1.5">
            {onDiscardFailedUpload && (
              <button
                type="button"
                onPointerDown={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation();
                  onDiscardFailedUpload(message.id);
                }}
                aria-label="Remove failed voice message"
                data-testid="voice-bubble-discard-btn"
                className="px-2 py-1 rounded-lg bg-black/20 hover:bg-black/30 text-[11px] font-medium inline-flex items-center gap-1 transition-colors"
              >
                <Trash2 className="w-3 h-3" />
                <span>Remove</span>
              </button>
            )}
            {onRetryUpload && (
              <button
                type="button"
                onPointerDown={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation();
                  onRetryUpload(message.id);
                }}
                aria-label="Retry voice upload"
                data-testid="voice-bubble-retry-btn"
                className="px-2.5 py-1 rounded-lg bg-black/30 hover:bg-black/45 text-[11px] font-semibold inline-flex items-center gap-1 transition-colors"
              >
                <RotateCcw className="w-3 h-3" />
                <span>Retry</span>
              </button>
            )}
          </div>
        </div>

        <div className="mt-1 flex items-center justify-end gap-1 whitespace-nowrap text-[10px] leading-none">
          <time
            dateTime={message.createdAt}
            title={fullTimestampLabel}
            className={isOwn ? 'w3d-canvas-muted text-white/70' : 'w3d-muted text-slate-400 dark:text-slate-500'}
          >
            {formattedTime}
          </time>
        </div>
      </div>
    );
  }

  return (
    <div
      className="w3d-voice-bubble min-w-[218px] max-w-[280px] sm:min-w-[244px] sm:max-w-[310px] select-none"
      data-testid={`voice-message-bubble-${message.id}`}
    >
      <div className="flex items-center gap-2.5">
        <button
          type="button"
          onPointerDown={(event) => event.stopPropagation()}
          onClick={playbackError ? handleRetry : handleTogglePlay}
          aria-label={
            playbackError
              ? 'Retry voice playback'
              : isPlaying
                ? 'Pause voice message'
                : 'Play voice message'
          }
          data-testid={playbackError ? 'voice-retry-btn' : 'voice-play-btn'}
          className={`w3d-voice-play-btn w-9 h-9 rounded-full flex items-center justify-center shrink-0 transition-transform active:scale-95 ${
            isOwn
              ? 'bg-white/20 hover:bg-white/30 text-white'
              : 'bg-blue-600 hover:bg-blue-700 text-white dark:bg-blue-500 dark:hover:bg-blue-400'
          }`}
        >
          {isLoadingAudio ? (
            <Loader2 className="w-4 h-4 animate-spin" />
          ) : playbackError ? (
            <RotateCcw className="w-4 h-4" />
          ) : isPlaying ? (
            <Pause className="w-4 h-4 fill-current" />
          ) : (
            <Play className="w-4 h-4 fill-current translate-x-[1px]" />
          )}
        </button>

        <div className="min-w-0 flex-1 space-y-1.5">
          <div
            ref={seekBarRef}
            role="slider"
            tabIndex={0}
            aria-label="Seek voice message"
            aria-valuemin={0}
            aria-valuemax={Math.round(effectiveDurationMs / 1000)}
            aria-valuenow={Math.round(positionMs / 1000)}
            data-testid="voice-seek-bar"
            onPointerDown={(event) => {
              event.stopPropagation();
              scrubbingRef.current = true;
              event.currentTarget.setPointerCapture?.(event.pointerId);
              updateSeekFromClientX(event.clientX);
            }}
            onPointerMove={(event) => {
              if (!scrubbingRef.current) return;
              event.stopPropagation();
              updateSeekFromClientX(event.clientX);
            }}
            onPointerUp={(event) => {
              if (!scrubbingRef.current) return;
              event.stopPropagation();
              scrubbingRef.current = false;
              updateSeekFromClientX(event.clientX);
            }}
            onPointerCancel={() => {
              scrubbingRef.current = false;
            }}
            onKeyDown={handleSeekKeyDown}
            className="w3d-voice-waveform relative h-7 flex items-center gap-[2px] cursor-pointer touch-none focus:outline-none"
          >
            {waveformBars.map((level, index) => {
              const isFilled = index < activeBarsCount || (isPlaying && index === activeBarsCount);
              const heightPct = Math.round(24 + level * 76);
              return (
                <span
                  key={index}
                  aria-hidden="true"
                  style={{ height: `${heightPct}%` }}
                  className={`w3d-voice-bar flex-1 min-w-[2px] rounded-full transition-opacity ${
                    isFilled
                      ? isOwn
                        ? 'w3d-voice-bar-active-own bg-white opacity-100'
                        : 'w3d-voice-bar-active-peer bg-blue-600 dark:bg-blue-400 opacity-100'
                      : isOwn
                        ? 'w3d-voice-bar-idle-own bg-white/40 opacity-60'
                        : 'w3d-voice-bar-idle-peer bg-slate-400/50 dark:bg-slate-500/55 opacity-60'
                  }`}
                />
              );
            })}
          </div>

          <div className="flex items-center justify-between gap-2 text-[11px] leading-none">
            <span
              className={`tabular-nums font-medium ${
                playbackError
                  ? isOwn
                    ? 'text-rose-100'
                    : 'text-rose-600 dark:text-rose-300'
                  : isOwn
                    ? 'text-white/85'
                    : 'w3d-muted text-slate-600 dark:text-slate-300'
              }`}
              data-testid="voice-duration-label"
            >
              {playbackError
                ? 'Tap retry'
                : isPlaying || positionMs > 0
                  ? `${formatVoiceDuration(positionMs)} / ${formatVoiceDuration(effectiveDurationMs)}`
                  : formatVoiceDuration(effectiveDurationMs)}
            </span>

            <button
              type="button"
              onPointerDown={(event) => event.stopPropagation()}
              onClick={handleToggleSpeed}
              aria-label={`Playback speed ${playbackRate}x`}
              data-testid="voice-speed-btn"
              className={`w3d-voice-speed-btn px-1.5 py-0.5 rounded-full text-[10px] font-semibold tabular-nums transition-colors ${
                isOwn
                  ? 'bg-white/20 hover:bg-white/30 text-white'
                  : 'bg-slate-200/90 hover:bg-slate-300 dark:bg-slate-700/80 dark:hover:bg-slate-600 text-slate-700 dark:text-slate-200'
              }`}
            >
              {playbackRate}x
            </button>
          </div>
        </div>
      </div>

      <div className="mt-1 flex items-center justify-end gap-1 whitespace-nowrap text-[10px] leading-none">
        <time
          dateTime={message.createdAt}
          title={fullTimestampLabel}
          className={isOwn ? 'w3d-canvas-muted text-white/70' : 'w3d-muted text-slate-400 dark:text-slate-500'}
        >
          {formattedTime}
        </time>
        {isOwn && message.deliveryState && (
          <span
            className={`inline-flex items-center ${message.deliveryState === 'read' ? 'w3d-accent-on-canvas text-blue-200' : 'text-white/70'}`}
            data-testid={`message-receipt-${message.id}`}
            aria-label={message.deliveryState === 'read' ? 'Read' : message.deliveryState === 'delivered' ? 'Delivered' : 'Sent'}
            title={message.deliveryState === 'read' ? 'Read' : message.deliveryState === 'delivered' ? 'Delivered' : 'Sent'}
          >
            {message.deliveryState === 'sent' ? <Check className="w-3 h-3" /> : <CheckCheck className="w-3 h-3" />}
          </span>
        )}
      </div>
    </div>
  );
};
