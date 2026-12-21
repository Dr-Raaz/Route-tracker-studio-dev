export type ThemeMode = 'light' | 'dark';
export type VisualThemeSystem = 'liquid-glass' | '3d';
export type Design3Background = 'porcelain' | 'oat' | 'sage' | 'stone' | 'charcoal';
export type Design3Surface = 'ivory' | 'mist' | 'taupe' | 'slate' | 'graphite';
export type DistanceUnit = 'km' | 'mi';

export interface AppSettings {
  theme: ThemeMode;
  visualTheme: VisualThemeSystem;
  design3Background: Design3Background;
  design3Surface: Design3Surface;
  unit: DistanceUnit;
  devTestMode: boolean;
  muteNotificationSounds: boolean;
  groupRideVoiceAnnouncementsEnabled: boolean;
  groupRideVoiceAlertAnnouncementsEnabled: boolean;
  groupRideVoiceStatusAnnouncementsEnabled: boolean;
}

export const DEFAULT_SETTINGS: AppSettings = {
  theme: 'light',
  visualTheme: 'liquid-glass',
  design3Background: 'porcelain',
  design3Surface: 'ivory',
  unit: 'km',
  devTestMode: false,
  muteNotificationSounds: false,
  groupRideVoiceAnnouncementsEnabled: false,
  groupRideVoiceAlertAnnouncementsEnabled: true,
  groupRideVoiceStatusAnnouncementsEnabled: true,
};

