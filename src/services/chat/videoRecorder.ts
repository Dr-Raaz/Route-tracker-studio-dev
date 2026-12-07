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
  hasMicrophone?: boolean;
  cameraGranted?: boolean;
  microphoneGranted?: boolean;
  modifyAudioSettingsGranted?: boolean;
  code?: string;
  message?: string;
}

export type VideoCaptureFailureCode =
  | 'ANDROID_PERMISSION_DENIED'
  | 'WEBVIEW_PERMISSION_DENIED'
  | 'CAMERA_UNAVAILABLE'
  | 'MICROPHONE_UNAVAILABLE'
  | 'DEVICE_BUSY'
  | 'RECORDING_INTERRUPTED'
  | 'VIDEO_UNSUPPORTED'
  | 'RECORDER_INIT_FAILED'
  | 'VIDEO_STREAM_ERROR'
  | 'RECORDING_CLOSED'
  | 'STOP_TIMEOUT'
  | 'INVALID_VIDEO_RECORDING'
  | 'INVALID_VIDEO_HEADER'
  | 'VIDEO_RECORD_ERROR';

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

export function classifyAndroidPermissionFailure(result: VideoPermissionResult): {
  code: VideoCaptureFailureCode;
  state: VideoPermissionState;
  message: string;
} {
  if (result.hasCamera === false) {
    return {
      code: 'CAMERA_UNAVAILABLE',
      state: 'unsupported',
      message: 'No usable camera was found on this device.',
    };
  }
  if (result.hasMicrophone === false) {
    return {
      code: 'MICROPHONE_UNAVAILABLE',
      state: 'unsupported',
      message: 'No usable microphone was found on this device.',
    };
  }
  if (result.state === 'unsupported') {
    return {
      code: 'VIDEO_UNSUPPORTED',
      state: 'unsupported',
      message: 'Camera and microphone hardware are unavailable on this device.',
    };
  }

  const missingCamera = result.cameraGranted === false;
  const missingMic = result.microphoneGranted === false;
  const targetLabel =
    missingCamera && !missingMic
      ? 'Camera'
      : !missingCamera && missingMic
        ? 'Microphone'
        : 'Camera and microphone';

  if (result.state === 'permanently_denied') {
    return {
      code: 'ANDROID_PERMISSION_DENIED',
      state: 'permanently_denied',
      message: `${targetLabel} access is turned off in Android settings. Open App Settings to enable it.`,
    };
  }

  return {
    code: 'ANDROID_PERMISSION_DENIED',
    state: 'denied',
    message: `${targetLabel} permission was denied on Android. Allow access to record video messages.`,
  };
}

export function classifyVideoCaptureFailure(params: {
  isAndroidNative: boolean;
  androidPermissionsGranted?: boolean;
  hasCamera?: boolean;
  hasMicrophone?: boolean;
  availableVideoInputs?: number;
  availableAudioInputs?: number;
  error?: unknown;
}): {
  code: VideoCaptureFailureCode;
  message: string;
  permissionState?: VideoPermissionState;
} {
  const errName =
    params.error && typeof params.error === 'object' && 'name' in params.error
      ? String((params.error as { name?: unknown }).name ?? '')
      : '';
  const errMessage =
    params.error instanceof Error
      ? params.error.message
      : params.error && typeof params.error === 'object' && 'message' in params.error
        ? String((params.error as { message?: unknown }).message ?? '')
        : '';

  if (errName === 'NotAllowedError' || errName === 'PermissionDeniedError') {
    if (params.isAndroidNative) {
      if (params.androidPermissionsGranted) {
        return {
          code: 'WEBVIEW_PERMISSION_DENIED',
          permissionState: 'denied',
          message:
            'Android WebView blocked camera or microphone access. Reopen ChaTrack or update Android System WebView and try again.',
        };
      }
      return {
        code: 'ANDROID_PERMISSION_DENIED',
        permissionState: 'denied',
        message: 'Camera and microphone permission is required in Android to record video messages.',
      };
    }
    return {
      code: 'WEBVIEW_PERMISSION_DENIED',
      permissionState: 'denied',
      message: 'Camera and microphone access was blocked by your browser or WebView. Allow access and try again.',
    };
  }

  if (errName === 'NotFoundError' || errName === 'DevicesNotFoundError') {
    if (
      params.hasMicrophone === false ||
      params.availableAudioInputs === 0 ||
      (/audio|microphone|mic/i.test(errMessage) && !/camera|video/i.test(errMessage))
    ) {
      return {
        code: 'MICROPHONE_UNAVAILABLE',
        permissionState: 'unsupported',
        message: 'Microphone is unavailable on this device. Connect or enable a microphone to record video messages.',
      };
    }
    if (params.hasCamera === false || params.availableVideoInputs === 0) {
      return {
        code: 'CAMERA_UNAVAILABLE',
        permissionState: 'unsupported',
        message: 'No camera was found on this device.',
      };
    }
    return {
      code: 'CAMERA_UNAVAILABLE',
      permissionState: 'unsupported',
      message: 'Camera or microphone device could not be found.',
    };
  }

  if (errName === 'NotReadableError' || errName === 'TrackStartError') {
    if (/audio|microphone|mic/i.test(errMessage) && !/camera|video/i.test(errMessage)) {
      return {
        code: 'MICROPHONE_UNAVAILABLE',
        message: 'Your microphone is currently unavailable or in use by another app.',
      };
    }
    return {
      code: 'DEVICE_BUSY',
      message: 'Your camera is currently unavailable or in use by another app.',
    };
  }

  if (errName === 'AbortError') {
    return {
      code: 'RECORDING_INTERRUPTED',
      message: 'Camera or microphone initialization was interrupted.',
    };
  }

  return {
    code: 'VIDEO_STREAM_ERROR',
    message: errMessage || 'Unable to access camera and microphone.',
  };
}

async function detectAvailableMediaInputCounts(): Promise<{
  availableVideoInputs?: number;
  availableAudioInputs?: number;
}> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) {
    return {};
  }
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return {
      availableVideoInputs: devices.filter((d) => d.kind === 'videoinput').length,
      availableAudioInputs: devices.filter((d) => d.kind === 'audioinput').length,
    };
  } catch {
    return {};
  }
}

async function acquireCameraAndMicStream(
  facingMode: VideoFacingMode,
  context: {
    androidNative: boolean;
    androidPermissionsGranted: boolean;
    hasCamera?: boolean;
    hasMicrophone?: boolean;
  }
): Promise<MediaStream> {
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
      if (
        errName === 'NotAllowedError' ||
        errName === 'PermissionDeniedError' ||
        errName === 'NotFoundError' ||
        errName === 'DevicesNotFoundError' ||
        errName === 'NotReadableError' ||
        errName === 'TrackStartError' ||
        errName === 'AbortError'
      ) {
        const counts =
          errName === 'NotFoundError' || errName === 'DevicesNotFoundError'
            ? await detectAvailableMediaInputCounts()
            : {};
        const classified = classifyVideoCaptureFailure({
          isAndroidNative: context.androidNative,
          androidPermissionsGranted: context.androidPermissionsGranted,
          hasCamera: context.hasCamera,
          hasMicrophone: context.hasMicrophone,
          ...counts,
          error: err,
        });
        throw new VideoCaptureError(classified.message, classified.code, classified.permissionState);
      }
    }
  }

  const classified = classifyVideoCaptureFailure({
    isAndroidNative: context.androidNative,
    androidPermissionsGranted: context.androidPermissionsGranted,
    hasCamera: context.hasCamera,
    hasMicrophone: context.hasMicrophone,
    error: lastError,
  });
  throw new VideoCaptureError(classified.message, classified.code, classified.permissionState);
}

async function acquireCameraOnlyStream(
  facingMode: VideoFacingMode,
  context: {
    androidNative: boolean;
    androidPermissionsGranted: boolean;
    hasCamera?: boolean;
  }
): Promise<MediaStream> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
    throw new VideoCaptureError('Camera switching is unavailable on this device.', 'VIDEO_UNSUPPORTED', 'unsupported');
  }

  // Require the requested lens. An ideal facingMode can silently return the
  // same camera, which makes the switch control appear to work while it does not.
  const attempts: MediaStreamConstraints[] = [
    { video: { facingMode: { exact: facingMode }, width: { ideal: 720 }, height: { ideal: 720 } }, audio: false },
  ];
  let lastError: unknown = null;
  for (const constraints of attempts) {
    try {
      const next = await navigator.mediaDevices.getUserMedia(constraints);
      if (next.getVideoTracks().length > 0) return next;
      stopMediaStreamTracks(next);
      throw new VideoCaptureError('The selected camera did not provide a video track.', 'CAMERA_UNAVAILABLE');
    } catch (error) {
      lastError = error;
      const name = error && typeof error === 'object' && 'name' in error
        ? String((error as { name?: unknown }).name ?? '')
        : '';
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError' ||
          name === 'NotFoundError' || name === 'DevicesNotFoundError' ||
          name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') {
        break;
      }
    }
  }
  const classified = classifyVideoCaptureFailure({
    isAndroidNative: context.androidNative,
    androidPermissionsGranted: context.androidPermissionsGranted,
    hasCamera: context.hasCamera,
    hasMicrophone: true,
    error: lastError,
  });
  throw new VideoCaptureError(classified.message, classified.code, classified.permissionState);
}


export async function ensureVideoCapturePermission(): Promise<VideoPermissionResult> {
  if (isAndroidNative()) {
    try {
      const current = await WaylineVideo.checkPermission();
      if (current.state === 'unsupported' || !current.hasCamera || current.hasMicrophone === false) {
        const classified = classifyAndroidPermissionFailure(current);
        return {
          ...current,
          granted: false,
          state: classified.state,
          code: classified.code,
          message: classified.message,
        };
      }
      if (current.granted) return current;
      const requested = await WaylineVideo.requestPermission();
      if (requested.granted) return requested;
      const classified = classifyAndroidPermissionFailure(requested);
      return {
        ...requested,
        granted: false,
        state: classified.state,
        code: classified.code,
        message: classified.message,
      };
    } catch {
      return {
        granted: false,
        state: 'denied',
        hasCamera: false,
        hasFrontCamera: false,
        hasRearCamera: false,
        code: 'ANDROID_PERMISSION_DENIED',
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
      code: 'VIDEO_UNSUPPORTED',
      message: 'Camera video recording is unavailable in this browser.',
    };
  }

  return {
    granted: true,
    state: 'prompt',
    hasCamera: true,
    hasFrontCamera: true,
    hasRearCamera: false,
    hasMicrophone: true,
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
  const androidNative = isAndroidNative();
  const perm = await ensureVideoCapturePermission();
  if (!perm.granted) {
    throw new VideoCaptureError(
      perm.message ?? 'Camera and microphone permission is required.',
      perm.code ?? (perm.state === 'unsupported' ? 'VIDEO_UNSUPPORTED' : androidNative ? 'ANDROID_PERMISSION_DENIED' : 'WEBVIEW_PERMISSION_DENIED'),
      perm.state
    );
  }

  let facingMode: VideoFacingMode = initialFacingMode;
  const stream = await acquireCameraAndMicStream(facingMode, {
    androidNative,
    androidPermissionsGranted: androidNative && perm.granted,
    hasCamera: perm.hasCamera,
    hasMicrophone: perm.hasMicrophone,
  });
  let cameraStream = stream;
  const cameraVideo = document.createElement('video');
  cameraVideo.muted = true;
  cameraVideo.playsInline = true;
  cameraVideo.autoplay = true;
  cameraVideo.srcObject = cameraStream;
  try {
    await cameraVideo.play();
  } catch {
    // The muted inline preview can be started by the attached preview element.
  }

  const canvas = document.createElement('canvas');
  canvas.width = 720;
  canvas.height = 720;
  const canvasContext = canvas.getContext('2d');
  if (!canvasContext || typeof canvas.captureStream !== 'function') {
    stopMediaStreamTracks(stream);
    cameraVideo.pause();
    cameraVideo.srcObject = null;
    throw new VideoCaptureError('Stable camera switching is not supported on this device.', 'VIDEO_UNSUPPORTED', 'unsupported');
  }
  const canvasStream = canvas.captureStream(30);
  const recordingStream = new MediaStream([
    ...canvasStream.getVideoTracks(),
    ...stream.getAudioTracks(),
  ]);
  let drawFrameId: number | null = null;
  const drawCameraFrame = () => {
    if (cameraVideo.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
      const sourceWidth = cameraVideo.videoWidth || 1;
      const sourceHeight = cameraVideo.videoHeight || 1;
      const scale = Math.max(canvas.width / sourceWidth, canvas.height / sourceHeight);
      const drawWidth = sourceWidth * scale;
      const drawHeight = sourceHeight * scale;
      const offsetX = (canvas.width - drawWidth) / 2;
      const offsetY = (canvas.height - drawHeight) / 2;
      canvasContext.drawImage(cameraVideo, offsetX, offsetY, drawWidth, drawHeight);
    }
    drawFrameId = window.requestAnimationFrame(drawCameraFrame);
  };
  drawFrameId = window.requestAnimationFrame(drawCameraFrame);
  const cleanupCaptureResources = () => {
    if (drawFrameId !== null) {
      window.cancelAnimationFrame(drawFrameId);
      drawFrameId = null;
    }
    stopMediaStreamTracks(cameraStream);
    stopMediaStreamTracks(stream);
    stopMediaStreamTracks(canvasStream);
    cameraVideo.pause();
    cameraVideo.srcObject = null;
  };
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
  callbacks.onPreviewStreamChange?.(cameraStream, facingMode);

  if (typeof MediaRecorder === 'undefined') {
    cleanupCaptureResources();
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
      ? new MediaRecorder(recordingStream, {
          mimeType: preferredMime,
          videoBitsPerSecond: 1_200_000,
          audioBitsPerSecond: 96_000,
        })
      : new MediaRecorder(recordingStream);
  } catch {
    cleanupCaptureResources();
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
    cleanupCaptureResources();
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

  const handleSourceTrackEnded = () => {
    if (!closed && !finalized) {
      interruptAndAbort('Camera or microphone stream ended unexpectedly.');
    }
  };
  const attachSourceTrackHandlers = (source: MediaStream) => {
    for (const track of source.getTracks()) {
      track.onended = handleSourceTrackEnded;
    }
  };
  attachSourceTrackHandlers(stream);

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
      if (closed || finalized) return facingMode;
      const previousFacing = facingMode;
      const nextFacing: VideoFacingMode = previousFacing === 'user' ? 'environment' : 'user';
      const previousCameraStream = cameraStream;

      // Release the active camera first. Some Android devices/WebViews cannot open
      // the second physical camera while the first one still owns the camera device.
      for (const track of previousCameraStream.getVideoTracks()) {
        track.onended = null;
        try { track.stop(); } catch { /* ignore camera release failures */ }
      }

      try {
        const nextStream = await acquireCameraOnlyStream(nextFacing, {
          androidNative,
          androidPermissionsGranted: androidNative && perm.granted,
          hasCamera: perm.hasCamera,
        });
        cameraStream = nextStream;
        cameraVideo.srcObject = nextStream;
        await cameraVideo.play();
        attachSourceTrackHandlers(nextStream);
        facingMode = nextFacing;
        callbacks.onPreviewStreamChange?.(nextStream, facingMode);
        return facingMode;
      } catch (switchError) {
        // Restore the previous camera if the requested facing mode is unavailable.
        try {
          const restoredStream = await acquireCameraOnlyStream(previousFacing, {
            androidNative,
            androidPermissionsGranted: androidNative && perm.granted,
            hasCamera: perm.hasCamera,
          });
          cameraStream = restoredStream;
          cameraVideo.srcObject = restoredStream;
          await cameraVideo.play();
          attachSourceTrackHandlers(restoredStream);
          callbacks.onPreviewStreamChange?.(restoredStream, previousFacing);
        } catch {
          interruptAndAbort('Camera switching failed and the previous camera could not be restored.');
        }
        throw switchError;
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
