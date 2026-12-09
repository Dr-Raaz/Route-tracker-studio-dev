import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircle,
  Check,
  CheckCheck,
  Loader2,
  Maximize2,
  Pause,
  Play,
  RotateCcw,
  Trash2,
  Video,
  X,
} from 'lucide-react';
import type { ChatMessage } from '../../services/chat/chatService';
import type { VoicePlaybackCoordinator } from '../../services/chat/voiceAudioLogic';
import { formatVideoDuration } from '../../services/chat/videoMediaLogic';
import { useAndroidBackHandler } from '../../utils/androidBackNavigation';

export interface VideoMessageBubbleProps {
  message: ChatMessage;
  isOwn: boolean;
  formattedTime: string;
  fullTimestampLabel: string;
  coordinator?: VoicePlaybackCoordinator | null;
  resolvePlaybackUrl?: (mediaPath: string, forceRefresh?: boolean) => Promise<string>;
  onRetryUpload?: (messageId: string) => void;
  onDiscardFailedUpload?: (messageId: string) => void;
}

export const VideoMessageBubble: React.FC<VideoMessageBubbleProps> = ({
  message,
  isOwn,
  formattedTime,
  fullTimestampLabel,
  coordinator = null,
  resolvePlaybackUrl,
  onRetryUpload,
  onDiscardFailedUpload,
}) => {
  const initialDurationMs = Math.max(0, message.mediaDurationMs ?? 0);

  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [isLoadingVideo, setIsLoadingVideo] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [playbackError, setPlaybackError] = useState<string | null>(null);
  const [positionMs, setPositionMs] = useState(0);
  const [durationMs, setDurationMs] = useState(initialDurationMs);
  const [isExpanded, setIsExpanded] = useState(false);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const inlineVideoRef = useRef<HTMLVideoElement | null>(null);
  const expandedVideoRef = useRef<HTMLVideoElement | null>(null);
  const refreshedThisAttemptRef = useRef(false);

  const stopInlinePlayback = useCallback(() => {
    const video = inlineVideoRef.current;
    if (video) {
      try {
        video.pause();
      } catch {
        // ignore
      }
    }
    setIsPlaying(false);
    setIsLoadingVideo(false);
  }, []);

  useEffect(() => {
    setDurationMs(initialDurationMs);
    setPositionMs(0);
    setPlaybackError(null);
    setIsExpanded(false);
    setVideoUrl(null);
    stopInlinePlayback();
    refreshedThisAttemptRef.current = false;
  }, [initialDurationMs, message.id, message.mediaPath, stopInlinePlayback]);

  useEffect(() => {
    return () => {
      coordinator?.deactivate(message.id);
      const video = inlineVideoRef.current;
      if (video) {
        try {
          video.pause();
          video.removeAttribute('src');
          video.load();
        } catch {
          // ignore
        }
      }
    };
  }, [coordinator, message.id]);

  const ensurePlaybackUrl = useCallback(
    async (forceRefresh = false): Promise<string> => {
      const mediaPath = message.mediaPath;
      if (!mediaPath) {
        throw new Error('Video message media is unavailable.');
      }
      if (!resolvePlaybackUrl) {
        throw new Error('Video playback service is unavailable.');
      }
      const resolved = await resolvePlaybackUrl(mediaPath, forceRefresh);
      setVideoUrl(resolved);
      return resolved;
    },
    [message.mediaPath, resolvePlaybackUrl]
  );

  // Lazy-fetch signed URL once bubble enters viewport so the square thumbnail shows the actual video frame
  useEffect(() => {
    if (message.localUploadStatus || !message.mediaPath || !resolvePlaybackUrl || videoUrl) return;
    if (typeof IntersectionObserver === 'undefined') return;
    const node = containerRef.current;
    if (!node) return;

    let cancelled = false;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          observer.disconnect();
          void ensurePlaybackUrl(false)
            .catch(() => undefined);
        }
      },
      { rootMargin: '140px' }
    );
    observer.observe(node);
    return () => {
      if (!cancelled) {
        cancelled = true;
        observer.disconnect();
      }
    };
  }, [ensurePlaybackUrl, message.localUploadStatus, message.mediaPath, resolvePlaybackUrl, videoUrl]);

  useEffect(() => {
    if (!isExpanded) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsExpanded(false);
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [isExpanded]);

  const startInlinePlayback = useCallback(
    async (forceRefresh = false) => {
      if (isLoadingVideo) return;
      setPlaybackError(null);
      setIsLoadingVideo(true);
      refreshedThisAttemptRef.current = forceRefresh;

      try {
        const url =
          !forceRefresh && videoUrl ? videoUrl : await ensurePlaybackUrl(forceRefresh);

        const video = inlineVideoRef.current;
        if (!video) {
          setIsLoadingVideo(false);
          return;
        }
        if (video.src !== url) {
          video.src = url;
        }
        coordinator?.activate(message.id, () => {
          stopInlinePlayback();
        });
        await video.play();
      } catch {
        setIsPlaying(false);
        setIsLoadingVideo(false);
        setPlaybackError('Playback failed');
        coordinator?.deactivate(message.id);
      }
    },
    [
      coordinator,
      ensurePlaybackUrl,
      isLoadingVideo,
      message.id,
      stopInlinePlayback,
      videoUrl,
    ]
  );

  const handleTogglePlay = (event: React.MouseEvent) => {
    event.stopPropagation();
    if (isPlaying) {
      stopInlinePlayback();
      coordinator?.deactivate(message.id);
      return;
    }
    void startInlinePlayback(false);
  };

  const handleRetry = (event: React.MouseEvent) => {
    event.stopPropagation();
    void startInlinePlayback(true);
  };

  const handleOpenExpanded = async (event: React.MouseEvent) => {
    event.stopPropagation();
    stopInlinePlayback();
    coordinator?.activate(`${message.id}:expanded`, () => {
      if (expandedVideoRef.current) {
        try {
          expandedVideoRef.current.pause();
        } catch {
          // ignore
        }
      }
      setIsExpanded(false);
    });
    setIsExpanded(true);
    if (!videoUrl && message.mediaPath && resolvePlaybackUrl) {
      try {
        await ensurePlaybackUrl(false);
      } catch {
        setPlaybackError('Playback failed');
      }
    }
  };

  const handleCloseExpanded = () => {
    if (expandedVideoRef.current) {
      try {
        expandedVideoRef.current.pause();
      } catch {
        // ignore
      }
    }
    coordinator?.deactivate(`${message.id}:expanded`);
    setIsExpanded(false);
  };

  useAndroidBackHandler(() => {
    if (!isExpanded) return false;
    handleCloseExpanded();
    return true;
  }, isExpanded, 300);

  const effectiveDurationMs = Math.max(durationMs, 1);
  const uploadStatus = message.localUploadStatus;
  const uploadProgressPct = Math.max(0, Math.min(100, Math.round(message.localUploadProgress ?? 0)));
  const isOptimisticUpload =
    uploadStatus === 'uploading' || uploadStatus === 'sending' || uploadStatus === 'failed';

  return (
    <div
      ref={containerRef}
      className="w3d-video-bubble select-none"
      data-testid={`video-message-bubble-${message.id}`}
      data-upload-status={uploadStatus ?? undefined}
    >
      {/* Square 1:1 rounded-square viewport (never circular) */}
      <div
        className={`w3d-video-frame relative w-[216px] sm:w-[244px] aspect-square rounded-2xl overflow-hidden bg-slate-950 ${
          isOptimisticUpload ? '' : 'cursor-pointer group'
        }`}
        data-testid={`video-square-frame-${message.id}`}
        onClick={isOptimisticUpload ? undefined : playbackError ? handleRetry : handleTogglePlay}
      >
        {isOptimisticUpload && message.localPreviewUrl ? (
          <video
            src={message.localPreviewUrl}
            muted
            playsInline
            preload="metadata"
            data-testid={`video-local-preview-${message.id}`}
            className="w-full h-full object-cover"
          />
        ) : !isOptimisticUpload && videoUrl ? (
          <video
            ref={inlineVideoRef}
            src={videoUrl}
            preload="metadata"
            playsInline
            className="w-full h-full object-cover"
            data-testid={`video-inline-player-${message.id}`}
            onLoadedMetadata={(event) => {
              const vid = event.currentTarget;
              if (Number.isFinite(vid.duration) && vid.duration > 0) {
                setDurationMs(Math.round(vid.duration * 1000));
              }
            }}
            onTimeUpdate={(event) => {
              const vid = event.currentTarget;
              if (Number.isFinite(vid.currentTime)) {
                setPositionMs(Math.round(vid.currentTime * 1000));
              }
            }}
            onPlaying={() => {
              setIsLoadingVideo(false);
              setIsPlaying(true);
              setPlaybackError(null);
            }}
            onPause={() => {
              setIsPlaying(false);
              coordinator?.deactivate(message.id);
            }}
            onEnded={() => {
              setIsPlaying(false);
              setPositionMs(0);
              if (inlineVideoRef.current) {
                inlineVideoRef.current.currentTime = 0;
              }
              coordinator?.deactivate(message.id);
            }}
            onError={() => {
              if (!refreshedThisAttemptRef.current && message.mediaPath && resolvePlaybackUrl) {
                refreshedThisAttemptRef.current = true;
                void ensurePlaybackUrl(true).catch(() => {
                  setIsPlaying(false);
                  setIsLoadingVideo(false);
                  setPlaybackError('Playback failed');
                  coordinator?.deactivate(message.id);
                });
                return;
              }
              setIsPlaying(false);
              setIsLoadingVideo(false);
              setPlaybackError('Playback failed');
              coordinator?.deactivate(message.id);
            }}
          />
        ) : (
          <div className="w-full h-full flex flex-col items-center justify-center gap-1.5 bg-gradient-to-br from-slate-800 to-slate-950 text-white/75">
            <Video className="w-7 h-7 opacity-80" aria-hidden="true" />
            <span className="text-[11px] font-medium">Video message</span>
          </div>
        )}

        {(uploadStatus === 'uploading' || uploadStatus === 'sending') ? (
          <div
            className="absolute inset-0 z-10 bg-slate-950/55 flex flex-col justify-between p-2.5 text-white"
            data-testid="video-upload-overlay"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="px-2 py-0.5 rounded-lg bg-slate-950/75 text-[11px] font-medium tabular-nums">
                {formatVideoDuration(effectiveDurationMs)}
              </span>
              <span
                className="px-2 py-0.5 rounded-lg bg-slate-950/75 text-[11px] font-semibold tabular-nums"
                data-testid="video-upload-status"
              >
                {uploadStatus === 'sending' ? 'Sending…' : `${uploadProgressPct}%`}
              </span>
            </div>

            <div className="m-auto w-12 h-12 rounded-2xl bg-slate-950/75 flex items-center justify-center">
              <Loader2 className="w-5 h-5 animate-spin text-white" />
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between text-[11px] font-medium">
                <span>{uploadStatus === 'sending' ? 'Finalizing…' : 'Uploading video…'}</span>
              </div>
              <div className="h-1.5 w-full rounded-full bg-white/25 overflow-hidden">
                <div
                  className="h-full rounded-full bg-white transition-[width] duration-150"
                  style={{ width: `${Math.max(8, uploadProgressPct)}%` }}
                />
              </div>
            </div>
          </div>
        ) : uploadStatus === 'failed' ? (
          <div
            className="absolute inset-0 z-10 bg-slate-950/75 flex flex-col justify-between p-2.5 text-white"
            data-testid="video-upload-failed-overlay"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="px-2 py-0.5 rounded-lg bg-slate-950/80 text-[11px] font-medium tabular-nums">
                {formatVideoDuration(effectiveDurationMs)}
              </span>
              {onDiscardFailedUpload && (
                <button
                  type="button"
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation();
                    onDiscardFailedUpload(message.id);
                  }}
                  aria-label="Remove failed video message"
                  data-testid="video-bubble-discard-btn"
                  className="w3d-video-overlay-btn w-8 h-8 rounded-xl bg-black/55 hover:bg-black/75 text-white flex items-center justify-center transition-colors"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            <div className="my-auto flex flex-col items-center text-center gap-2 px-2">
              <AlertCircle className="w-6 h-6 text-rose-300" aria-hidden="true" />
              <p
                className="text-[11px] leading-snug text-white/95 line-clamp-2"
                data-testid="video-upload-error"
              >
                {message.localUploadError || 'Video upload failed.'}
              </p>
              {onRetryUpload && (
                <button
                  type="button"
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation();
                    onRetryUpload(message.id);
                  }}
                  aria-label="Retry video upload"
                  data-testid="video-bubble-retry-btn"
                  className="w3d-video-play-btn px-3 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 transition-colors shadow-sm"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>Retry</span>
                </button>
              )}
            </div>

            <div className="text-[10px] text-white/75 text-center">
              Tap Retry to send again
            </div>
          </div>
        ) : (
          <>
            {/* Top-right expand button for viewing full uncropped original aspect ratio */}
            <button
              type="button"
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => void handleOpenExpanded(event)}
              aria-label="Expand video"
              data-testid={`video-expand-btn-${message.id}`}
              className="w3d-video-overlay-btn absolute top-2 right-2 z-10 w-8 h-8 rounded-xl bg-slate-950/65 hover:bg-slate-950/85 text-white flex items-center justify-center backdrop-blur-sm transition-colors"
            >
              <Maximize2 className="w-3.5 h-3.5" />
            </button>

            {/* Centered Play / Pause / Retry overlay */}
            <button
              type="button"
              onPointerDown={(event) => event.stopPropagation()}
              onClick={playbackError ? handleRetry : handleTogglePlay}
              aria-label={
                playbackError
                  ? 'Retry video playback'
                  : isPlaying
                    ? 'Pause video message'
                    : 'Play video message'
              }
              data-testid={playbackError ? 'video-retry-btn' : 'video-play-btn'}
              className={`w3d-video-play-btn absolute inset-0 m-auto z-10 w-12 h-12 rounded-2xl bg-slate-950/65 hover:bg-slate-950/85 text-white flex items-center justify-center backdrop-blur-sm transition-all active:scale-95 ${
                isPlaying && !isLoadingVideo && !playbackError
                  ? 'opacity-0 group-hover:opacity-100 focus:opacity-100'
                  : 'opacity-100'
              }`}
            >
              {isLoadingVideo ? (
                <Loader2 className="w-5 h-5 animate-spin" />
              ) : playbackError ? (
                <RotateCcw className="w-5 h-5" />
              ) : isPlaying ? (
                <Pause className="w-5 h-5 fill-current" />
              ) : (
                <Play className="w-5 h-5 fill-current translate-x-[1px]" />
              )}
            </button>

            {/* Bottom-left duration badge */}
            <span
              className="absolute bottom-2 left-2 z-10 px-2 py-0.5 rounded-lg bg-slate-950/70 text-white text-[11px] font-medium tabular-nums backdrop-blur-sm"
              data-testid="video-duration-badge"
            >
              {playbackError
                ? 'Tap retry'
                : isPlaying || positionMs > 0
                  ? `${formatVideoDuration(positionMs)} / ${formatVideoDuration(effectiveDurationMs)}`
                  : formatVideoDuration(effectiveDurationMs)}
            </span>
          </>
        )}
      </div>

      {/* Footer timestamp & delivery receipt cleanly separated below frame */}
      <div className="mt-1.5 flex items-center justify-end gap-1 whitespace-nowrap text-[10px] leading-none">
        <time
          dateTime={message.createdAt}
          title={fullTimestampLabel}
          className={isOwn ? 'w3d-canvas-muted text-white/75' : 'w3d-muted text-slate-400 dark:text-slate-500'}
        >
          {formattedTime}
        </time>
        {isOwn && !isOptimisticUpload && message.deliveryState && (
          <span
            className={`inline-flex items-center ${message.deliveryState === 'read' ? 'w3d-accent-on-canvas text-blue-200' : 'text-white/75'}`}
            data-testid={`message-receipt-${message.id}`}
            aria-label={
              message.deliveryState === 'read'
                ? 'Read'
                : message.deliveryState === 'delivered'
                  ? 'Delivered'
                  : 'Sent'
            }
            title={
              message.deliveryState === 'read'
                ? 'Read'
                : message.deliveryState === 'delivered'
                  ? 'Delivered'
                  : 'Sent'
            }
          >
            {message.deliveryState === 'sent' ? (
              <Check className="w-3 h-3" />
            ) : (
              <CheckCheck className="w-3 h-3" />
            )}
          </span>
        )}
      </div>

      {/* Expanded full original aspect-ratio viewer modal */}
      {isExpanded &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Expanded video message"
            data-testid={`video-expanded-modal-${message.id}`}
            onClick={(event) => {
              if (event.target === event.currentTarget) handleCloseExpanded();
            }}
            className="w3d-modal-backdrop fixed inset-0 z-[200] bg-slate-950/90 backdrop-blur-md flex flex-col items-center justify-center p-4"
          >
            <div className="w-full max-w-2xl flex items-center justify-between gap-3 mb-3 text-white">
              <span className="text-xs font-medium text-white/80">{fullTimestampLabel}</span>
              <button
                type="button"
                onClick={handleCloseExpanded}
                aria-label="Close expanded video"
                data-testid={`video-expanded-close-${message.id}`}
                className="w-9 h-9 rounded-full bg-white/15 hover:bg-white/25 text-white flex items-center justify-center transition-colors"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="w-full max-w-2xl max-h-[82dvh] min-h-[240px] flex items-center justify-center rounded-2xl overflow-hidden bg-black">
              {videoUrl ? (
                <video
                  ref={expandedVideoRef}
                  src={videoUrl}
                  controls
                  autoPlay
                  playsInline
                  data-testid={`video-expanded-player-${message.id}`}
                  className="w-full max-h-[82dvh] object-contain"
                />
              ) : (
                <div className="py-20 flex flex-col items-center gap-2 text-white/80">
                  <Loader2 className="w-6 h-6 animate-spin" />
                  <span className="text-xs">Loading video…</span>
                </div>
              )}
            </div>
          </div>,
          document.body
        )}
    </div>
  );
};
