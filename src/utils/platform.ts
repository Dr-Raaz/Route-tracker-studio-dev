import { App as CapacitorApp } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';

export function isNativeAndroidApp(): boolean {
  try {
    return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
  } catch {
    return false;
  }
}

export interface ForegroundResumeOptions {
  cooldownMs?: number;
  now?: () => number;
}

/**
 * Subscribes to foreground/resume transitions across both Web (visibilitychange / focus)
 * and Capacitor native (App.appStateChange), deduplicating rapid bursts.
 */
export function subscribeAppForegroundResume(
  onResume: () => void,
  options: ForegroundResumeOptions = {}
): () => void {
  const cooldownMs = Math.max(0, options.cooldownMs ?? 250);
  const now = options.now ?? (() => Date.now());
  let lastTriggeredAt = -Infinity;
  let disposed = false;

  const trigger = () => {
    if (disposed) return;
    const current = now();
    if (current - lastTriggeredAt < cooldownMs) return;
    lastTriggeredAt = current;
    onResume();
  };

  const handleVisibilityChange = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      trigger();
    }
  };

  const handleWindowFocus = () => {
    if (typeof document === 'undefined' || document.visibilityState === 'visible') {
      trigger();
    }
  };

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', handleVisibilityChange);
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('focus', handleWindowFocus);
  }

  let nativeHandle: { remove: () => Promise<void> } | null = null;
  let isNative = false;
  try {
    isNative = Capacitor.isNativePlatform();
  } catch {
    isNative = false;
  }

  if (isNative) {
    void CapacitorApp.addListener('appStateChange', ({ isActive }) => {
      if (isActive) {
        trigger();
      }
    })
      .then((handle) => {
        if (disposed) {
          void handle.remove().catch(() => {});
        } else {
          nativeHandle = handle;
        }
      })
      .catch(() => {});
  }

  return () => {
    disposed = true;
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    }
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('focus', handleWindowFocus);
    }
    if (nativeHandle) {
      const handle = nativeHandle;
      nativeHandle = null;
      void handle.remove().catch(() => {});
    }
  };
}
