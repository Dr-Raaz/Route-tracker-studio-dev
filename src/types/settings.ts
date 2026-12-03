export type ThemeMode = 'light' | 'dark';
export type DistanceUnit = 'km' | 'mi';

export type AppearanceMaterial = 'neumorphism' | 'liquid-glass';
export type AppearanceShape = 'rounded' | 'oval';
export type AppearanceBackgroundTone = 'porcelain' | 'oat' | 'sage' | 'stone' | 'charcoal';
export type AppearanceForegroundTone = 'ivory' | 'mist' | 'taupe' | 'slate' | 'graphite';

export interface AppearancePalette {
  background: AppearanceBackgroundTone;
  foreground: AppearanceForegroundTone;
}

export interface AppAppearance {
  material: AppearanceMaterial;
  shape: AppearanceShape;
  light: AppearancePalette;
  dark: AppearancePalette;
}

export const DEFAULT_APP_APPEARANCE: AppAppearance = {
  material: 'neumorphism',
  shape: 'rounded',
  light: { background: 'porcelain', foreground: 'ivory' },
  dark: { background: 'charcoal', foreground: 'slate' },
};

export const APPEARANCE_BACKGROUND_TONES: Record<AppearanceBackgroundTone, { label: string; color: string }> = {
  porcelain: { label: 'Porcelain', color: '#e9e7e1' },
  oat: { label: 'Oat', color: '#d8d2c8' },
  sage: { label: 'Sage', color: '#b8c2b3' },
  stone: { label: 'Stone', color: '#77746e' },
  charcoal: { label: 'Charcoal', color: '#343638' },
};

export const APPEARANCE_FOREGROUND_TONES: Record<AppearanceForegroundTone, { label: string; color: string }> = {
  ivory: { label: 'Ivory', color: '#f8f6f0' },
  mist: { label: 'Mist', color: '#e8e5de' },
  taupe: { label: 'Taupe', color: '#c9c1b5' },
  slate: { label: 'Slate', color: '#777c78' },
  graphite: { label: 'Graphite', color: '#44484a' },
};

export interface AppSettings {
  theme: ThemeMode;
  appearance: AppAppearance;
  unit: DistanceUnit;
  devTestMode: boolean;
  muteNotificationSounds: boolean;
}

export const DEFAULT_SETTINGS: AppSettings = {
  theme: 'light',
  appearance: DEFAULT_APP_APPEARANCE,
  unit: 'km',
  devTestMode: false,
  muteNotificationSounds: false,
};
