import { useCallback, useEffect, useState } from 'react';
import { indexedDbService } from '../services/storage/IndexedDbService';
import type { AppSettings } from '../types/settings';
import {
  applyThemeSettingsToDocument,
  normalizeAppSettings,
  readSyncThemeSnapshot,
  writeSyncThemeSnapshot,
} from '../services/theme/themePersistence';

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
        setLoaded(true);
      },
      (error) => {
        if (!active) return;
        setPersistenceError(
          error instanceof Error ? error.message : 'Could not load settings locally.'
        );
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
