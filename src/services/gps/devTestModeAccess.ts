import { useEffect, useState } from 'react';

export const DEV_GPS_TEST_QUERY_PARAM = 'devGpsTest';
export const DEV_GPS_TEST_SESSION_KEY = 'wayline.dev.gps_test_mode';
export const DEV_GPS_TEST_CHANGE_EVENT = 'wayline:dev-gps-test-mode-change';

export interface DevTestEnvironment {
  DEV?: boolean;
  PROD?: boolean;
  VITE_DEV_GPS_TEST_MODE?: string;
}

export interface ResolveDevTestModeOptions {
  env?: DevTestEnvironment;
  search?: string;
  sessionValue?: string | null;
}

export interface WaylineDevTools {
  enableGpsTestMode: () => boolean;
  disableGpsTestMode: () => boolean;
  clearGpsTestModeOverride: () => boolean;
  isGpsTestModeActive: () => boolean;
}

declare global {
  interface Window {
    __WAYLINE_DEV__?: WaylineDevTools;
  }
}

function getDefaultViteEnv(): DevTestEnvironment | undefined {
  if (typeof import.meta === 'undefined' || !import.meta.env) return undefined;
  return {
    DEV: import.meta.env.DEV === true,
    PROD: import.meta.env.PROD === true,
    VITE_DEV_GPS_TEST_MODE:
      typeof import.meta.env.VITE_DEV_GPS_TEST_MODE === 'string'
        ? import.meta.env.VITE_DEV_GPS_TEST_MODE
        : undefined,
  };
}

/**
 * Simulated GPS is permitted ONLY in development builds (Vite DEV === true and PROD !== true).
 * Production builds statically evaluate import.meta.env.DEV to false and always block test mode.
 */
export function isDevTestModeEnvironmentAllowed(
  env: DevTestEnvironment | undefined = getDefaultViteEnv()
): boolean {
  if (!env) return false;
  return env.DEV === true && env.PROD !== true;
}

export function parseDevTestQueryOverride(search?: string): boolean | null {
  if (!search) return null;
  try {
    const params = new URLSearchParams(search.startsWith('?') ? search : `?${search}`);
    const raw = params.get(DEV_GPS_TEST_QUERY_PARAM);
    if (raw === null) return null;
    const normalized = raw.trim().toLowerCase();
    if (normalized === '1' || normalized === 'true') return true;
    if (normalized === '0' || normalized === 'false') return false;
    return null;
  } catch {
    return null;
  }
}

function readDevSessionOverride(): string | null {
  if (typeof sessionStorage === 'undefined') return null;
  try {
    return sessionStorage.getItem(DEV_GPS_TEST_SESSION_KEY);
  } catch {
    return null;
  }
}

/**
 * Resolves whether Development GPS Test Mode is active.
 * Guaranteed to return false outside development builds regardless of URL, storage, or env overrides.
 */
export function resolveDevTestModeActive(options?: ResolveDevTestModeOptions): boolean {
  const env = options?.env ?? getDefaultViteEnv();
  if (!isDevTestModeEnvironmentAllowed(env)) {
    return false;
  }

  const search =
    options?.search !== undefined
      ? options.search
      : typeof window !== 'undefined'
        ? window.location.search
        : '';
  const queryOverride = parseDevTestQueryOverride(search);
  if (queryOverride !== null) {
    return queryOverride;
  }

  const sessionVal =
    options?.sessionValue !== undefined ? options.sessionValue : readDevSessionOverride();
  if (sessionVal === 'true') return true;
  if (sessionVal === 'false') return false;

  return env?.VITE_DEV_GPS_TEST_MODE?.trim().toLowerCase() === 'true';
}

export function setDevGpsTestModeOverride(enabled: boolean | null): boolean {
  if (!isDevTestModeEnvironmentAllowed()) {
    return false;
  }
  try {
    if (typeof sessionStorage !== 'undefined') {
      if (enabled === null) {
        sessionStorage.removeItem(DEV_GPS_TEST_SESSION_KEY);
      } else {
        sessionStorage.setItem(DEV_GPS_TEST_SESSION_KEY, enabled ? 'true' : 'false');
      }
    }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(DEV_GPS_TEST_CHANGE_EVENT));
    }
    return true;
  } catch {
    return false;
  }
}

function ensureDevToolsBridge(): void {
  if (!isDevTestModeEnvironmentAllowed() || typeof window === 'undefined') {
    return;
  }
  window.__WAYLINE_DEV__ = {
    enableGpsTestMode: () => setDevGpsTestModeOverride(true),
    disableGpsTestMode: () => setDevGpsTestModeOverride(false),
    clearGpsTestModeOverride: () => setDevGpsTestModeOverride(null),
    isGpsTestModeActive: () => resolveDevTestModeActive(),
  };
}

/**
 * React hook returning whether Development GPS Test Mode is enabled.
 * Always false in production; in development responds to ?devGpsTest=1,
 * VITE_DEV_GPS_TEST_MODE=true, or window.__WAYLINE_DEV__.enableGpsTestMode().
 */
export function useDevGpsTestMode(): boolean {
  const [enabled, setEnabled] = useState<boolean>(() => resolveDevTestModeActive());

  useEffect(() => {
    if (!isDevTestModeEnvironmentAllowed()) {
      setEnabled(false);
      return;
    }

    ensureDevToolsBridge();
    setEnabled(resolveDevTestModeActive());

    const sync = () => setEnabled(resolveDevTestModeActive());
    window.addEventListener(DEV_GPS_TEST_CHANGE_EVENT, sync);
    window.addEventListener('popstate', sync);
    return () => {
      window.removeEventListener(DEV_GPS_TEST_CHANGE_EVENT, sync);
      window.removeEventListener('popstate', sync);
    };
  }, []);

  return enabled;
}
