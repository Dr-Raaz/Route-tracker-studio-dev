import { Capacitor } from '@capacitor/core';
import type { JourneyMetadata } from '../../types/journey';
import {
  indexedDbService,
  type IndexedDbService,
  type JourneyRecoveryFailure,
  type JourneySnapshot,
} from '../storage/IndexedDbService';
import {
  recordingOwnership,
  type RecordingLockLease,
  type RecordingOwnership,
} from './RecordingOwnership';
import { trackingEngine, type TrackingEngine } from './TrackingEngine';
import {
  waylineNativeGpsProvider,
  type WaylineNativeGpsProvider,
} from './WaylineNativeGpsProvider';
import {
  normalizeWaylineError,
  WAYLINE_DEFAULT_SAMPLES_PAGE_LIMIT,
  WAYLINE_MAX_SAMPLES_PAGE_LIMIT,
  WaylineTracking,
  type WaylinePersistedSample,
  type WaylinePersistedSession,
  type WaylineTrackingPluginInterface,
  type WaylineTrackingStateSnapshot,
} from './WaylineTrackingPlugin';

export const NATIVE_ANDROID_PROVIDER_KIND = 'android-fused-service';
const DEFAULT_MAX_BACKFILL_PAGES = 5000;

export interface DiscoveredNativeSessionClassification {
  activeSession: WaylinePersistedSession | null;
  stoppingSession: WaylinePersistedSession | null;
  orphanedSessions: WaylinePersistedSession[];
}

export interface StartupRecoveryOutcome {
  isNativeRecoveryAttempted: boolean;
  reattachedSessionId: string | null;
  recoveredJourneys: JourneyMetadata[];
  failedRecoveries: JourneyRecoveryFailure[];
  anotherContextOwnsRecording: boolean;
  errors: string[];
}

export interface NativeTrackingRecoveryCoordinatorDependencies {
  plugin?: WaylineTrackingPluginInterface;
  storage?: Pick<
    IndexedDbService,
    | 'listJourneys'
    | 'getJourneySnapshot'
    | 'syncNativeSessionBatch'
    | 'recoverInterruptedJourneys'
  > &
    Partial<Pick<IndexedDbService, 'getDismissedNativeSessionIds'>>;
  ownership?: Pick<RecordingOwnership, 'tryAcquire'>;
  engine?: Pick<TrackingEngine, 'getSnapshot' | 'reattachNativeRecording'> &
    Partial<Pick<TrackingEngine, 'registerSameTabRecovery' | 'whenStartAttemptSettled'>>;
  nativeProvider?: WaylineNativeGpsProvider;
  isNativeAndroid?: () => boolean;
  pageLimit?: number;
  maxBackfillPages?: number;
}

export function isNativeAndroidSession(session: WaylinePersistedSession): boolean {
  return session.source === 'gps' && session.providerKind === NATIVE_ANDROID_PROVIDER_KIND;
}

export function isLocalNativeJourney(journey: JourneyMetadata): boolean {
  return (
    journey.source === 'gps' &&
    (journey.providerKind === 'capacitor-native' ||
      journey.providerKind === NATIVE_ANDROID_PROVIDER_KIND)
  );
}

export function isServiceActivelyRecordingSession(
  state: WaylineTrackingStateSnapshot,
  session: WaylinePersistedSession
): boolean {
  return (
    isNativeAndroidSession(session) &&
    session.status === 'recording' &&
    session.isActiveInService &&
    state.activeSessionId === session.sessionId &&
    (state.phase === 'recording' || state.phase === 'starting')
  );
}

export function classifyDiscoveredNativeSessions(
  sessions: WaylinePersistedSession[],
  state: WaylineTrackingStateSnapshot
): DiscoveredNativeSessionClassification {
  let activeSession: WaylinePersistedSession | null = null;
  let stoppingSession: WaylinePersistedSession | null = null;
  const orphanedSessions: WaylinePersistedSession[] = [];

  for (const session of sessions) {
    if (!isNativeAndroidSession(session)) {
      continue;
    }

    if (activeSession === null && isServiceActivelyRecordingSession(state, session)) {
      activeSession = session;
      continue;
    }

    if (
      stoppingSession === null &&
      state.phase === 'stopping' &&
      state.activeSessionId === session.sessionId &&
      (session.status === 'recording' || session.status === 'finalizing')
    ) {
      stoppingSession = session;
      continue;
    }

    if (
      session.status === 'interrupted' ||
      session.status === 'recording' ||
      session.status === 'finalizing'
    ) {
      orphanedSessions.push(session);
    }
  }

  orphanedSessions.sort((a, b) => b.startedAt - a.startedAt);
  return {
    activeSession,
    stoppingSession,
    orphanedSessions,
  };
}

function isPluginUnsupportedError(error: unknown): boolean {
  const gpsError = normalizeWaylineError(error);
  return gpsError.code === 'UNSUPPORTED' || gpsError.nativeCode === 'UNIMPLEMENTED';
}

function getMaxNativeSampleId(snapshot: JourneySnapshot | null): number {
  if (!snapshot) return 0;
  let maxId = 0;
  for (const record of snapshot.records) {
    if (record.nativeSampleId !== undefined && record.nativeSampleId > maxId) {
      maxId = record.nativeSampleId;
    }
  }
  return maxId;
}

function isMetadataConflictError(reason: string | undefined): string {
  return reason || 'IndexedDB journey metadata conflicts with native session.';
}

type BackfillSessionResult =
  | {
      status: 'synced';
      snapshot: JourneySnapshot;
      metadata: JourneyMetadata;
      insertedCount: number;
      transitionedToInterrupted: boolean;
    }
  | {
      status: 'conflict';
      reason: string;
      metadata: JourneyMetadata;
    };

export class NativeTrackingRecoveryCoordinator {
  private readonly plugin: WaylineTrackingPluginInterface;
  private readonly storage: NonNullable<NativeTrackingRecoveryCoordinatorDependencies['storage']>;
  private readonly ownership: NonNullable<NativeTrackingRecoveryCoordinatorDependencies['ownership']>;
  private readonly engine: NonNullable<NativeTrackingRecoveryCoordinatorDependencies['engine']>;
  private readonly nativeProvider: WaylineNativeGpsProvider;
  private readonly isNativeAndroid: () => boolean;
  private readonly pageLimit: number;
  private readonly maxBackfillPages: number;

  private inFlightRecovery: Promise<StartupRecoveryOutcome> | null = null;

  constructor(deps: NativeTrackingRecoveryCoordinatorDependencies = {}) {
    this.plugin = deps.plugin ?? WaylineTracking;
    this.storage = deps.storage ?? indexedDbService;
    this.ownership = deps.ownership ?? recordingOwnership;
    this.engine = deps.engine ?? trackingEngine;
    this.nativeProvider = deps.nativeProvider ?? waylineNativeGpsProvider;
    this.isNativeAndroid =
      deps.isNativeAndroid ??
      (() => Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android');
    this.pageLimit = Math.min(
      WAYLINE_MAX_SAMPLES_PAGE_LIMIT,
      Math.max(1, deps.pageLimit ?? WAYLINE_DEFAULT_SAMPLES_PAGE_LIMIT)
    );
    this.maxBackfillPages = Math.max(1, deps.maxBackfillPages ?? DEFAULT_MAX_BACKFILL_PAGES);
  }

  recoverAtStartup(): Promise<StartupRecoveryOutcome> {
    if (this.inFlightRecovery) {
      return this.inFlightRecovery;
    }
    const operation = this.executeRecovery();
    this.inFlightRecovery = operation;
    if (typeof this.engine.registerSameTabRecovery === 'function') {
      this.engine.registerSameTabRecovery(operation);
    }
    void operation
      .finally(() => {
        if (this.inFlightRecovery === operation) {
          this.inFlightRecovery = null;
        }
      })
      .catch(() => {});
    return operation;
  }

  private async executeRecovery(): Promise<StartupRecoveryOutcome> {
    if (!this.isNativeAndroid()) {
      const localOutcome = await this.storage.recoverInterruptedJourneys();
      return {
        isNativeRecoveryAttempted: false,
        reattachedSessionId: null,
        recoveredJourneys: localOutcome.recoveredJourneys,
        failedRecoveries: localOutcome.failedRecoveries,
        anotherContextOwnsRecording: localOutcome.anotherContextOwnsRecording,
        errors: [],
      };
    }

    if (
      this.engine.getSnapshot().phase === 'requesting-permission' &&
      typeof this.engine.whenStartAttemptSettled === 'function'
    ) {
      await this.engine.whenStartAttemptSettled().catch(() => {});
    }

    const currentEngineSnapshot = this.engine.getSnapshot();
    const alreadyOwnsInThisTab =
      (currentEngineSnapshot.activeJourneyId !== null &&
        (currentEngineSnapshot.phase === 'recording' ||
          currentEngineSnapshot.phase === 'stopping')) ||
      currentEngineSnapshot.phase === 'requesting-permission';

    let lease: RecordingLockLease | null = null;
    if (!alreadyOwnsInThisTab) {
      lease = await this.ownership.tryAcquire();
      if (!lease) {
        return {
          isNativeRecoveryAttempted: true,
          reattachedSessionId: null,
          recoveredJourneys: [],
          failedRecoveries: [],
          anotherContextOwnsRecording: true,
          errors: [],
        };
      }
    }

    let leaseTransferredToEngine = false;
    const protectedIds = new Set<string>();
    const recoveredJourneys: JourneyMetadata[] = [];
    const failedRecoveries: JourneyRecoveryFailure[] = [];
    const errors: string[] = [];
    let reattachedSessionId: string | null = alreadyOwnsInThisTab
      ? currentEngineSnapshot.activeJourneyId
      : null;

    if (alreadyOwnsInThisTab && currentEngineSnapshot.activeJourneyId) {
      protectedIds.add(currentEngineSnapshot.activeJourneyId);
    }

    try {
      let trackingState: WaylineTrackingStateSnapshot;
      let sessions: WaylinePersistedSession[];

      try {
        await this.plugin.reconcileOrphanedSessions();
        const sessionsResult = await this.plugin.getSessions();
        trackingState = await this.plugin.getTrackingState().catch(() => sessionsResult.state);
        sessions = sessionsResult.sessions;
      } catch (discoveryError) {
        if (isPluginUnsupportedError(discoveryError)) {
          const localOutcome = await this.storage.recoverInterruptedJourneys({
            excludeJourneyIds: protectedIds,
            bypassOwnershipLock: true,
          });
          return {
            isNativeRecoveryAttempted: false,
            reattachedSessionId,
            recoveredJourneys: localOutcome.recoveredJourneys,
            failedRecoveries: localOutcome.failedRecoveries,
            anotherContextOwnsRecording: false,
            errors: [],
          };
        }

        const message = normalizeWaylineError(discoveryError).message;
        errors.push(`Native session discovery failed: ${message}`);

        // Protect local native recordings from being blindly marked interrupted while native discovery failed.
        const localJourneys = await this.storage.listJourneys().catch(() => []);
        for (const journey of localJourneys) {
          if (
            isLocalNativeJourney(journey) &&
            (journey.status === 'recording' || journey.status === 'finalizing')
          ) {
            protectedIds.add(journey.id);
          }
        }

        const localOutcome = await this.storage.recoverInterruptedJourneys({
          excludeJourneyIds: protectedIds,
          bypassOwnershipLock: true,
        });
        return {
          isNativeRecoveryAttempted: true,
          reattachedSessionId,
          recoveredJourneys: localOutcome.recoveredJourneys,
          failedRecoveries: localOutcome.failedRecoveries,
          anotherContextOwnsRecording: false,
          errors,
        };
      }

      const { activeSession, stoppingSession, orphanedSessions } =
        classifyDiscoveredNativeSessions(sessions, trackingState);

      if (stoppingSession) {
        protectedIds.add(stoppingSession.sessionId);
      }

      if (activeSession) {
        protectedIds.add(activeSession.sessionId);

        if (
          alreadyOwnsInThisTab &&
          currentEngineSnapshot.activeJourneyId === activeSession.sessionId
        ) {
          reattachedSessionId = activeSession.sessionId;
        } else if (!alreadyOwnsInThisTab && lease) {
          try {
            const backfillResult = await this.backfillSessionFromRoom(activeSession, 'recording');
            if (backfillResult.status === 'conflict') {
              const reason = isMetadataConflictError(backfillResult.reason);
              errors.push(reason);
              failedRecoveries.push({
                journeyId: activeSession.sessionId,
                journeyName: activeSession.name || activeSession.sessionId,
                status: backfillResult.metadata.status,
                error: reason,
              });
            } else {
              const verifiedState = await this.plugin
                .getTrackingState()
                .catch(() => trackingState);

              const stillActive =
                verifiedState.activeSessionId === activeSession.sessionId &&
                (verifiedState.phase === 'recording' || verifiedState.phase === 'starting');

              if (!stillActive) {
                await this.reconcileStoppedActiveSession(
                  activeSession.sessionId,
                  recoveredJourneys,
                  failedRecoveries,
                  errors
                );
              } else {
                try {
                  const reattached = await this.engine.reattachNativeRecording({
                    snapshot: backfillResult.snapshot,
                    nativeProvider: this.nativeProvider,
                    ownershipLease: lease,
                    lastObservedSampleCount: Math.max(
                      activeSession.sampleCount,
                      verifiedState.sampleCount
                    ),
                    isLocationAvailable: verifiedState.isLocationAvailable,
                  });
                  if (reattached) {
                    leaseTransferredToEngine = true;
                    reattachedSessionId = activeSession.sessionId;
                  } else {
                    const reason = `Tracking engine could not reattach to active native session '${activeSession.sessionId}'.`;
                    errors.push(reason);
                    failedRecoveries.push({
                      journeyId: activeSession.sessionId,
                      journeyName: activeSession.name || activeSession.sessionId,
                      status: backfillResult.metadata.status,
                      error: reason,
                    });
                  }
                } catch (reattachError) {
                  const postFailState = await this.plugin
                    .getTrackingState()
                    .catch(() => null);
                  const disappearedMidAttach =
                    postFailState !== null &&
                    (postFailState.activeSessionId !== activeSession.sessionId ||
                      postFailState.phase === 'idle');

                  if (disappearedMidAttach) {
                    await this.reconcileStoppedActiveSession(
                      activeSession.sessionId,
                      recoveredJourneys,
                      failedRecoveries,
                      errors
                    );
                  } else {
                    const gpsErr = normalizeWaylineError(reattachError);
                    errors.push(gpsErr.message);
                    failedRecoveries.push({
                      journeyId: activeSession.sessionId,
                      journeyName: activeSession.name || activeSession.sessionId,
                      status: backfillResult.metadata.status,
                      error: gpsErr.message,
                    });
                  }
                }
              }
            }
          } catch (activeSyncError) {
            const gpsErr = normalizeWaylineError(activeSyncError);
            errors.push(gpsErr.message);
            failedRecoveries.push({
              journeyId: activeSession.sessionId,
              journeyName: activeSession.name || activeSession.sessionId,
              status: activeSession.status,
              error: gpsErr.message,
            });
          }
        }
      }

      const dismissedNativeIds = new Set(
        (await this.storage.getDismissedNativeSessionIds?.().catch(() => [])) ?? []
      );

      for (const orphan of orphanedSessions) {
        protectedIds.add(orphan.sessionId);
        if (alreadyOwnsInThisTab && currentEngineSnapshot.activeJourneyId === orphan.sessionId) {
          continue;
        }
        if (dismissedNativeIds.has(orphan.sessionId)) {
          continue;
        }

        try {
          const orphanResult = await this.backfillSessionFromRoom(orphan, 'interrupted');
          if (orphanResult.status === 'conflict') {
            // Do not overwrite terminal 'completed' journeys; surface only unexpected non-completed conflicts.
            if (orphanResult.metadata.status !== 'completed') {
              const reason = isMetadataConflictError(orphanResult.reason);
              errors.push(reason);
              failedRecoveries.push({
                journeyId: orphan.sessionId,
                journeyName: orphan.name || orphan.sessionId,
                status: orphanResult.metadata.status,
                error: reason,
              });
            }
          } else if (orphanResult.transitionedToInterrupted) {
            recoveredJourneys.push(orphanResult.metadata);
          }
        } catch (orphanError) {
          const gpsErr = normalizeWaylineError(orphanError);
          errors.push(gpsErr.message);
          failedRecoveries.push({
            journeyId: orphan.sessionId,
            journeyName: orphan.name || orphan.sessionId,
            status: orphan.status,
            error: gpsErr.message,
          });
        }
      }

      const localJourneysById = new Map(
        (await this.storage.listJourneys().catch(() => [])).map((journey) => [journey.id, journey])
      );

      for (const session of sessions) {
        if (!isNativeAndroidSession(session) || session.status !== 'completed') {
          continue;
        }
        if (protectedIds.has(session.sessionId)) {
          continue;
        }
        const localJourney = localJourneysById.get(session.sessionId);
        if (
          !localJourney ||
          (localJourney.status !== 'recording' && localJourney.status !== 'finalizing')
        ) {
          continue;
        }

        protectedIds.add(session.sessionId);
        try {
          const completedResult = await this.backfillSessionFromRoom(session, 'completed');
          if (completedResult.status === 'conflict' && completedResult.metadata.status !== 'completed') {
            const reason = isMetadataConflictError(completedResult.reason);
            errors.push(reason);
            failedRecoveries.push({
              journeyId: session.sessionId,
              journeyName: session.name || session.sessionId,
              status: completedResult.metadata.status,
              error: reason,
            });
          }
        } catch (completedSyncError) {
          const gpsErr = normalizeWaylineError(completedSyncError);
          errors.push(gpsErr.message);
          failedRecoveries.push({
            journeyId: session.sessionId,
            journeyName: session.name || session.sessionId,
            status: localJourney.status,
            error: gpsErr.message,
          });
        }
      }

      const localOutcome = await this.storage.recoverInterruptedJourneys({
        excludeJourneyIds: protectedIds,
        bypassOwnershipLock: true,
      });

      return {
        isNativeRecoveryAttempted: true,
        reattachedSessionId,
        recoveredJourneys: [...recoveredJourneys, ...localOutcome.recoveredJourneys],
        failedRecoveries: [...failedRecoveries, ...localOutcome.failedRecoveries],
        anotherContextOwnsRecording: false,
        errors,
      };
    } finally {
      if (lease && !leaseTransferredToEngine) {
        await lease.release().catch(() => {});
      }
    }
  }

  private async reconcileStoppedActiveSession(
    sessionId: string,
    recoveredJourneys: JourneyMetadata[],
    failedRecoveries: JourneyRecoveryFailure[],
    errors: string[]
  ): Promise<void> {
    try {
      await this.plugin.reconcileOrphanedSessions().catch(() => {});
      const refreshed = await this.plugin.getSessions();
      const updatedSession = refreshed.sessions.find((s) => s.sessionId === sessionId);
      if (!updatedSession) {
        return;
      }

      const targetStatus: 'completed' | 'interrupted' =
        updatedSession.status === 'completed' ? 'completed' : 'interrupted';
      const result = await this.backfillSessionFromRoom(updatedSession, targetStatus);
      if (result.status === 'conflict') {
        if (result.metadata.status !== 'completed') {
          const reason = isMetadataConflictError(result.reason);
          errors.push(reason);
          failedRecoveries.push({
            journeyId: sessionId,
            journeyName: updatedSession.name || sessionId,
            status: result.metadata.status,
            error: reason,
          });
        }
      } else if (result.transitionedToInterrupted) {
        recoveredJourneys.push(result.metadata);
      }
    } catch (error) {
      const gpsErr = normalizeWaylineError(error);
      errors.push(gpsErr.message);
      failedRecoveries.push({
        journeyId: sessionId,
        journeyName: sessionId,
        status: 'recording',
        error: gpsErr.message,
      });
    }
  }

  private async backfillSessionFromRoom(
    session: WaylinePersistedSession,
    targetStatus: 'recording' | 'interrupted' | 'completed'
  ): Promise<BackfillSessionResult> {
    const existingSnapshot = await this.storage.getJourneySnapshot(session.sessionId);
    let cursor = getMaxNativeSampleId(existingSnapshot);
    let transitionedToInterrupted = false;
    let totalInserted = 0;
    let lastMetadata: JourneyMetadata | null = existingSnapshot?.metadata ?? null;
    let pageCount = 0;
    let hasMore = true;

    while (hasMore) {
      if (pageCount >= this.maxBackfillPages) {
        throw new Error(
          `Native backfill exceeded maximum pagination limit (${this.maxBackfillPages}) for session '${session.sessionId}'.`
        );
      }
      pageCount++;

      const page = await this.plugin.getSamples({
        sessionId: session.sessionId,
        afterSampleId: cursor,
        limit: this.pageLimit,
      });

      if (page.sessionId !== session.sessionId) {
        throw new Error(
          `Native getSamples returned mismatched session '${page.sessionId}' (expected '${session.sessionId}').`
        );
      }

      let maxSeenId = cursor;
      for (const sample of page.samples) {
        if (sample.id > maxSeenId) {
          maxSeenId = sample.id;
        }
      }
      const nextCursor = Math.max(cursor, page.nextAfterSampleId, maxSeenId);
      if (page.hasMore && nextCursor <= cursor) {
        throw new Error(
          `Native sample pagination stalled at afterSampleId=${cursor} for session '${session.sessionId}'.`
        );
      }

      const syncResult = await this.storage.syncNativeSessionBatch({
        session,
        samples: page.samples,
        targetStatus,
        finalizeStatus: !page.hasMore,
      });

      if (syncResult.outcome === 'conflict') {
        return {
          status: 'conflict',
          reason: isMetadataConflictError(syncResult.conflictReason),
          metadata: syncResult.metadata,
        };
      }

      totalInserted += syncResult.insertedCount;
      lastMetadata = syncResult.metadata;
      if (syncResult.transitionedToInterrupted) {
        transitionedToInterrupted = true;
      }

      cursor = nextCursor;
      hasMore = Boolean(page.hasMore);
    }

    const finalSnapshot = await this.storage.getJourneySnapshot(session.sessionId);
    if (!finalSnapshot) {
      throw new Error(
        `IndexedDB snapshot missing after backfilling native session '${session.sessionId}'.`
      );
    }

    return {
      status: 'synced',
      snapshot: finalSnapshot,
      metadata: lastMetadata ?? finalSnapshot.metadata,
      insertedCount: totalInserted,
      transitionedToInterrupted,
    };
  }
}

export const nativeTrackingRecoveryCoordinator = new NativeTrackingRecoveryCoordinator();
