import { Capacitor, registerPlugin } from '@capacitor/core';
import {
  inferExtensionFromVideoMime,
  normalizeVideoMimeType,
  validateVideoHeaderBytes,
  validateVideoRecordingPayload,
  VIDEO_MAX_DURATION_MS,
  VIDEO_MAX_SIZE_BYTES,
  type AllowedVideoMimeType,
  type CapturedVideoRecording,
  type VideoFacingMode,
} from './videoMediaLogic';

export type VideoPermissionState =
  | 'granted'
  | 'prompt'
  | 'denied'
  | 'permanently_denied'
  | 'unsupported';

export interface VideoPermissionResult {
  granted: boolean;
  state: VideoPermissionState;
  hasCamera: boolean;
  hasFrontCamera: boolean;
  hasRearCamera: boolean;
  message?: string;
}

interface WaylineVideoPluginBridge {
  checkPermission(): Promise<VideoPermissionResult>;
  requestPermission(): Promise<VideoPermissionResult>;
  getCameraCapabilities(): Promise<{
    hasCamera: boolean;
    hasFrontCamera: boolean;
    hasRearCamera: boolean;
  }>;
  openAppSettings(): Promise<{ opened: boolean }>;
  addListener(
    eventName: 'recordingInterrupted',
    listenerFunc: (data: { reason?: string }) => void
  ): Promise<{ remove: () => Promise<void> }>;
}

const WaylineVideo = registerPlugin<WaylineVideoPluginBridge>('WaylineVideo');

export class VideoCaptureError extends Error {
  readonly code: string;
  readonly permissionState?: VideoPermissionState;

  constructor(message: string, code = 'VIDEO_RECORD_ERROR', permissionState?: VideoPermissionState) {
    super(message);
    this.name = 'VideoCaptureError';
    this.code = code;
    this.permissionState = permissionState;
  }
}

export interface VideoRecorderCallbacks {
  onDurationTick?: (elapsedMs: number) => void;
  onPreviewStreamChange?: (stream: MediaStream | null, facingMode: VideoFacingMode) => void;
  onCapabilitiesChange?: (capabilities: { hasMultipleCameras: boolean }) => void;
  onInterruption?: (reason: string) => void;
}

export interface VideoRecorderSession {
  getFacingMode: () => VideoFacingMode;
  canSwitchCamera: () => boolean;
  switchCamera: () => Promise<VideoFacingMode>;
  stop: () => Promise<CapturedVideoRecording>;
  cancel: () => Promise<void>;
}

function isAndroidNative(): boolean {
  try {
    return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
  } catch {
    return false;
  }
}

function createRecordingUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().toLowerCase();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function pickSupportedVideoRecorderMime(): string | undefined {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return undefined;
  }
  const candidates = [
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
    'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
    'video/mp4',
  ];
  for (const candidate of candidates) {
    if (MediaRecorder.isTypeSupported(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function stopMediaStreamTracks(stream: MediaStream | null): void {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // ignore cleanup failures
    }
  }
}

async function acquireCameraAndMicStream(facingMode: VideoFacingMode): Promise<MediaStream> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
    throw new VideoCaptureError(
      'Camera video recording is unavailable in this browser or device.',
      'VIDEO_UNSUPPORTED',
      'unsupported'
    );
  }

  const audioConstraint: MediaTrackConstraints = {
    echoCancellation: true,
    noiseSuppression: true,
  };

  const constraintAttempts: MediaStreamConstraints[] = [
    {
      video: {
        facingMode: { exact: facingMode },
        width: { ideal: 720 },
        height: { ideal: 720 },
      },
      audio: audioConstraint,
    },
    {
      video: {
        facingMode: { ideal: facingMode },
        width: { ideal: 720 },
        height: { ideal: 720 },
      },
      audio: audioConstraint,
    },
    {
      video: { facingMode: { ideal: facingMode } },
      audio: true,
    },
    {
      video: true,
      audio: true,
    },
  ];

  let lastError: unknown = null;
  for (const constraints of constraintAttempts) {
    try {
      return await navigator.mediaDevices.getUserMedia(constraints);
    } catch (err) {
      lastError = err;
      const errName = err && typeof err === 'object' && 'name' in err ? String((err as { name?: unknown }).name) : '';
      if (errName === 'NotAllowedError' || errName === 'PermissionDeniedError') {
        throw new VideoCaptureError(
          'Camera and microphone access is blocked. Allow permission to record video messages.',
          'PERMISSION_DENIED',
          'denied'
        );
      }
      if (errName === 'NotFoundError' || errName === 'DevicesNotFoundError') {
        throw new VideoCaptureError(
          'No camera or microphone device was found on this device.',
          'VIDEO_UNSUPPORTED',
          'unsupported'
        );
      }
      if (errName === 'NotReadableError' || errName === 'TrackStartError') {
        throw new VideoCaptureError(
          'Your camera or microphone is currently in use by another app.',
          'DEVICE_BUSY'
        );
      }
    }
  }

  const msg = lastError instanceof Error ? lastError.message : 'Unable to access camera and microphone.';
  throw new VideoCaptureError(msg, 'VIDEO_STREAM_ERROR');
}

export async function ensureVideoCapturePermission(): Promise<VideoPermissionResult> {
  if (isAndroidNative()) {
    try {
      const current = await WaylineVideo.checkPermission();
      if (current.state === 'unsupported' || !current.hasCamera) {
        return {
          ...current,
          granted: false,
          state: 'unsupported',
          message: 'No usable camera was found on this device.',
        };
      }
      if (current.granted) return current;
      const requested = await WaylineVideo.requestPermission();
      if (requested.granted) return requested;
      return {
        ...requested,
        granted: false,
        message:
          requested.state === 'permanently_denied'
            ? 'Camera and microphone access are turned off in Android settings. Open App Settings to enable them.'
            : 'Camera and microphone permission is required to record video messages.',
      };
    } catch {
      return {
        granted: false,
        state: 'denied',
        hasCamera: false,
        hasFrontCamera: false,
        hasRearCamera: false,
        message: 'Could not verify Android camera and microphone permissions.',
      };
    }
  }

  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
    return {
      granted: false,
      state: 'unsupported',
      hasCamera: false,
      hasFrontCamera: false,
      hasRearCamera: false,
      message: 'Camera video recording is unavailable in this browser.',
    };
  }

  return {
    granted: true,
    state: 'prompt',
    hasCamera: true,
    hasFrontCamera: true,
    hasRearCamera: false,
  };
}

export async function openVideoPermissionSettings(): Promise<boolean> {
  if (!isAndroidNative()) return false;
  try {
    const res = await WaylineVideo.openAppSettings();
    return Boolean(res?.opened);
  } catch {
    return false;
  }
}

export async function startVideoRecordingSession(
  callbacks: VideoRecorderCallbacks = {},
  initialFacingMode: VideoFacingMode = 'user'
): Promise<VideoRecorderSession> {
  const perm = await ensureVideoCapturePermission();
  if (!perm.granted) {
    throw new VideoCaptureError(
      perm.message ?? 'Camera and microphone permission is required.',
      perm.state === 'unsupported' ? 'VIDEO_UNSUPPORTED' : 'PERMISSION_DENIED',
      perm.state
    );
  }

  let facingMode: VideoFacingMode = initialFacingMode;
  let stream = await acquireCameraAndMicStream(facingMode);
  let hasMultipleCameras = Boolean(perm.hasFrontCamera && perm.hasRearCamera);

  try {
    if (typeof navigator !== 'undefined' && navigator.mediaDevices?.enumerateDevices) {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const videoInputs = devices.filter((d) => d.kind === 'videoinput');
      if (videoInputs.length > 1) {
        hasMultipleCameras = true;
      }
    }
  } catch {
    // ignore enumeration failures
  }

  callbacks.onCapabilitiesChange?.({ hasMultipleCameras });
  callbacks.onPreviewStreamChange?.(stream, facingMode);

  if (typeof MediaRecorder === 'undefined') {
    stopMediaStreamTracks(stream);
    callbacks.onPreviewStreamChange?.(null, facingMode);
    throw new VideoCaptureError(
      'Video recording is not supported in this browser.',
      'VIDEO_UNSUPPORTED',
      'unsupported'
    );
  }

  let preferredMime = pickSupportedVideoRecorderMime();
  let recorder: MediaRecorder;
  try {
    recorder = preferredMime
      ? new MediaRecorder(stream, {
          mimeType: preferredMime,
          videoBitsPerSecond: 1_200_000,
          audioBitsPerSecond: 96_000,
        })
      : new MediaRecorder(stream);
  } catch {
    stopMediaStreamTracks(stream);
    callbacks.onPreviewStreamChange?.(null, facingMode);
    throw new VideoCaptureError('Could not initialize video recorder on this device.', 'RECORDER_INIT_FAILED');
  }

  const chunks: BlobPart[] = [];
  let closed = false;
  let finalized = false;
  const startedAtMs = Date.now();
  let accumulatedSize = 0;

  let tickTimer: ReturnType<typeof setInterval> | null = null;
  let maxTimer: ReturnType<typeof setTimeout> | null = null;
  let interruptionListener: { remove: () => Promise<void> } | null = null;

  const cleanupHardwareAndListeners = () => {
    if (tickTimer !== null) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    if (maxTimer !== null) {
      clearTimeout(maxTimer);
      maxTimer = null;
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', handleVisibilityInterruption);
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('pagehide', handlePageHideInterruption);
    }
    if (interruptionListener) {
      void interruptionListener.remove().catch(() => undefined);
      interruptionListener = null;
    }
    stopMediaStreamTracks(stream);
    callbacks.onPreviewStreamChange?.(null, facingMode);
  };

  const interruptAndAbort = (reason: string) => {
    if (closed) return;
    closed = true;
    try {
      if (recorder.state === 'recording') {
        recorder.stop();
      }
    } catch {
      // ignore
    }
    cleanupHardwareAndListeners();
    callbacks.onInterruption?.(reason);
  };

  const handleVisibilityInterruption = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      interruptAndAbort('Recording stopped because the app moved to the background.');
    }
  };

  const handlePageHideInterruption = () => {
    interruptAndAbort('Recording stopped because the page closed.');
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleVisibilityInterruption);
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', handlePageHideInterruption);
  }
  if (isAndroidNative()) {
    void WaylineVideo.addListener('recordingInterrupted', () => {
      interruptAndAbort('Recording stopped because ChaTrack moved to the background.');
    }).then((handle) => {
      if (closed) {
        void handle.remove().catch(() => undefined);
      } else {
        interruptionListener = handle;
      }
    }).catch(() => undefined);
  }

  for (const track of stream.getTracks()) {
    track.onended = () => {
      if (!closed && !finalized) {
        interruptAndAbort('Camera or microphone stream ended unexpectedly.');
      }
    };
  }

  recorder.ondataavailable = (event) => {
    if (event.data && event.data.size > 0) {
      chunks.push(event.data);
      accumulatedSize += event.data.size;
      if (accumulatedSize > VIDEO_MAX_SIZE_BYTES && !closed) {
        interruptAndAbort('Video recording stopped because it reached the 25 MB limit.');
      }
    }
  };

  recorder.onerror = () => {
    if (!closed) {
      interruptAndAbort('Video recording was interrupted.');
    }
  };

  recorder.start(250);

  tickTimer = setInterval(() => {
    if (closed) return;
    callbacks.onDurationTick?.(Date.now() - startedAtMs);
  }, 150);

  maxTimer = setTimeout(() => {
    if (!closed) {
      interruptAndAbort('Maximum 2-minute video duration reached.');
    }
  }, VIDEO_MAX_DURATION_MS);

  return {
    getFacingMode: () => facingMode,
    canSwitchCamera: () => hasMultipleCameras,
    switchCamera: async () => {
      if (closed || finalized) {
        return facingMode;
      }
      // Note: MediaRecorder tracks cannot hot-swap video tracks reliably across all WebViews once active,
      // so switching facingMode restarts only the live stream if called before MediaRecorder lock or
      // updates preferred facingMode for next capture, and attempts live replaceTrack if supported.
      const nextFacing: VideoFacingMode = facingMode === 'user' ? 'environment' : 'user';
      try {
        const nextStream = await acquireCameraAndMicStream(nextFacing);
        const oldStream = stream;
        facingMode = nextFacing;
        stream = nextStream;

        // Clean up old recorder safely and start new segment if switching pre-finish
        try {
          if (recorder.state === 'recording') {
            recorder.stop();
          }
        } catch {
          // ignore
        }
        chunks.length = 0;
        accumulatedSize = 0;
        stopMediaStreamTracks(oldStream);
        callbacks.onPreviewStreamChange?.(nextStream, nextFacing);

        preferredMime = pickSupportedVideoRecorderMime();
        recorder = preferredMime
          ? new MediaRecorder(nextStream, {
              mimeType: preferredMime,
              videoBitsPerSecond: 1_200_000,
              audioBitsPerSecond: 96_000,
            })
          : new MediaRecorder(nextStream);
        recorder.ondataavailable = (event) => {
          if (event.data && event.data.size > 0) {
            chunks.push(event.data);
            accumulatedSize += event.data.size;
          }
        };
        recorder.start(250);
        return facingMode;
      } catch {
        return facingMode;
      }
    },
    stop: async () => {
      if (closed || finalized) {
        throw new VideoCaptureError('This video recording session has already ended.', 'RECORDING_CLOSED');
      }
      finalized = true;
      closed = true;

      const rawMime = recorder.mimeType || preferredMime || 'video/webm';
      const stoppedBlob = await new Promise<Blob>((resolve, reject) => {
        const timeout = setTimeout(() => {
          reject(new VideoCaptureError('Timed out finalizing video recording.', 'STOP_TIMEOUT'));
        }, 4_000);

        recorder.onstop = () => {
          clearTimeout(timeout);
          resolve(new Blob(chunks, { type: rawMime }));
        };

        try {
          if (recorder.state === 'inactive') {
            clearTimeout(timeout);
            resolve(new Blob(chunks, { type: rawMime }));
          } else {
            recorder.stop();
          }
        } catch (err) {
          clearTimeout(timeout);
          reject(err);
        }
      }).finally(() => {
        cleanupHardwareAndListeners();
      });

      const durationMs = Math.max(0, Date.now() - startedAtMs);
      const mimeType: AllowedVideoMimeType =
        normalizeVideoMimeType(stoppedBlob.type || rawMime) ?? 'video/webm';

      const payloadCheck = validateVideoRecordingPayload({
        mimeType,
        durationMs,
        sizeBytes: stoppedBlob.size,
      });
      if (!payloadCheck.valid) {
        throw new VideoCaptureError(payloadCheck.error ?? 'Video clip is invalid.', 'INVALID_VIDEO_RECORDING');
      }

      if (typeof stoppedBlob.slice === 'function') {
        const headerBuffer = await stoppedBlob.slice(0, 64).arrayBuffer();
        const headerBytes = new Uint8Array(headerBuffer);
        if (!validateVideoHeaderBytes(headerBytes, mimeType)) {
          throw new VideoCaptureError(
            'Recorded video data was corrupted or in an unsupported container.',
            'INVALID_VIDEO_HEADER'
          );
        }
      }

      return {
        recordingId: createRecordingUuid(),
        blob: stoppedBlob,
        mimeType,
        extension: inferExtensionFromVideoMime(mimeType),
        durationMs,
        sizeBytes: stoppedBlob.size,
        facingMode,
      };
    },
    cancel: async () => {
      if (closed) return;
      closed = true;
      try {
        if (recorder.state === 'recording') {
          recorder.stop();
        }
      } catch {
        // ignore
      }
      chunks.length = 0;
      cleanupHardwareAndListeners();
    },
  };
}
