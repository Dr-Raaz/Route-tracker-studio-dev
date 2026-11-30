import { useCallback, useEffect, useRef, useState } from 'react';
import {
  nativeTrackingRecoveryCoordinator,
  type NativeTrackingRecoveryCoordinator,
} from '../services/gps/NativeTrackingRecoveryCoordinator';
import { trackingEngine, type TrackingEngine } from '../services/gps/TrackingEngine';
import { indexedDbService, type IndexedDbService } from '../services/storage/IndexedDbService';
import type { Journey, JourneyMetadata } from '../types/journey';
import { exportJourneyToGpx, parseGpxToJourney } from '../utils/gpx';
import { isNativeAndroidApp, subscribeAppForegroundResume } from '../utils/platform';
import {
  formatRecoveryError,
  mergeRecoveredJourneys,
  shouldReconcileOnResume,
} from './journeyRecoverySync';

export interface UseJourneysDependencies {
  coordinator?: Pick<NativeTrackingRecoveryCoordinator, 'recoverAtStartup'>;
  engine?: Pick<TrackingEngine, 'subscribeJourneyFinalized' | 'getSnapshot'>;
  storage?: Pick<
    IndexedDbService,
    | 'listJourneys'
    | 'getJourney'
    | 'upsertJourneyMetadata'
    | 'deleteJourney'
    | 'clearAllJourneys'
    | 'saveCompleteJourney'
  >;
}

export function useJourneys(deps: UseJourneysDependencies = {}) {
  const coordinator = deps.coordinator ?? nativeTrackingRecoveryCoordinator;
  const engine = deps.engine ?? trackingEngine;
  const storage = deps.storage ?? indexedDbService;

  const [journeys, setJourneys] = useState<JourneyMetadata[]>([]);
  const [recoveredJourneys, setRecoveredJourneys] = useState<JourneyMetadata[]>([]);
  const [anotherContextOwnsRecording, setAnotherContextOwnsRecording] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const errorRef = useRef<string | null>(null);
  errorRef.current = error;
  const loadingRef = useRef<boolean>(true);
  loadingRef.current = loading;

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await storage.listJourneys();
      setJourneys(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load saved journeys.');
    } finally {
      setLoading(false);
    }
  }, [storage]);

  const runStartupRecovery = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const recovery = await coordinator.recoverAtStartup();
      setRecoveredJourneys(recovery.recoveredJourneys);
      setAnotherContextOwnsRecording(recovery.anotherContextOwnsRecording);
      const recoveryError = formatRecoveryError(
        recovery.failedRecoveries.length,
        recovery.errors
      );
      if (recoveryError) {
        setError(recoveryError);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to access IndexedDB storage.');
    }

    try {
      const list = await storage.listJourneys();
      setJourneys(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to access IndexedDB storage.');
    } finally {
      setLoading(false);
    }
  }, [coordinator, storage]);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const recovery = await coordinator.recoverAtStartup();
        if (active) {
          setRecoveredJourneys(recovery.recoveredJourneys);
          setAnotherContextOwnsRecording(recovery.anotherContextOwnsRecording);
          const recoveryError = formatRecoveryError(
            recovery.failedRecoveries.length,
            recovery.errors
          );
          if (recoveryError) {
            setError(recoveryError);
          }
        }
      } catch (err) {
        if (active) {
          setError(err instanceof Error ? err.message : 'Unable to access IndexedDB storage.');
        }
      }
      try {
        const list = await storage.listJourneys();
        if (active) setJourneys(list);
      } catch (err) {
        if (active) setError(err instanceof Error ? err.message : 'Unable to access IndexedDB storage.');
      } finally {
        if (active) setLoading(false);
      }
    })();

    const unsubscribeFinalized = engine.subscribeJourneyFinalized(() => {
      void storage
        .listJourneys()
        .then((list) => {
          if (active) setJourneys(list);
        })
        .catch(() => {});
    });

    const unsubscribeResume = subscribeAppForegroundResume(() => {
      if (!active || loadingRef.current) return;
      const hadError = errorRef.current !== null;
      const currentPhase = engine.getSnapshot().phase;
      if (
        !shouldReconcileOnResume({
          isNativeAndroid: isNativeAndroidApp(),
          currentPhase,
          hasRecoveryError: hadError,
        })
      ) {
        return;
      }

      void coordinator
        .recoverAtStartup()
        .then(async (recovery) => {
          if (!active) return;
          setAnotherContextOwnsRecording(recovery.anotherContextOwnsRecording);
          if (recovery.recoveredJourneys.length > 0) {
            setRecoveredJourneys((prev) =>
              mergeRecoveredJourneys(prev, recovery.recoveredJourneys)
            );
          }
          const recoveryError = formatRecoveryError(
            recovery.failedRecoveries.length,
            recovery.errors
          );
          setError(recoveryError);

          if (
            recovery.recoveredJourneys.length > 0 ||
            recovery.reattachedSessionId !== null ||
            hadError
          ) {
            const list = await storage.listJourneys();
            if (active) setJourneys(list);
          }
        })
        .catch(() => {});
    });

    return () => {
      active = false;
      unsubscribeFinalized();
      unsubscribeResume();
    };
  }, [coordinator, engine, storage]);

  const getJourneyDetails = useCallback(async (id: string): Promise<Journey | null> => {
    return storage.getJourney(id);
  }, [storage]);

  const renameJourney = useCallback(
    async (id: string, newName: string) => {
      const full = await storage.getJourney(id);
      if (!full) return;
      const { rawSamples: _rawSamples, ...metadata } = full;
      const updated: JourneyMetadata = {
        ...metadata,
        name: newName.trim() || full.name,
      };
      await storage.upsertJourneyMetadata(updated);
      await refresh();
    },
    [refresh, storage]
  );

  const deleteJourney = useCallback(
    async (id: string) => {
      await storage.deleteJourney(id);
      setRecoveredJourneys((prev) => prev.filter((j) => j.id !== id));
      await refresh();
    },
    [refresh, storage]
  );

  const clearAll = useCallback(async () => {
    await storage.clearAllJourneys();
    setRecoveredJourneys([]);
    setJourneys([]);
  }, [storage]);

  const exportGpx = useCallback(async (id: string): Promise<void> => {
    const journey = await storage.getJourney(id);
    if (!journey) {
      throw new Error('Journey not found.');
    }
    const gpx = exportJourneyToGpx(journey);
    const blob = new Blob([gpx], { type: 'application/gpx+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const slug = (journey.name || 'journey')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `${slug || 'journey'}.gpx`;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }, [storage]);

  const importGpxText = useCallback(
    async (gpxXml: string, filename?: string): Promise<Journey> => {
      const baseName = filename ? filename.replace(/\.gpx$/i, '') : 'Imported GPX Journey';
      const journey = parseGpxToJourney(gpxXml, baseName);
      const saved = await storage.saveCompleteJourney(journey);
      await refresh();
      return saved;
    },
    [refresh, storage]
  );

  const dismissRecoveryBanner = useCallback(() => {
    setRecoveredJourneys([]);
  }, []);

  return {
    journeys,
    recoveredJourneys,
    anotherContextOwnsRecording,
    loading,
    error,
    refresh,
    retryStartupRecovery: runStartupRecovery,
    getJourneyDetails,
    renameJourney,
    deleteJourney,
    clearAll,
    exportGpx,
    importGpxText,
    dismissRecoveryBanner,
  };
}
