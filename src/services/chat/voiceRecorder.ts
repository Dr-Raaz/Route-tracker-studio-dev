import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import {
  downsampleWaveform,
  extensionFromAudioMimeType,
  generateVoiceClientId,
  normalizeAllowedAudioMimeType,
  validateCapturedVoiceRecording,
  VOICE_MAX_DURATION_MS,
  VOICE_WAVEFORM_BARS,
  type CapturedVoiceRecording,
} from './voiceAudioLogic';

export type MicPermissionState = 'granted' | 'prompt' | 'denied' | 'permanently_denied' | 'unsupported';

interface WaylineVoicePlugin {
  checkPermission(): Promise<{ state: MicPermissionState }>;
  requestPermission(): Promise<{ granted: boolean; state: MicPermissionState }>;
  openAppSettings(): Promise<{ opened: boolean }>;
  startRecording(): Promise<{ recordingId: string; mimeType: string }>;
  stopRecording(): Promise<{
    recordingId: string;
    mimeType: string;
    extension: string;
    durationMs: number;
    sizeBytes: number;
    base64Data: string;
    waveform?: number[];
  }>;
  cancelRecording(): Promise<{ cancelled: boolean }>;
  addListener(
    eventName: 'recordingMeter',
    listenerFunc: (data: { level: number; elapsedMs: number }) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'recordingInterrupted',
    listenerFunc: (data: {
      reason: string;
      hasAudio: boolean;
      recording?: {
        recordingId: string;
        mimeType: string;
        extension: string;
        durationMs: number;
        sizeBytes: number;
        base64Data: string;
        waveform?: number[];
      };
    }) => void
  ): Promise<PluginListenerHandle>;
}

const WaylineVoice = registerPlugin<WaylineVoicePlugin>('WaylineVoice');

function isAndroidNative(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
}

function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function selectSupportedWebMimeType(): string | undefined {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return undefined;
  }
  const candidates = [
    'audio/mp4;codecs=mp4a.40.2',
    'audio/mp4',
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/ogg;codecs=opus',
  ];
  return candidates.find((candidate) => MediaRecorder.isTypeSupported(candidate));
}

async function readBlobHeaderBytes(blob: Blob): Promise<Uint8Array> {
  const slice = blob.slice(0, 16);
  const buffer = await slice.arrayBuffer();
  return new Uint8Array(buffer);
}

export interface VoiceRecorderCallbacks {
  onMeter?: (level: number, elapsedMs: number) => void;
  onInterrupted?: (reason: string, recording: CapturedVoiceRecording | null) => void;
}

export interface ActiveVoiceRecorderSession {
  stop: () => Promise<CapturedVoiceRecording>;
  cancel: () => Promise<void>;
}

let activeSessionCount = 0;

export async function checkVoiceMicPermission(): Promise<MicPermissionState> {
  if (isAndroidNative()) {
    try {
      const result = await WaylineVoice.checkPermission();
      return result.state;
    } catch {
      return 'unsupported';
    }
  }
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    return 'unsupported';
  }
  if (typeof navigator.permissions?.query === 'function') {
    try {
      const status = await navigator.permissions.query({ name: 'microphone' as PermissionName });
      if (status.state === 'granted') return 'granted';
      if (status.state === 'denied') return 'permanently_denied';
      return 'prompt';
    } catch {
      return 'prompt';
    }
  }
  return 'prompt';
}

export async function openVoicePermissionSettings(): Promise<boolean> {
  if (!isAndroidNative()) return false;
  try {
    const result = await WaylineVoice.openAppSettings();
    return Boolean(result.opened);
  } catch {
    return false;
  }
}

export async function startVoiceRecordingSession(
  callbacks: VoiceRecorderCallbacks = {}
): Promise<ActiveVoiceRecorderSession> {
  if (activeSessionCount > 0) {
    throw new Error('A voice recording is already active.');
  }

  if (isAndroidNative()) {
    return startNativeAndroidRecording(callbacks);
  }
  return startWebVoiceRecording(callbacks);
}

async function startNativeAndroidRecording(
  callbacks: VoiceRecorderCallbacks
): Promise<ActiveVoiceRecorderSession> {
  const permBefore = await checkVoiceMicPermission();
  if (permBefore === 'permanently_denied') {
    throw Object.assign(new Error('Microphone permission is permanently denied. Enable it in App Settings.'), {
      permissionState: 'permanently_denied' as MicPermissionState,
    });
  }
  if (permBefore !== 'granted') {
    const requested = await WaylineVoice.requestPermission();
    if (!requested.granted) {
      const msg = requested.state === 'permanently_denied'
        ? 'Microphone permission is blocked. Enable Microphone access in Android App Settings.'
        : 'Microphone permission was denied. Allow access to record a voice message.';
      throw Object.assign(new Error(msg), {
        permissionState: requested.state,
      });
    }
  }

  activeSessionCount += 1;
  let cleanedUp = false;
  let meterHandle: PluginListenerHandle | null = null;
  let interruptHandle: PluginListenerHandle | null = null;

  const cleanupListeners = async () => {
    if (cleanedUp) return;
    cleanedUp = true;
    activeSessionCount = Math.max(0, activeSessionCount - 1);
    await meterHandle?.remove().catch(() => undefined);
    await interruptHandle?.remove().catch(() => undefined);
    meterHandle = null;
    interruptHandle = null;
  };

  try {
    meterHandle = await WaylineVoice.addListener('recordingMeter', (data) => {
      callbacks.onMeter?.(data.level, data.elapsedMs);
    });
    interruptHandle = await WaylineVoice.addListener('recordingInterrupted', async (data) => {
      await cleanupListeners();
      if (data.hasAudio && data.recording) {
        try {
          const recording = await decodeNativeRecordingPayload(data.recording);
          callbacks.onInterrupted?.(data.reason, recording);
          return;
        } catch {
          // Fall through to null recording
        }
      }
      callbacks.onInterrupted?.(data.reason, null);
    });

    await WaylineVoice.startRecording();
  } catch (error) {
    await cleanupListeners();
    throw error;
  }

  return {
    stop: async () => {
      try {
        const payload = await WaylineVoice.stopRecording();
        return await decodeNativeRecordingPayload(payload);
      } finally {
        await cleanupListeners();
      }
    },
    cancel: async () => {
      try {
        await WaylineVoice.cancelRecording().catch(() => undefined);
      } finally {
        await cleanupListeners();
      }
    },
  };
}

async function decodeNativeRecordingPayload(payload: {
  recordingId: string;
  mimeType: string;
  durationMs: number;
  sizeBytes: number;
  base64Data: string;
  waveform?: number[];
}): Promise<CapturedVoiceRecording> {
  const bytes = base64ToUint8Array(payload.base64Data);
  const mimeType = normalizeAllowedAudioMimeType(payload.mimeType) ?? 'audio/mp4';
  const extension = extensionFromAudioMimeType(mimeType) ?? 'm4a';
  const validation = validateCapturedVoiceRecording({
    mimeType,
    durationMs: payload.durationMs,
    sizeBytes: bytes.byteLength,
    headerBytes: bytes.subarray(0, 16),
  });
  if (!validation.valid) {
    throw new Error(validation.error ?? 'Voice recording was invalid.');
  }
  const blob = new Blob([bytes.buffer as ArrayBuffer], { type: mimeType });
  return {
    recordingId: payload.recordingId,
    blob,
    mimeType,
    extension,
    durationMs: Math.round(payload.durationMs),
    sizeBytes: blob.size,
    waveform: downsampleWaveform(payload.waveform ?? [], VOICE_WAVEFORM_BARS),
  };
}

async function startWebVoiceRecording(
  callbacks: VoiceRecorderCallbacks
): Promise<ActiveVoiceRecorderSession> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    throw Object.assign(new Error('Voice recording is not supported on this browser or device.'), {
      permissionState: 'unsupported' as MicPermissionState,
    });
  }

  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
  } catch (err) {
    const domName = err instanceof Error ? err.name : '';
    if (domName === 'NotAllowedError' || domName === 'PermissionDeniedError') {
      throw Object.assign(
        new Error('Microphone permission was denied. Allow microphone access in your browser settings.'),
        { permissionState: 'permanently_denied' as MicPermissionState }
      );
    }
    if (domName === 'NotFoundError' || domName === 'DevicesNotFoundError') {
      throw new Error('No microphone was found on this device.');
    }
    throw new Error('Could not access the microphone. Check permissions and try again.');
  }

  const chosenMime = selectSupportedWebMimeType();
  let recorder: MediaRecorder;
  try {
    recorder = chosenMime ? new MediaRecorder(stream, { mimeType: chosenMime }) : new MediaRecorder(stream);
  } catch {
    stream.getTracks().forEach((track) => track.stop());
    throw new Error('Unable to initialize audio recorder on this device.');
  }

  activeSessionCount += 1;
  const recordingId = generateVoiceClientId();
  const chunks: BlobPart[] = [];
  const waveformSamples: number[] = [];
  const startedAt = Date.now();
  let settled = false;
  let cancelled = false;
  let meterTimer: number | null = null;
  let maxDurationTimer: number | null = null;
  let audioCtx: AudioContext | null = null;
  let analyser: AnalyserNode | null = null;
  let sourceNode: MediaStreamAudioSourceNode | null = null;

  try {
    const AudioContextCtor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (AudioContextCtor) {
      audioCtx = new AudioContextCtor();
      sourceNode = audioCtx.createMediaStreamSource(stream);
      analyser = audioCtx.createAnalyser();
      analyser.fftSize = 256;
      sourceNode.connect(analyser);
    }
  } catch {
    // Non-fatal: fallback waveform will still be generated
  }

  const cleanupResources = () => {
    if (settled) return;
    settled = true;
    activeSessionCount = Math.max(0, activeSessionCount - 1);
    if (meterTimer !== null) {
      window.clearInterval(meterTimer);
      meterTimer = null;
    }
    if (maxDurationTimer !== null) {
      window.clearTimeout(maxDurationTimer);
      maxDurationTimer = null;
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', handleVisibilityInterrupt);
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('pagehide', handlePageHideInterrupt);
    }
    sourceNode?.disconnect();
    analyser?.disconnect();
    void audioCtx?.close().catch(() => undefined);
    stream.getTracks().forEach((track) => {
      try {
        track.stop();
      } catch {
        // ignore
      }
    });
  };

  recorder.ondataavailable = (event) => {
    if (event.data && event.data.size > 0) {
      chunks.push(event.data);
    }
  };

  const stopInternal = async (): Promise<CapturedVoiceRecording> => {
    const elapsedMs = Math.max(0, Date.now() - startedAt);
    const stopPromise = new Promise<Blob>((resolve, reject) => {
      if (recorder.state === 'inactive') {
        resolve(new Blob(chunks, { type: recorder.mimeType || chosenMime || 'audio/webm' }));
        return;
      }
      recorder.onstop = () => {
        resolve(new Blob(chunks, { type: recorder.mimeType || chosenMime || 'audio/webm' }));
      };
      recorder.onerror = () => {
        reject(new Error('Audio recording failed.'));
      };
      try {
        recorder.stop();
      } catch (err) {
        reject(err instanceof Error ? err : new Error('Unable to stop audio recording.'));
      }
    });

    try {
      const rawBlob = await stopPromise;
      const mimeType = normalizeAllowedAudioMimeType(rawBlob.type || recorder.mimeType || chosenMime) ?? 'audio/webm';
      const extension = extensionFromAudioMimeType(mimeType) ?? 'webm';
      const headerBytes = await readBlobHeaderBytes(rawBlob);
      const validation = validateCapturedVoiceRecording({
        mimeType,
        durationMs: elapsedMs,
        sizeBytes: rawBlob.size,
        headerBytes,
      });
      if (!validation.valid) {
        throw new Error(validation.error ?? 'Recording is invalid.');
      }
      const typedBlob = rawBlob.type === mimeType ? rawBlob : new Blob([rawBlob], { type: mimeType });
      return {
        recordingId,
        blob: typedBlob,
        mimeType,
        extension,
        durationMs: elapsedMs,
        sizeBytes: typedBlob.size,
        waveform: downsampleWaveform(waveformSamples, VOICE_WAVEFORM_BARS),
      };
    } finally {
      cleanupResources();
    }
  };

  const triggerInterrupt = (reason: string) => {
    if (settled || cancelled) return;
    void stopInternal()
      .then((recording) => {
        callbacks.onInterrupted?.(reason, recording);
      })
      .catch(() => {
        cleanupResources();
        callbacks.onInterrupted?.(reason, null);
      });
  };

  const handleVisibilityInterrupt = () => {
    if (document.visibilityState === 'hidden') {
      triggerInterrupt('app_backgrounded');
    }
  };

  const handlePageHideInterrupt = () => {
    triggerInterrupt('app_backgrounded');
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleVisibilityInterrupt);
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', handlePageHideInterrupt);
  }

  stream.getAudioTracks().forEach((track) => {
    track.onended = () => {
      if (!settled && !cancelled) {
        triggerInterrupt('mic_track_ended');
      }
    };
  });

  const timeDomainData = analyser ? new Uint8Array(analyser.frequencyBinCount) : null;
  meterTimer = window.setInterval(() => {
    const elapsedMs = Math.max(0, Date.now() - startedAt);
    let level = 0.18;
    if (analyser && timeDomainData) {
      analyser.getByteTimeDomainData(timeDomainData);
      let sumSq = 0;
      for (let i = 0; i < timeDomainData.length; i += 1) {
        const v = (timeDomainData[i] - 128) / 128;
        sumSq += v * v;
      }
      const rms = Math.sqrt(sumSq / timeDomainData.length);
      level = Math.max(0.12, Math.min(1, rms * 3.8));
    }
    waveformSamples.push(level);
    callbacks.onMeter?.(level, elapsedMs);
  }, 80);

  maxDurationTimer = window.setTimeout(() => {
    triggerInterrupt('max_duration_reached');
  }, VOICE_MAX_DURATION_MS);

  try {
    recorder.start(150);
  } catch (err) {
    cleanupResources();
    throw err instanceof Error ? err : new Error('Could not start voice recording.');
  }

  return {
    stop: async () => {
      if (settled) {
        throw new Error('Recording has already ended.');
      }
      return stopInternal();
    },
    cancel: async () => {
      cancelled = true;
      try {
        if (recorder.state !== 'inactive') {
          recorder.stop();
        }
      } catch {
        // ignore
      } finally {
        cleanupResources();
      }
    },
  };
}
