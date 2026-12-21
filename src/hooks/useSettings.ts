import { useCallback, useEffect, useState } from 'react';
import { indexedDbService } from '../services/storage/IndexedDbService';
import type { AppSettings } from '../types/settings';
import {
  applyThemeSettingsToDocument,
  normalizeAppSettings,
  readSyncThemeSnapshot,
  writeSyncThemeSnapshot,
} from '../services/theme/themePersistence';
import { syncGroupRideVoiceSettings } from '../services/groupRide/groupRideVoiceService';

function getInitialSettings(): AppSettings {
  const initial = normalizeAppSettings(readSyncThemeSnapshot());
  applyThemeSettingsToDocument(initial);
  return initial;
}

export function useSettings() {
  const [settings, setSettings] = useState<AppSettings>(() => getInitialSettings());
  const [loaded, setLoaded] = useState(false);
  const [persistenceError, setPersistenceError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    indexedDbService.loadSettings().then(
      (loadedSettings) => {
        if (!active) return;
        const normalized = normalizeAppSettings(loadedSettings);
        setSettings(normalized);
        applyThemeSettingsToDocument(normalized);
        writeSyncThemeSnapshot(normalized);
        void syncGroupRideVoiceSettings({
          enabled: normalized.groupRideVoiceAnnouncementsEnabled,
          alertsEnabled: normalized.groupRideVoiceAlertAnnouncementsEnabled,
          statusEnabled: normalized.groupRideVoiceStatusAnnouncementsEnabled,
        });
        setLoaded(true);
      },
      (error) => {
        if (!active) return;
        setPersistenceError(
          error instanceof Error ? error.message : 'Could not load settings locally.'
        );
        // Do not leave native SharedPreferences enabled if JS could not confirm persisted prefs.
        void syncGroupRideVoiceSettings({
          enabled: false,
          alertsEnabled: true,
          statusEnabled: true,
        });
        setLoaded(true);
      }
    );
    return () => {
      active = false;
    };
  }, []);

  const updateSettings = useCallback((patch: Partial<AppSettings>) => {
    setSettings((prev) => {
      const next = normalizeAppSettings({ ...prev, ...patch });
      applyThemeSettingsToDocument(next);
      writeSyncThemeSnapshot(next);
      void syncGroupRideVoiceSettings({
        enabled: next.groupRideVoiceAnnouncementsEnabled,
        alertsEnabled: next.groupRideVoiceAlertAnnouncementsEnabled,
        statusEnabled: next.groupRideVoiceStatusAnnouncementsEnabled,
      });
      void indexedDbService.saveSettings(next).then(
        () => setPersistenceError(null),
        (error) => setPersistenceError(error instanceof Error ? error.message : 'Could not save settings locally.')
      );
      return next;
    });
  }, []);

  return {
    settings,
    loaded,
    persistenceError,
    updateSettings,
  };
}
