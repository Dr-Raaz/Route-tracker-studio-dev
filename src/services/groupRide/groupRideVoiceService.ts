import { Capacitor, registerPlugin } from '@capacitor/core';
import {
  createGroupRideVoiceCoordinator,
  type GroupRideVoiceCoordinator,
  type GroupRideVoiceSettings,
  type GroupRideVoiceSpeakerOutcome,
  type GroupRideVoiceSpeakRequest,
  type GroupRideVoiceSpeakerPort,
} from '../../features/groupRide/groupRideVoiceLogic';

interface WaylineVoiceAnnouncementsNativePlugin {
  speak(options: {
    utteranceId: string;
    rideId: string;
    eventId: string;
    kind: string;
    text: string;
    priority: number;
    interrupt: boolean;
    createdAtMs: number;
  }): Promise<{ spoken: boolean; reason?: string }>;
  stop(): Promise<void>;
  updateSettings(options: {
    enabled: boolean;
    alertsEnabled: boolean;
    statusEnabled: boolean;
  }): Promise<void>;
  markEventAnnounced(options: {
    eventId: string;
    rideId: string;
    timestampMs: number;
  }): Promise<void>;
  cancelRideSpeech(options: { rideId: string }): Promise<void>;
  markRideEnded(options: { rideId: string }): Promise<void>;
  cancelEvent(options: { eventId: string }): Promise<void>;
  clearForSignOut(): Promise<void>;
  clearRide(options: { rideId: string }): Promise<void>;
  getStatus(): Promise<{
    ready: boolean;
    initializing: boolean;
    unavailableReason?: string | null;
  }>;
}

const WaylineVoiceAnnouncementsNative = registerPlugin<WaylineVoiceAnnouncementsNativePlugin>(
  'WaylineVoiceAnnouncements'
);

function isNativeAndroid(): boolean {
  try {
    return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
  } catch {
    return false;
  }
}

function speakWithWebFallback(request: GroupRideVoiceSpeakRequest): Promise<void> {
  return new Promise((resolve, reject) => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
      reject(new Error('Speech synthesis is unavailable in this browser.'));
      return;
    }

    const synth = window.speechSynthesis;
    if (typeof SpeechSynthesisUtterance === 'undefined') {
      reject(new Error('SpeechSynthesisUtterance is unavailable in this browser.'));
      return;
    }

    if (request.interrupt) {
      try {
        synth.cancel();
      } catch {
        // Ignore browser cancel errors.
      }
    }

    const utterance = new SpeechSynthesisUtterance(request.text);
    utterance.lang =
      typeof navigator !== 'undefined' && navigator.language ? navigator.language : 'en-US';
    utterance.rate = 1.0;
    utterance.pitch = 1.0;

    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(safetyTimer);
      if (error) reject(error);
      else resolve();
    };

    // Guard against browsers that swallow onend when audio focus/autoplay blocks speech.
    const safetyTimer = window.setTimeout(() => {
      finish(new Error('Speech synthesis timed out.'));
    }, 12_000);

    utterance.onend = () => finish();
    utterance.onerror = (event) => {
      // Treat intentional interruption as normal completion.
      if (event.error === 'interrupted' || event.error === 'canceled') {
        finish();
      } else {
        finish(new Error(`Speech synthesis failed: ${event.error || 'unknown'}`));
      }
    };

    try {
      synth.speak(utterance);
    } catch (err) {
      finish(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

function createPlatformSpeakerPort(): GroupRideVoiceSpeakerPort {
  return {
    async speak(request: GroupRideVoiceSpeakRequest): Promise<void | GroupRideVoiceSpeakerOutcome> {
      if (isNativeAndroid()) {
        const result = await WaylineVoiceAnnouncementsNative.speak({
          utteranceId: request.utteranceId,
          rideId: request.rideId,
          eventId: request.eventId,
          kind: request.kind,
          text: request.text,
          priority: request.priority,
          interrupt: request.interrupt,
          createdAtMs: Math.round(request.createdAtMs),
        });
        return {
          spoken: Boolean(result.spoken),
          reason: result.reason,
        };
      }

      await speakWithWebFallback(request);
    },

    async stop(): Promise<void> {
      if (isNativeAndroid()) {
        try {
          await WaylineVoiceAnnouncementsNative.stop();
        } catch {
          // Ignore optional native stop failures.
        }
        return;
      }

      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        try {
          window.speechSynthesis.cancel();
        } catch {
          // Ignore browser stop failures.
        }
      }
    },

    onExternalAnnounced(eventId: string, rideId: string, createdAtMs: number): void {
      if (!isNativeAndroid()) return;
      // Sync dedup ID for already-seen/hydrated/own alerts so duplicate FCM pushes stay silent.
      void WaylineVoiceAnnouncementsNative.markEventAnnounced({
        eventId,
        rideId,
        timestampMs: Math.round(createdAtMs),
      }).catch(() => {
        // Best-effort cross-channel dedup sync.
      });
    },

    onCancelRideSpeech(rideId: string): boolean {
      if (!isNativeAndroid()) return false;
      void WaylineVoiceAnnouncementsNative.cancelRideSpeech({ rideId }).catch(() => {
        // Best-effort in-memory cancellation (never blacklists active rides).
      });
      return true;
    },

    onMarkRideEnded(rideId: string): boolean {
      if (!isNativeAndroid()) return false;
      void WaylineVoiceAnnouncementsNative.markRideEnded({ rideId }).catch(() => {
        // Best-effort terminal ride persistence.
      });
      return true;
    },

    onCancelEvent(eventId: string): boolean {
      if (!isNativeAndroid()) return false;
      void WaylineVoiceAnnouncementsNative.cancelEvent({ eventId }).catch(() => {
        // Best-effort removal of resolved/cancelled alert from native queue.
      });
      return true;
    },

    onSignOut(): void {
      if (!isNativeAndroid()) {
        if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
          try {
            window.speechSynthesis.cancel();
          } catch {
            // Ignore browser cancel errors.
          }
        }
        return;
      }
      void WaylineVoiceAnnouncementsNative.clearForSignOut().catch(() => {
        // Best-effort sign-out cleanup.
      });
    },
  };
}

const sharedCoordinator: GroupRideVoiceCoordinator = createGroupRideVoiceCoordinator(
  createPlatformSpeakerPort()
);

/** Shared app-wide voice announcement coordinator (single priority queue & dedup cache). */
export function getSharedGroupRideVoiceCoordinator(): GroupRideVoiceCoordinator {
  return sharedCoordinator;
}

/**
 * Keeps the centralized coordinator AND Android native SharedPreferences in sync
 * so background FCM handling respects the exact same persisted user toggles.
 */
export async function syncGroupRideVoiceSettings(
  settings: GroupRideVoiceSettings
): Promise<void> {
  sharedCoordinator.updateSettings(settings);
  if (!isNativeAndroid()) return;
  try {
    await WaylineVoiceAnnouncementsNative.updateSettings({
      enabled: settings.enabled,
      alertsEnabled: settings.alertsEnabled,
      statusEnabled: settings.statusEnabled,
    });
  } catch {
    // Settings remain safely persisted in IndexedDB even if native sync fails temporarily.
  }
}

/**
 * Stops active speech, clears in-memory queues/conditions/dedup state, and disables
 * native background voice announcements on sign-out so a previous user's FCM token
 * cannot speak on a shared device.
 */
export async function handleGroupRideVoiceSignOut(): Promise<void> {
  await sharedCoordinator.resetForSignOut();
  if (!isNativeAndroid()) return;
  try {
    await WaylineVoiceAnnouncementsNative.clearForSignOut();
  } catch {
    // Best-effort native cleanup.
  }
}
