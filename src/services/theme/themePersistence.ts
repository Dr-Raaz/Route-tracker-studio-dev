import {
  DEFAULT_SETTINGS,
  type AppSettings,
  type Design3Background,
  type Design3Surface,
  type DistanceUnit,
  type ThemeMode,
  type VisualThemeSystem,
} from '../../types/settings';
import { BACKGROUND_TONES, SURFACE_TONES, resolve3DThemeTokens } from './themeTokens';

export const THEME_SNAPSHOT_STORAGE_KEY = 'wayline.theme.snapshot.v1';

const VALID_BACKGROUNDS = Object.keys(BACKGROUND_TONES) as Design3Background[];
const VALID_SURFACES = Object.keys(SURFACE_TONES) as Design3Surface[];

export interface ThemeVisualSnapshot {
  theme: ThemeMode;
  visualTheme: VisualThemeSystem;
  design3Background: Design3Background;
  design3Surface: Design3Surface;
}

export function normalizeAppSettings(raw: Partial<AppSettings> | undefined | null): AppSettings {
  const theme: ThemeMode = raw?.theme === 'dark' ? 'dark' : 'light';
  const visualTheme: VisualThemeSystem = raw?.visualTheme === '3d' ? '3d' : 'liquid-glass';
  const design3Background: Design3Background = VALID_BACKGROUNDS.includes(
    raw?.design3Background as Design3Background
  )
    ? (raw!.design3Background as Design3Background)
    : DEFAULT_SETTINGS.design3Background;
  const design3Surface: Design3Surface = VALID_SURFACES.includes(
    raw?.design3Surface as Design3Surface
  )
    ? (raw!.design3Surface as Design3Surface)
    : DEFAULT_SETTINGS.design3Surface;
  const unit: DistanceUnit = raw?.unit === 'mi' ? 'mi' : 'km';

  return {
    theme,
    visualTheme,
    design3Background,
    design3Surface,
    unit,
    devTestMode: Boolean(raw?.devTestMode),
    muteNotificationSounds: Boolean(raw?.muteNotificationSounds),
    groupRideVoiceAnnouncementsEnabled:
      typeof raw?.groupRideVoiceAnnouncementsEnabled === 'boolean'
        ? raw.groupRideVoiceAnnouncementsEnabled
        : DEFAULT_SETTINGS.groupRideVoiceAnnouncementsEnabled,
    groupRideVoiceAlertAnnouncementsEnabled:
      typeof raw?.groupRideVoiceAlertAnnouncementsEnabled === 'boolean'
        ? raw.groupRideVoiceAlertAnnouncementsEnabled
        : DEFAULT_SETTINGS.groupRideVoiceAlertAnnouncementsEnabled,
    groupRideVoiceStatusAnnouncementsEnabled:
      typeof raw?.groupRideVoiceStatusAnnouncementsEnabled === 'boolean'
        ? raw.groupRideVoiceStatusAnnouncementsEnabled
        : DEFAULT_SETTINGS.groupRideVoiceStatusAnnouncementsEnabled,
  };
}

export function readSyncThemeSnapshot(
  storage: Pick<Storage, 'getItem'> | null | undefined =
    typeof localStorage !== 'undefined' ? localStorage : null
): Partial<AppSettings> | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(THEME_SNAPSHOT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return null;
    const record = parsed as Record<string, unknown>;
    return {
      theme: record.theme === 'dark' ? 'dark' : 'light',
      visualTheme: record.visualTheme === '3d' ? '3d' : 'liquid-glass',
      design3Background: VALID_BACKGROUNDS.includes(record.design3Background as Design3Background)
        ? (record.design3Background as Design3Background)
        : DEFAULT_SETTINGS.design3Background,
      design3Surface: VALID_SURFACES.includes(record.design3Surface as Design3Surface)
        ? (record.design3Surface as Design3Surface)
        : DEFAULT_SETTINGS.design3Surface,
    };
  } catch {
    return null;
  }
}

export function writeSyncThemeSnapshot(
  settings: Pick<AppSettings, 'theme' | 'visualTheme' | 'design3Background' | 'design3Surface'>,
  storage: Pick<Storage, 'setItem'> | null | undefined =
    typeof localStorage !== 'undefined' ? localStorage : null
): void {
  if (!storage) return;
  try {
    const snapshot: ThemeVisualSnapshot = {
      theme: settings.theme === 'dark' ? 'dark' : 'light',
      visualTheme: settings.visualTheme === '3d' ? '3d' : 'liquid-glass',
      design3Background: VALID_BACKGROUNDS.includes(settings.design3Background)
        ? settings.design3Background
        : DEFAULT_SETTINGS.design3Background,
      design3Surface: VALID_SURFACES.includes(settings.design3Surface)
        ? settings.design3Surface
        : DEFAULT_SETTINGS.design3Surface,
    };
    storage.setItem(THEME_SNAPSHOT_STORAGE_KEY, JSON.stringify(snapshot));
  } catch {
    // Ignore restricted storage environments.
  }
}

const KNOWN_3D_VAR_KEYS = Object.keys(resolve3DThemeTokens('porcelain', 'ivory').cssVariables);

export function applyThemeSettingsToDocument(
  settings: Pick<AppSettings, 'theme' | 'visualTheme' | 'design3Background' | 'design3Surface'>
): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.classList.toggle('dark', settings.theme === 'dark');

  const system: VisualThemeSystem = settings.visualTheme === '3d' ? '3d' : 'liquid-glass';
  root.setAttribute('data-theme-system', system);

  if (system === '3d') {
    const bg = VALID_BACKGROUNDS.includes(settings.design3Background)
      ? settings.design3Background
      : 'porcelain';
    const surf = VALID_SURFACES.includes(settings.design3Surface)
      ? settings.design3Surface
      : 'ivory';
    root.setAttribute('data-design3-background', bg);
    root.setAttribute('data-design3-surface', surf);
    const tokens = resolve3DThemeTokens(bg, surf);
    for (const [prop, val] of Object.entries(tokens.cssVariables)) {
      root.style.setProperty(prop, val);
    }
  } else {
    root.removeAttribute('data-design3-background');
    root.removeAttribute('data-design3-surface');
    for (const prop of KNOWN_3D_VAR_KEYS) {
      root.style.removeProperty(prop);
    }
  }
}
