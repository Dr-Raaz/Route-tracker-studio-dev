export type ThemeMode = 'light' | 'dark';
export type DistanceUnit = 'km' | 'mi';
export type VisualTheme = 'liquid-glass' | '3d';
export type Design3Background = 'porcelain' | 'oat' | 'sage' | 'stone' | 'charcoal';
export type Design3Surface = 'ivory' | 'mist' | 'taupe' | 'slate' | 'graphite';

export interface AppSettings {
  theme: ThemeMode;
  /** Visual system for non-map application screens. Omitted on legacy stored records. */
  visualTheme?: VisualTheme;
  /** Persisted Design-3 background tone. */
  design3Background?: Design3Background;
  /** Persisted Design-3 foreground surface tone. */
  design3Surface?: Design3Surface;
  unit: DistanceUnit;
  devTestMode: boolean;
  muteNotificationSounds: boolean;
}

export const DEFAULT_SETTINGS: AppSettings = {
  theme: 'light',
  visualTheme: 'liquid-glass',
  design3Background: 'porcelain',
  design3Surface: 'ivory',
  unit: 'km',
  devTestMode: false,
  muteNotificationSounds: false,
};
