export type NotificationSoundKind = 'chat_message' | 'friend_request';

export interface MinimalGainParam {
  setValueAtTime(value: number, startTime: number): void;
  exponentialRampToValueAtTime(value: number, endTime: number): void;
}

export interface MinimalAudioParam {
  setValueAtTime(value: number, startTime: number): void;
}

export interface MinimalOscillatorNode {
  type: OscillatorType;
  frequency: MinimalAudioParam;
  connect(destination: MinimalGainNode): void;
  start(when?: number): void;
  stop(when?: number): void;
}

export interface MinimalGainNode {
  gain: MinimalGainParam;
  connect(destination: unknown): void;
}

export interface MinimalAudioContext {
  readonly state: AudioContextState | 'suspended' | 'running' | 'closed';
  readonly currentTime: number;
  readonly destination: unknown;
  resume(): Promise<void>;
  createOscillator(): MinimalOscillatorNode;
  createGain(): MinimalGainNode;
}

export interface NotificationAudioOptions {
  muted?: boolean;
  createAudioContext?: () => MinimalAudioContext | null;
}

export type NotificationPlaybackResult =
  | 'played'
  | 'muted'
  | 'blocked'
  | 'unsupported'
  | 'error';

interface ToneStep {
  frequencyHz: number;
  delaySec: number;
  durationSec: number;
  peakGain: number;
}

export const CHAT_MESSAGE_TONES: readonly ToneStep[] = [
  { frequencyHz: 587.33, delaySec: 0, durationSec: 0.09, peakGain: 0.06 },
  { frequencyHz: 880, delaySec: 0.085, durationSec: 0.14, peakGain: 0.055 },
];

export const FRIEND_REQUEST_TONES: readonly ToneStep[] = [
  { frequencyHz: 523.25, delaySec: 0, durationSec: 0.09, peakGain: 0.055 },
  { frequencyHz: 659.25, delaySec: 0.09, durationSec: 0.09, peakGain: 0.055 },
  { frequencyHz: 783.99, delaySec: 0.18, durationSec: 0.16, peakGain: 0.06 },
];

let sharedAudioContext: MinimalAudioContext | null = null;

function defaultCreateAudioContext(): MinimalAudioContext | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    AudioContext?: new () => MinimalAudioContext;
    webkitAudioContext?: new () => MinimalAudioContext;
  };
  const AudioCtx = win.AudioContext ?? win.webkitAudioContext;
  if (typeof AudioCtx !== 'function') return null;
  try {
    return new AudioCtx();
  } catch {
    return null;
  }
}

export function getOrCreateAudioContext(
  createAudioContext: () => MinimalAudioContext | null = defaultCreateAudioContext
): MinimalAudioContext | null {
  if (sharedAudioContext && sharedAudioContext.state !== 'closed') {
    return sharedAudioContext;
  }
  sharedAudioContext = createAudioContext();
  return sharedAudioContext;
}

export function resetNotificationAudioForTests(): void {
  sharedAudioContext = null;
}

function isContextRunning(ctx: MinimalAudioContext): boolean {
  return ctx.state === 'running';
}

export async function unlockNotificationAudio(
  createAudioContext: () => MinimalAudioContext | null = defaultCreateAudioContext
): Promise<boolean> {
  const ctx = getOrCreateAudioContext(createAudioContext);
  if (!ctx) return false;
  if (isContextRunning(ctx)) return true;
  try {
    await ctx.resume();
    return isContextRunning(ctx);
  } catch {
    return false;
  }
}

export function playNotificationSound(
  kind: NotificationSoundKind,
  options: NotificationAudioOptions = {}
): NotificationPlaybackResult {
  if (options.muted) {
    return 'muted';
  }

  const ctx = getOrCreateAudioContext(options.createAudioContext);
  if (!ctx) {
    return 'unsupported';
  }

  if (ctx.state !== 'running') {
    return 'blocked';
  }

  const steps = kind === 'chat_message' ? CHAT_MESSAGE_TONES : FRIEND_REQUEST_TONES;

  try {
    const baseTime = ctx.currentTime;
    for (const step of steps) {
      const startTime = baseTime + step.delaySec;
      const stopTime = startTime + step.durationSec;

      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(step.frequencyHz, startTime);

      gain.gain.setValueAtTime(0.0001, startTime);
      gain.gain.exponentialRampToValueAtTime(step.peakGain, startTime + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, stopTime);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(startTime);
      osc.stop(stopTime + 0.01);
    }
    return 'played';
  } catch {
    return 'error';
  }
}

export function registerAudioUnlockListeners(): () => void {
  if (typeof window === 'undefined') {
    return () => undefined;
  }

  const handleGesture = () => {
    void unlockNotificationAudio().then((unlocked) => {
      if (unlocked) {
        cleanup();
      }
    });
  };

  const events: Array<keyof WindowEventMap> = ['pointerdown', 'keydown', 'touchstart'];
  for (const eventName of events) {
    window.addEventListener(eventName, handleGesture, { passive: true, capture: true });
  }

  const cleanup = () => {
    for (const eventName of events) {
      window.removeEventListener(eventName, handleGesture, { capture: true });
    }
  };

  return cleanup;
}
