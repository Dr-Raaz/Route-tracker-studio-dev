import {
  isManagedGpsProvider,
  type ExternalNativeStopEvent,
  type GpsError,
  type GpsPermissionStatus,
  type GpsProvider,
  type GpsSample,
  type GpsWatchOptions,
  type ManagedGpsWatchHandle,
  type NativeSampleIdentity,
} from '../../types/gps';
import type {
  FilteredRoutePoint,
  Journey,
  JourneyMetadata,
  JourneySource,
} from '../../types/journey';
import {
  validateGpsSample,
  calculateJourneyStatistics,
  applyJourneyStatistics,
  CURRENT_STATISTICS_VERSION,
  IncrementalJourneyStats,
} from '../../utils/journeyStats';
import { formatDateShort } from '../../utils/format';
import {
  indexedDbService,
  IndexedDbService,
  StorageConflictError,
  type JourneySnapshot,
} from '../storage/IndexedDbService';
import { recordingOwnership, RecordingOwnership, type RecordingLockLease } from './RecordingOwnership';
import { platformGpsProvider, devTestGpsProvider } from './GpsProvider';
import { waylineNativeGpsProvider, WaylineNativeGpsProvider } from './WaylineNativeGpsProvider';
import {
  clampFutureToleranceSample,
  LIVE_GPS_FUTURE_TOLERANCE_MS,
  LIVE_GPS_MAX_ACCURACY_METERS,
  LIVE_GPS_MAX_AGE_MS,
} from '../../utils/liveGpsValidation';
import {
  compareChronologicalRecords,
  normalizeNativeSampleKey,
} from '../../utils/sampleOrder';

const STALE_OR_FUTURE_GPS_MESSAGE =
  'GPS returned an old or future-dated measurement. Waiting for a fresh position.';

function isGpsSampleOutOfFreshnessWindow(sample: GpsSample, now: number): boolean {
  return (
    sample.timestamp > now + LIVE_GPS_FUTURE_TOLERANCE_MS ||
    now - sample.timestamp > LIVE_GPS_MAX_AGE_MS
  );
}

export type TrackingPhase = 'idle' | 'requesting-permission' | 'recording' | 'stopping' | 'error';

export interface TrackingStateSnapshot {
  phase: TrackingPhase;
  permissionStatus: GpsPermissionStatus;
  activeJourneyId: string | null;
  activeJourneyName: string | null;
  source: JourneySource;
  startedAt: number | null;
  elapsedMs: number;
  distanceMeters: number;
  currentSpeedMps: number | null;
  averageSpeedMps: number | null;
  latestSample: GpsSample | null;
  rawSamples: GpsSample[];
  filteredPoints: FilteredRoutePoint[];
  error: GpsError | null;
  persistenceError: string | null;
  persistedSampleCount: number;
  finalizationPending: boolean;
  isSignalLost: boolean;
  isTestMode: boolean;
}

export interface PersistenceAlertState {
  visible: boolean;
  message: string;
  showCounts: boolean;
  persistedCount: number;
  receivedCount: number;
  showRetryButton: boolean;
  retryLabel: string;
}

export function getPersistenceAlertState(
  tracking: Pick<
    TrackingStateSnapshot,
    'activeJourneyId' | 'persistenceError' | 'rawSamples' | 'persistedSampleCount' | 'finalizationPending'
  >
): PersistenceAlertState {
  if (!tracking.persistenceError) {
    return {
      visible: false,
      message: '',
      showCounts: false,
      persistedCount: 0,
      receivedCount: 0,
      showRetryButton: false,
      retryLabel: 'Retry saving measurements',
    };
  }
  const hasActiveOrSamples =
    tracking.activeJourneyId !== null ||
    tracking.rawSamples.length > 0 ||
    tracking.persistedSampleCount > 0;
  return {
    visible: true,
    message: tracking.persistenceError,
    showCounts: hasActiveOrSamples,
    persistedCount: tracking.persistedSampleCount,
    receivedCount: tracking.rawSamples.length,
    showRetryButton: tracking.activeJourneyId !== null,
    retryLabel: tracking.finalizationPending ? 'Retry final save' : 'Retry saving measurements',
  };
}

interface CapturedSample {
  sample: GpsSample;
  capturedAt: number;
  checkpoint: JourneyMetadata;
  nativeMeta?: NativeSampleIdentity;
}

interface TimelineEntry {
  sample: GpsSample;
  nativeMeta?: NativeSampleIdentity;
  sequence: number;
}

function compareTimelineEntries(a: TimelineEntry, b: TimelineEntry): number {
  return compareChronologicalRecords(
    {
      timestamp: a.sample.timestamp,
      nativeSampleId: a.nativeMeta?.nativeSampleId,
      nativeOrdinal: a.nativeMeta?.nativeOrdinal,
      sequence: a.sequence,
    },
    {
      timestamp: b.sample.timestamp,
      nativeSampleId: b.nativeMeta?.nativeSampleId,
      nativeOrdinal: b.nativeMeta?.nativeOrdinal,
      sequence: b.sequence,
    }
  );
}

export interface TrackingEngineDependencies {
  storage?: Pick<
    IndexedDbService,
    | 'createRecording'
    | 'cancelEmptyRecording'
    | 'appendSampleAndMeta'
    | 'beginFinalization'
    | 'getJourneySnapshot'
    | 'finalizeJourney'
    | 'finalizeInterruptedJourney'
  >;
  ownership?: Pick<RecordingOwnership, 'tryAcquire'>;
  liveProvider?: GpsProvider;
  testProvider?: GpsProvider;
  now?: () => number;
  signalWatchdogIntervalMs?: number;
}

export interface ReattachNativeRecordingOptions {
  snapshot: JourneySnapshot;
  nativeProvider?: WaylineNativeGpsProvider;
  ownershipLease?: RecordingLockLease;
  lastObservedSampleCount?: number;
  isLocationAvailable?: boolean;
}

type Subscriber = (state: TrackingStateSnapshot) => void;
type JourneyFinalizedSubscriber = (journey: Journey) => void;
const TARGET_RECORDING_INTERVAL_MS = 5000;
const AVAILABILITY_LOSS_GRACE_MS = 12_000;
const SIGNAL_LOST_WATCHDOG_MS = 18_000;
const DEFAULT_SIGNAL_WATCHDOG_INTERVAL_MS = 1_000;

function createDefaultName(timestamp: number, isTestMode: boolean): string {
  const datePart = formatDateShort(timestamp);
  const timePart = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' }).format(new Date(timestamp));
  return isTestMode ? `Test Route · ${datePart} ${timePart}` : `Journey · ${datePart} ${timePart}`;
}

function makeJourneyId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return `jrn-${crypto.randomUUID()}`;
  return `jrn-${Date.now()}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}

function toGpsError(error: unknown): GpsError {
  if (error && typeof error === 'object' && 'code' in error && 'message' in error) return error as GpsError;
  return { code: 'UNKNOWN', message: error instanceof Error ? error.message : 'Unable to save GPS recording.', timestamp: Date.now() };
}

export class TrackingEngine {
  private readonly storage: NonNullable<TrackingEngineDependencies['storage']>;
  private readonly ownership: NonNullable<TrackingEngineDependencies['ownership']>;
  private readonly liveProvider: GpsProvider;
  private readonly testProvider: GpsProvider;
  private readonly now: () => number;
  private readonly signalWatchdogIntervalMs: number;

  constructor(deps: TrackingEngineDependencies = {}) {
    this.storage = deps.storage ?? indexedDbService;
    this.ownership = deps.ownership ?? recordingOwnership;
    this.liveProvider = deps.liveProvider ?? platformGpsProvider;
    this.testProvider = deps.testProvider ?? devTestGpsProvider;
    this.now = deps.now ?? (() => Date.now());
    this.signalWatchdogIntervalMs = deps.signalWatchdogIntervalMs ?? DEFAULT_SIGNAL_WATCHDOG_INTERVAL_MS;
  }

  private state: TrackingStateSnapshot = {
    phase: 'idle', permissionStatus: 'unknown', activeJourneyId: null,
    activeJourneyName: null, source: 'gps', startedAt: null, elapsedMs: 0,
    distanceMeters: 0, currentSpeedMps: null, averageSpeedMps: null,
    latestSample: null, rawSamples: [], filteredPoints: [], error: null,
    persistenceError: null, persistedSampleCount: 0, finalizationPending: false,
    isSignalLost: false, isTestMode: false,
  };
  private subscribers = new Set<Subscriber>();
  private finalizedSubscribers = new Set<JourneyFinalizedSubscriber>();
  private stopWatchFn: (() => void) | null = null;
  private managedWatchHandle: ManagedGpsWatchHandle | null = null;
  private durationTimerId: ReturnType<typeof setInterval> | null = null;
  private signalWatchdogId: ReturnType<typeof setInterval> | null = null;
  private lastSampleWallTime = 0;
  private providerReportedUnavailable = false;
  private activeMeta: JourneyMetadata | null = null;
  private statsAccumulator: IncrementalJourneyStats | null = null;
  private capturedSamples: CapturedSample[] = [];
  private timelineEntries: TimelineEntry[] = [];
  private nextTimelineSequence = 0;
  private persistedRevision = 0;
  private callbackGateOpen = false;
  private sessionGeneration = 0;
  private activeWatchGeneration: number | null = null;
  private stopInitiated = false;
  private startInFlight = false;
  private activeStartAttemptPromise: Promise<void> | null = null;
  private sameTabRecoveryPromise: Promise<void> | null = null;
  private drainPromise: Promise<void> | null = null;
  private stopPromise: Promise<Journey | null> | null = null;
  private pendingStopOutcome: ExternalNativeStopEvent | null = null;
  private finalizationToken: string | null = null;
  private finalizationBoundary: number | null = null;
  private customFinalName: string | undefined;
  private ownershipLease: RecordingLockLease | null = null;
  private pendingOwnershipLease: RecordingLockLease | null = null;
  private pendingJourneyCreationId: string | null = null;
  private emptyCancellationPendingId: string | null = null;
  private seenAheadTimestamps = new Set<number>();
  private seenNativeSampleIds = new Set<number>();
  private seenNativeSampleKeys = new Set<string>();

  subscribe(listener: Subscriber): () => void {
    this.subscribers.add(listener);
    listener(this.state);
    return () => this.subscribers.delete(listener);
  }
  subscribeJourneyFinalized(listener: JourneyFinalizedSubscriber): () => void {
    this.finalizedSubscribers.add(listener);
    return () => this.finalizedSubscribers.delete(listener);
  }
  private notifyJourneyFinalized(journey: Journey): void {
    for (const listener of [...this.finalizedSubscribers]) {
      try {
        listener(journey);
      } catch {
        // UI listeners must not abort engine finalization.
      }
    }
  }
  getSnapshot(): TrackingStateSnapshot { return this.state; }
  whenStartAttemptSettled(): Promise<void> {
    return this.activeStartAttemptPromise ?? Promise.resolve();
  }
  registerSameTabRecovery(promise: Promise<unknown>): void {
    const tracked = promise.then(
      () => undefined,
      () => undefined
    );
    this.sameTabRecoveryPromise = tracked;
    void tracked.finally(() => {
      if (this.sameTabRecoveryPromise === tracked) {
        this.sameTabRecoveryPromise = null;
      }
    });
  }
  private emit(partial: Partial<TrackingStateSnapshot>): void {
    this.state = { ...this.state, ...partial };
    for (const subscriber of this.subscribers) subscriber(this.state);
  }

  async refreshPermission(useTestMode: boolean): Promise<GpsPermissionStatus> {
    const isActiveRecording =
      this.state.activeJourneyId !== null && this.state.phase === 'recording';
    const effectiveTestMode = isActiveRecording ? this.state.isTestMode : useTestMode;
    try {
      const status = await this.selectProvider(effectiveTestMode).checkPermission();
      this.emit({ permissionStatus: status, isTestMode: effectiveTestMode });
      return status;
    } catch (error) {
      this.emit({ permissionStatus: 'unknown', error: toGpsError(error) });
      return 'unknown';
    }
  }
  private selectProvider(useTestMode: boolean): GpsProvider {
    return useTestMode ? this.testProvider : this.liveProvider;
  }

  async locateOnce(useTestMode: boolean): Promise<GpsSample | null> {
    const provider = this.selectProvider(useTestMode);
    try {
      const sample = await provider.requestInitialPosition();
      const now = this.now();
      const invalid = validateGpsSample(sample);
      if (invalid) throw { code: 'INVALID_SAMPLE', message: invalid, timestamp: now } satisfies GpsError;
      if (isGpsSampleOutOfFreshnessWindow(sample, now)) {
        throw { code: 'INVALID_SAMPLE', message: STALE_OR_FUTURE_GPS_MESSAGE, timestamp: now } satisfies GpsError;
      }
      const normalizedSample = clampFutureToleranceSample(sample, now);
      const permissionStatus = await provider.checkPermission();
      this.emit({ latestSample: normalizedSample, permissionStatus, error: null });
      return normalizedSample;
    } catch (err) {
      const gpsErr = toGpsError(err);
      const permissionStatus = await provider.checkPermission().catch(() => 'unknown' as const);
      this.emit({ permissionStatus, error: gpsErr, persistenceError: null });
      return null;
    }
  }

  async startTracking(options: { useTestMode: boolean; customName?: string }): Promise<boolean> {
    if (this.startInFlight || this.state.activeJourneyId || this.state.phase === 'recording' || this.state.phase === 'stopping') return false;
    this.startInFlight = true;
    const generation = ++this.sessionGeneration;
    const previousStartAttempt = this.activeStartAttemptPromise;
    let resolveStartAttempt!: () => void;
    const currentStartAttempt = new Promise<void>((resolve) => {
      resolveStartAttempt = resolve;
    });
    this.activeStartAttemptPromise = currentStartAttempt;
    const provider = this.selectProvider(options.useTestMode);
    const source: JourneySource = options.useTestMode ? 'dev-test' : 'gps';
    this.emit({ phase: 'requesting-permission', error: null, persistenceError: null, finalizationPending: false, isSignalLost: false, isTestMode: options.useTestMode, source });
    let acquiredLease: RecordingLockLease | null = null;
    try {
      if (previousStartAttempt) {
        await previousStartAttempt.catch(() => {});
      }
      if (this.sameTabRecoveryPromise) {
        await this.sameTabRecoveryPromise.catch(() => {});
      }
      if (generation !== this.sessionGeneration) {
        return false;
      }
      const postAwaitState = this.getSnapshot();
      if (
        this.activeMeta ||
        postAwaitState.activeJourneyId ||
        postAwaitState.phase === 'recording' ||
        postAwaitState.phase === 'stopping'
      ) {
        return false;
      }
      acquiredLease = await this.ownership.tryAcquire();
      if (!acquiredLease) throw new Error('Another Route Tracker tab currently owns recording. Stop the recording there before starting a new one.');
      this.pendingOwnershipLease = acquiredLease;
      if (generation !== this.sessionGeneration) {
        await this.releasePendingOwnership(acquiredLease);
        return false;
      }
      const initialSample = await provider.requestInitialPosition();
      if (generation !== this.sessionGeneration) {
        await this.releasePendingOwnership(acquiredLease);
        return false;
      }
      const now = this.now();
      const invalid = validateGpsSample(initialSample);
      if (invalid) throw { code: 'INVALID_SAMPLE', message: invalid, timestamp: now } satisfies GpsError;
      if (isGpsSampleOutOfFreshnessWindow(initialSample, now)) {
        throw { code: 'INVALID_SAMPLE', message: STALE_OR_FUTURE_GPS_MESSAGE, timestamp: now } satisfies GpsError;
      }
      const normalizedInitialSample = clampFutureToleranceSample(initialSample, now);
      const permissionStatus = await provider.checkPermission();
      if (generation !== this.sessionGeneration) {
        await this.releasePendingOwnership(acquiredLease);
        return false;
      }

      const startedAt = this.now();
      const journeyId = makeJourneyId();
      const name = options.customName?.trim() || createDefaultName(startedAt, options.useTestMode);
      const meta: JourneyMetadata = {
        id: journeyId, name, createdAt: startedAt, startedAt, endedAt: null,
        durationMs: 0, distanceMeters: 0, averageSpeedMps: null, maxSpeedMps: null,
        sampleCount: 0, filteredPointCount: 0, startLocation: null, endLocation: null,
        status: 'recording', source, providerKind: provider.kind,
        previewCoordinates: [], sampleRevision: 0,
        statisticsVersion: CURRENT_STATISTICS_VERSION, finalizationToken: null,
      };
      const watchOptions: GpsWatchOptions = {
        targetIntervalMs: TARGET_RECORDING_INTERVAL_MS,
        highAccuracy: true,
        background: provider.supportsReliableBackgroundTracking,
        backgroundTitle: 'Wayline GPS is recording',
        backgroundMessage: 'Your journey is being recorded. Open Wayline GPS to stop recording.',
        distanceFilterMeters: 2,
        sessionId: journeyId,
        sessionName: name,
        createdAtMs: startedAt,
      };

      const useManagedWatch = isManagedGpsProvider(provider);
      let preStartedManagedHandle: ManagedGpsWatchHandle | null = null;
      let managedBufferReady = false;
      const bufferedManagedSamples: Array<{ sample: GpsSample; meta?: NativeSampleIdentity }> = [];
      const bufferedManagedErrors: GpsError[] = [];
      const bufferedManagedAvailability: boolean[] = [];
      const bufferedManagedExternalStops: ExternalNativeStopEvent[] = [];

      if (useManagedWatch) {
        preStartedManagedHandle = await provider.startManagedWatch(watchOptions, {
          onSample: (sample, meta) => {
            if (!managedBufferReady) {
              bufferedManagedSamples.push({ sample, meta });
              return;
            }
            this.handleIncomingSample(sample, generation, meta);
          },
          onError: (error) => {
            if (!managedBufferReady) {
              bufferedManagedErrors.push(error);
              return;
            }
            this.handleWatchError(error, generation);
          },
          onAvailabilityChanged: (available) => {
            if (!managedBufferReady) {
              bufferedManagedAvailability.push(available);
              return;
            }
            this.handleAvailabilityChanged(available, generation);
          },
          onExternalStop: (event) => {
            if (!managedBufferReady) {
              bufferedManagedExternalStops.push(event);
              return;
            }
            void this.handleExternalStop(event, generation).catch(() => {});
          },
        });

        if (generation !== this.sessionGeneration) {
          await preStartedManagedHandle.stopAndDrain().catch(() => {});
          preStartedManagedHandle.dispose();
          await this.releasePendingOwnership(acquiredLease);
          return false;
        }
      }

      this.pendingJourneyCreationId = journeyId;
      try {
        await this.storage.createRecording(meta);
      } catch (createError) {
        this.pendingJourneyCreationId = null;
        if (preStartedManagedHandle) {
          await preStartedManagedHandle.stopAndDrain().catch(() => {});
          preStartedManagedHandle.dispose();
        }
        throw createError;
      }
      this.pendingJourneyCreationId = null;
      if (generation !== this.sessionGeneration) {
        if (preStartedManagedHandle) {
          await preStartedManagedHandle.stopAndDrain().catch(() => {});
          preStartedManagedHandle.dispose();
        }
        try {
          await this.storage.cancelEmptyRecording(journeyId);
          if (this.pendingOwnershipLease === acquiredLease) this.pendingOwnershipLease = null;
          await acquiredLease.release();
        } catch (cleanupError) {
          this.activeMeta = meta;
          this.ownershipLease = acquiredLease;
          this.pendingOwnershipLease = null;
          this.emptyCancellationPendingId = journeyId;
          this.emit({
            phase: 'error', activeJourneyId: journeyId, activeJourneyName: name,
            startedAt, persistenceError: `The canceled start could not be cleaned up: ${cleanupError instanceof Error ? cleanupError.message : 'local storage failed'}. Retry cleanup; the empty recording remains available for recovery.`,
          });
        }
        return false;
      }
      this.ownershipLease = acquiredLease;
      this.pendingOwnershipLease = null;
      this.activeMeta = meta;
      this.persistedRevision = 0;
      const capturedAt = this.now();
      const accumulator = new IncrementalJourneyStats(startedAt, CURRENT_STATISTICS_VERSION);
      const { statistics: stats, acceptedPoint } = accumulator.pushSample(normalizedInitialSample, capturedAt);
      const checkpoint = applyJourneyStatistics(meta, stats);
      this.statsAccumulator = accumulator;
      this.capturedSamples = [{ sample: normalizedInitialSample, capturedAt, checkpoint }];
      this.timelineEntries = [{ sample: normalizedInitialSample, sequence: 0 }];
      this.nextTimelineSequence = 1;
      this.seenAheadTimestamps.clear();
      this.seenNativeSampleIds.clear();
      this.seenNativeSampleKeys.clear();
      if (initialSample.timestamp > now) {
        this.seenAheadTimestamps.add(initialSample.timestamp);
      }
      this.callbackGateOpen = true;
      this.activeWatchGeneration = generation;
      this.stopInitiated = false;
      this.providerReportedUnavailable = false;
      this.lastSampleWallTime = capturedAt;
      this.emit({
        phase: 'recording', permissionStatus, activeJourneyId: journeyId,
        activeJourneyName: name, source, startedAt, elapsedMs: stats.durationMs,
        distanceMeters: stats.distanceMeters, currentSpeedMps: normalizedInitialSample.speed,
        averageSpeedMps: stats.averageSpeedMps, latestSample: normalizedInitialSample,
        rawSamples: [normalizedInitialSample], filteredPoints: acceptedPoint ? [acceptedPoint] : [],
        persistedSampleCount: 0, persistenceError: null, error: null, isSignalLost: false,
      });
      this.activeMeta = checkpoint;
      this.startTimers();
      if (preStartedManagedHandle) {
        this.managedWatchHandle = preStartedManagedHandle;
        this.stopWatchFn = () => preStartedManagedHandle.dispose();
        managedBufferReady = true;
        for (const available of bufferedManagedAvailability) {
          this.handleAvailabilityChanged(available, generation);
        }
        for (const buffered of bufferedManagedSamples) {
          this.handleIncomingSample(buffered.sample, generation, buffered.meta);
        }
        for (const bufferedError of bufferedManagedErrors) {
          this.handleWatchError(bufferedError, generation);
        }
        const earlyExternalStop = bufferedManagedExternalStops.at(-1);
        if (earlyExternalStop) {
          await this.handleExternalStop(earlyExternalStop, generation).catch(() => {});
          return false;
        }
      } else {
        this.stopWatchFn = provider.startWatching(watchOptions, {
          onSample: (sample) => this.handleIncomingSample(sample, generation),
          onError: (error) => this.handleWatchError(error, generation),
          onAvailabilityChanged: (available) => this.handleAvailabilityChanged(available, generation),
        });
      }
      await this.drainWrites();
      return true;
    } catch (error) {
      this.pendingJourneyCreationId = null;
      const gpsErr = toGpsError(error);
      if (generation !== this.sessionGeneration) {
        if (acquiredLease && this.pendingOwnershipLease === acquiredLease) {
          await this.releasePendingOwnership(acquiredLease).catch(() => {});
        }
        return false;
      }
      if (this.activeMeta && this.capturedSamples.length > 0) {
        this.callbackGateOpen = false;
        this.activeWatchGeneration = null;
        if (this.managedWatchHandle) {
          const handle = this.managedWatchHandle;
          this.managedWatchHandle = null;
          void handle.stopAndDrain().catch(() => {}).finally(() => handle.dispose());
        } else {
          this.stopWatchFn?.();
        }
        this.stopWatchFn = null;
        this.clearTimers();
        this.emit({ phase: 'error', persistenceError: gpsErr.message, finalizationPending: false });
      } else {
        if (acquiredLease && this.pendingOwnershipLease === acquiredLease) {
          await this.releasePendingOwnership(acquiredLease).catch((releaseError) => {
            this.emit({ persistenceError: `Could not release recording ownership: ${releaseError instanceof Error ? releaseError.message : 'unknown error'}` });
          });
        }
        const permissionStatus = gpsErr.code === 'PERMISSION_DENIED'
          ? 'denied'
          : await provider.checkPermission().catch(() => 'unknown' as const);
        this.emit({ phase: 'error', permissionStatus, error: gpsErr });
      }
      return false;
    } finally {
      if (generation === this.sessionGeneration) this.startInFlight = false;
      if (this.activeStartAttemptPromise === currentStartAttempt) {
        this.activeStartAttemptPromise = null;
      }
      resolveStartAttempt();
    }
  }

  async reattachNativeRecording(options: ReattachNativeRecordingOptions): Promise<boolean> {
    const { snapshot } = options;
    const metadata = snapshot.metadata;
    if (this.state.activeJourneyId === metadata.id && this.state.phase === 'recording') {
      return true;
    }
    if (
      this.startInFlight ||
      this.state.activeJourneyId !== null ||
      this.state.phase === 'recording' ||
      this.state.phase === 'stopping'
    ) {
      return false;
    }
    if (metadata.status !== 'recording') {
      throw new StorageConflictError(
        `Cannot reattach native recording '${metadata.id}' with IndexedDB status '${metadata.status}'.`
      );
    }

    this.startInFlight = true;
    const generation = ++this.sessionGeneration;
    const nativeProvider = options.nativeProvider ?? waylineNativeGpsProvider;
    const acquiredSelfLease = options.ownershipLease ? null : await this.ownership.tryAcquire();
    const effectiveLease = options.ownershipLease ?? acquiredSelfLease;

    if (!effectiveLease) {
      if (generation === this.sessionGeneration) this.startInFlight = false;
      throw new Error(
        'Another Route Tracker tab currently owns recording. Stop the recording there before resuming.'
      );
    }
    if (acquiredSelfLease) {
      this.pendingOwnershipLease = acquiredSelfLease;
    }

    let handle: ManagedGpsWatchHandle | null = null;
    try {
      if (generation !== this.sessionGeneration) {
        if (acquiredSelfLease) await this.releasePendingOwnership(acquiredSelfLease);
        return false;
      }

      const orderedByOrdinal = [...snapshot.records].sort(
        (a, b) => (a.ordinal ?? a.id ?? 0) - (b.ordinal ?? b.id ?? 0)
      );
      const chronologicalRecords = [...snapshot.records].sort((a, b) =>
        compareChronologicalRecords(
          {
            timestamp: a.timestamp,
            nativeSampleId: a.nativeSampleId,
            nativeOrdinal: a.nativeOrdinal,
            sequence: a.ordinal ?? a.id ?? 0,
          },
          {
            timestamp: b.timestamp,
            nativeSampleId: b.nativeSampleId,
            nativeOrdinal: b.nativeOrdinal,
            sequence: b.ordinal ?? b.id ?? 0,
          }
        )
      );

      const seenNativeIds = new Set<number>();
      const seenNativeKeys = new Set<string>();
      let maxNativeSampleId = 0;

      for (const record of orderedByOrdinal) {
        if (record.nativeSampleId !== undefined) {
          seenNativeIds.add(record.nativeSampleId);
          if (record.nativeSampleId > maxNativeSampleId) {
            maxNativeSampleId = record.nativeSampleId;
          }
        }
        const normalizedKey = normalizeNativeSampleKey(record.nativeSampleKey);
        if (normalizedKey !== null) {
          seenNativeKeys.add(normalizedKey);
        }
      }

      let managedBufferReady = false;
      const bufferedManagedSamples: Array<{ sample: GpsSample; meta?: NativeSampleIdentity }> = [];
      const bufferedManagedErrors: GpsError[] = [];
      const bufferedManagedAvailability: boolean[] = [];
      const bufferedManagedExternalStops: ExternalNativeStopEvent[] = [];

      handle = await nativeProvider.reattachManagedWatch(
        {
          sessionId: metadata.id,
          initialAfterSampleId: maxNativeSampleId,
          seenNativeSampleIds: seenNativeIds,
          seenNativeSampleKeys: seenNativeKeys,
          lastObservedSampleCount: options.lastObservedSampleCount ?? 0,
        },
        {
          onSample: (sample, meta) => {
            if (!managedBufferReady) {
              bufferedManagedSamples.push({ sample, meta });
              return;
            }
            this.handleIncomingSample(sample, generation, meta);
          },
          onError: (error) => {
            if (!managedBufferReady) {
              bufferedManagedErrors.push(error);
              return;
            }
            this.handleWatchError(error, generation);
          },
          onAvailabilityChanged: (available) => {
            if (!managedBufferReady) {
              bufferedManagedAvailability.push(available);
              return;
            }
            this.handleAvailabilityChanged(available, generation);
          },
          onExternalStop: (event) => {
            if (!managedBufferReady) {
              bufferedManagedExternalStops.push(event);
              return;
            }
            void this.handleExternalStop(event, generation).catch(() => {});
          },
        }
      );

      if (generation !== this.sessionGeneration) {
        handle.dispose();
        handle = null;
        if (acquiredSelfLease) await this.releasePendingOwnership(acquiredSelfLease);
        return false;
      }

      const now = this.now();
      const version =
        metadata.statisticsVersion && metadata.statisticsVersion >= 1
          ? metadata.statisticsVersion
          : CURRENT_STATISTICS_VERSION;
      const rawSamples = chronologicalRecords.map((record) => record.sample);
      const { accumulator, statistics } = IncrementalJourneyStats.fromSamples(
        rawSamples,
        metadata.startedAt,
        Math.max(metadata.startedAt, now),
        version
      );
      const latestSample = rawSamples.at(-1) ?? null;
      const permissionStatus = await nativeProvider.checkPermission().catch(() => 'unknown' as const);

      const restoredMeta: JourneyMetadata = {
        ...applyJourneyStatistics(metadata, statistics),
        status: 'recording',
        endedAt: null,
        sampleRevision: orderedByOrdinal.length,
        sampleCount: orderedByOrdinal.length,
        statisticsVersion: version,
        finalizationToken: null,
      };

      this.ownershipLease = effectiveLease;
      this.pendingOwnershipLease = null;
      this.activeMeta = restoredMeta;
      this.statsAccumulator = accumulator;
      this.persistedRevision = orderedByOrdinal.length;
      this.capturedSamples = orderedByOrdinal.map((record) => ({
        sample: record.sample,
        capturedAt: record.capturedAt,
        checkpoint: restoredMeta,
        ...(record.nativeSampleId !== undefined
          ? {
              nativeMeta: {
                nativeSampleId: record.nativeSampleId,
                nativeOrdinal: record.nativeOrdinal ?? null,
                nativeSampleKey: record.nativeSampleKey ?? '',
              },
            }
          : {}),
      }));
      this.timelineEntries = chronologicalRecords.map((record, sequence) => ({
        sample: record.sample,
        sequence,
        ...(record.nativeSampleId !== undefined
          ? {
              nativeMeta: {
                nativeSampleId: record.nativeSampleId,
                nativeOrdinal: record.nativeOrdinal ?? null,
                nativeSampleKey: record.nativeSampleKey ?? '',
              },
            }
          : {}),
      }));
      this.nextTimelineSequence = chronologicalRecords.length;
      this.seenAheadTimestamps.clear();
      this.seenNativeSampleIds = seenNativeIds;
      this.seenNativeSampleKeys = seenNativeKeys;
      this.callbackGateOpen = true;
      this.activeWatchGeneration = generation;
      this.stopInitiated = false;
      this.providerReportedUnavailable = options.isLocationAvailable === false;
      const latestUsableForGrace =
        latestSample !== null &&
        validateGpsSample(latestSample) === null &&
        latestSample.accuracy <= LIVE_GPS_MAX_ACCURACY_METERS &&
        latestSample.timestamp <= now + LIVE_GPS_FUTURE_TOLERANCE_MS;
      const anchorTime = latestUsableForGrace
        ? Math.min(now, Math.max(metadata.startedAt, latestSample.timestamp))
        : Math.min(now, metadata.startedAt);
      this.lastSampleWallTime = this.providerReportedUnavailable ? anchorTime : now;
      const initialSignalLost =
        this.providerReportedUnavailable &&
        now - this.lastSampleWallTime > AVAILABILITY_LOSS_GRACE_MS;
      this.managedWatchHandle = handle;
      this.stopWatchFn = () => handle?.dispose();

      this.emit({
        phase: 'recording',
        permissionStatus,
        activeJourneyId: metadata.id,
        activeJourneyName: metadata.name,
        source: 'gps',
        startedAt: metadata.startedAt,
        elapsedMs: statistics.durationMs,
        distanceMeters: statistics.distanceMeters,
        currentSpeedMps: latestSample?.speed ?? null,
        averageSpeedMps: statistics.averageSpeedMps,
        latestSample,
        rawSamples,
        filteredPoints: statistics.filteredPoints,
        persistedSampleCount: orderedByOrdinal.length,
        persistenceError: null,
        finalizationPending: false,
        error: null,
        isSignalLost: initialSignalLost,
        isTestMode: false,
      });

      this.startTimers();
      managedBufferReady = true;
      for (const available of bufferedManagedAvailability) {
        this.handleAvailabilityChanged(available, generation);
      }
      for (const buffered of bufferedManagedSamples) {
        this.handleIncomingSample(buffered.sample, generation, buffered.meta);
      }
      for (const bufferedError of bufferedManagedErrors) {
        this.handleWatchError(bufferedError, generation);
      }
      const earlyExternalStop = bufferedManagedExternalStops.at(-1);
      if (earlyExternalStop) {
        await this.handleExternalStop(earlyExternalStop, generation).catch(() => {});
        return true;
      }
      await this.drainWrites();
      return true;
    } catch (error) {
      if (handle) {
        handle.dispose();
        handle = null;
      }
      if (acquiredSelfLease && this.pendingOwnershipLease === acquiredSelfLease) {
        await this.releasePendingOwnership(acquiredSelfLease).catch(() => {});
      }
      const gpsErr = toGpsError(error);
      const permissionStatus =
        gpsErr.code === 'PERMISSION_DENIED'
          ? 'denied'
          : await nativeProvider.checkPermission().catch(() => 'unknown' as const);
      this.emit({
        permissionStatus,
        error: gpsErr,
        persistenceError: null,
      });
      throw error;
    } finally {
      if (generation === this.sessionGeneration) this.startInFlight = false;
    }
  }

  private startTimers(): void {
    this.clearTimers();
    this.durationTimerId = globalThis.setInterval(() => {
      if (this.state.phase !== 'recording' || this.state.startedAt === null) return;
      const durationMs = Math.max(0, this.now() - this.state.startedAt);
      this.emit({ elapsedMs: durationMs, averageSpeedMps: durationMs > 0 ? this.state.distanceMeters / (durationMs / 1000) : null });
    }, 1000);
    this.signalWatchdogId = globalThis.setInterval(() => {
      if (this.state.phase !== 'recording') return;
      const silenceMs = this.now() - this.lastSampleWallTime;
      const thresholdMs = this.providerReportedUnavailable
        ? AVAILABILITY_LOSS_GRACE_MS
        : SIGNAL_LOST_WATCHDOG_MS;
      if (silenceMs > thresholdMs && !this.state.isSignalLost) {
        this.emit({ isSignalLost: true });
      }
    }, this.signalWatchdogIntervalMs);
  }
  private clearTimers(): void {
    if (this.durationTimerId !== null) globalThis.clearInterval(this.durationTimerId);
    if (this.signalWatchdogId !== null) globalThis.clearInterval(this.signalWatchdogId);
    this.durationTimerId = null;
    this.signalWatchdogId = null;
  }

  private handleIncomingSample(
    sample: GpsSample,
    generation: number,
    nativeMeta?: NativeSampleIdentity
  ): void {
    // The gate is closed synchronously before watch cleanup on Stop (and after final drain for managed providers).
    if (!this.callbackGateOpen || generation !== this.activeWatchGeneration || !this.activeMeta || !this.statsAccumulator) return;
    const now = this.now();
    const invalid = validateGpsSample(sample);
    if (invalid) {
      this.emit({ error: { code: 'INVALID_SAMPLE', message: invalid, timestamp: now } });
      return;
    }
    if (sample.accuracy > LIVE_GPS_MAX_ACCURACY_METERS) {
      this.emit({
        error: {
          code: 'INVALID_SAMPLE',
          message: 'GPS measurement accuracy is too weak. Waiting for a usable position.',
          timestamp: now,
        },
      });
      return;
    }
    const isInSessionManagedCatchUp =
      this.managedWatchHandle !== null &&
      sample.timestamp >= this.activeMeta.startedAt - LIVE_GPS_MAX_AGE_MS;
    const sampleOutOfFreshnessWindow = isInSessionManagedCatchUp
      ? sample.timestamp > now + LIVE_GPS_FUTURE_TOLERANCE_MS
      : isGpsSampleOutOfFreshnessWindow(sample, now);
    if (sampleOutOfFreshnessWindow) {
      this.emit({
        isSignalLost: true,
        error: {
          code: 'INVALID_SAMPLE',
          message: STALE_OR_FUTURE_GPS_MESSAGE,
          timestamp: now,
        },
      });
      return;
    }

    if (this.managedWatchHandle !== null) {
      const normalizedKey = normalizeNativeSampleKey(nativeMeta?.nativeSampleKey);
      if (nativeMeta) {
        if (
          this.seenNativeSampleIds.has(nativeMeta.nativeSampleId) ||
          (normalizedKey !== null && this.seenNativeSampleKeys.has(normalizedKey))
        ) {
          return;
        }
      } else if (this.seenAheadTimestamps.has(sample.timestamp)) {
        return;
      }

      const normalizedSample = clampFutureToleranceSample(sample, now);
      if (nativeMeta) {
        this.seenNativeSampleIds.add(nativeMeta.nativeSampleId);
        if (normalizedKey !== null) {
          this.seenNativeSampleKeys.add(normalizedKey);
        }
      } else {
        if (sample.timestamp > now) {
          this.seenAheadTimestamps.add(sample.timestamp);
        }
        for (const ts of this.seenAheadTimestamps) {
          if (ts <= normalizedSample.timestamp) this.seenAheadTimestamps.delete(ts);
        }
      }

      const capturedAt = now;
      this.lastSampleWallTime = capturedAt;
      const incomingEntry: TimelineEntry = {
        sample: normalizedSample,
        nativeMeta,
        sequence: this.nextTimelineSequence++,
      };
      const lastEntry = this.timelineEntries[this.timelineEntries.length - 1];

      if (!lastEntry || compareTimelineEntries(lastEntry, incomingEntry) < 0) {
        this.timelineEntries.push(incomingEntry);
        const { statistics: stats, acceptedPoint } = this.statsAccumulator.pushSample(
          normalizedSample,
          capturedAt
        );
        const checkpoint = applyJourneyStatistics(this.activeMeta, stats);
        this.capturedSamples.push({ sample: normalizedSample, capturedAt, checkpoint, nativeMeta });
        const nextRaw = [...this.state.rawSamples, normalizedSample];
        const nextFiltered = acceptedPoint
          ? [...this.state.filteredPoints, acceptedPoint]
          : this.state.filteredPoints;
        this.activeMeta = checkpoint;
        this.emit({
          latestSample: normalizedSample,
          rawSamples: nextRaw,
          filteredPoints: nextFiltered,
          distanceMeters: stats.distanceMeters,
          elapsedMs: stats.durationMs,
          currentSpeedMps: normalizedSample.speed,
          averageSpeedMps: stats.averageSpeedMps,
          error: null,
          isSignalLost: false,
        });
        void this.drainWrites().catch(() => {});
        return;
      }

      const insertIndex = this.timelineEntries.findIndex(
        (existing) => compareTimelineEntries(existing, incomingEntry) > 0
      );
      if (insertIndex === -1) {
        this.timelineEntries.push(incomingEntry);
      } else {
        this.timelineEntries.splice(insertIndex, 0, incomingEntry);
      }
      const nextRaw = this.timelineEntries.map((entry) => entry.sample);
      const version = this.activeMeta.statisticsVersion ?? CURRENT_STATISTICS_VERSION;
      const { accumulator: reseeded, statistics: stats } = IncrementalJourneyStats.fromSamples(
        nextRaw,
        this.activeMeta.startedAt,
        now,
        version
      );
      this.statsAccumulator = reseeded;

      const checkpoint = applyJourneyStatistics(this.activeMeta, stats);
      const latestEntry = this.timelineEntries[this.timelineEntries.length - 1];
      this.capturedSamples.push({ sample: normalizedSample, capturedAt, checkpoint, nativeMeta });
      this.activeMeta = checkpoint;
      this.emit({
        latestSample: latestEntry.sample,
        rawSamples: nextRaw,
        filteredPoints: stats.filteredPoints,
        distanceMeters: stats.distanceMeters,
        elapsedMs: stats.durationMs,
        currentSpeedMps: latestEntry.sample.speed,
        averageSpeedMps: stats.averageSpeedMps,
        error: null,
        isSignalLost: false,
      });
      void this.drainWrites().catch(() => {});
      return;
    }

    if (this.seenAheadTimestamps.has(sample.timestamp)) return;
    const normalizedSample = clampFutureToleranceSample(sample, now);

    if (this.state.latestSample && normalizedSample.timestamp <= this.state.latestSample.timestamp) {
      return;
    }

    if (sample.timestamp > now) {
      this.seenAheadTimestamps.add(sample.timestamp);
    }
    for (const ts of this.seenAheadTimestamps) {
      if (ts <= normalizedSample.timestamp) this.seenAheadTimestamps.delete(ts);
    }
    const capturedAt = now;
    this.lastSampleWallTime = capturedAt;

    // Normal chronological sample (99.99% of live updates)
    const { statistics: stats, acceptedPoint } = this.statsAccumulator.pushSample(normalizedSample, capturedAt);
    const checkpoint = applyJourneyStatistics(this.activeMeta, stats);
    this.timelineEntries.push({
      sample: normalizedSample,
      sequence: this.nextTimelineSequence++,
    });
    this.capturedSamples.push({ sample: normalizedSample, capturedAt, checkpoint });
    const nextRaw = [...this.state.rawSamples, normalizedSample];
    const nextFiltered = acceptedPoint
      ? [...this.state.filteredPoints, acceptedPoint]
      : this.state.filteredPoints;
    this.activeMeta = checkpoint;
    this.emit({
      latestSample: normalizedSample,
      rawSamples: nextRaw,
      filteredPoints: nextFiltered,
      distanceMeters: stats.distanceMeters,
      elapsedMs: stats.durationMs,
      currentSpeedMps: normalizedSample.speed,
      averageSpeedMps: stats.averageSpeedMps,
      error: null,
      isSignalLost: false,
    });
    void this.drainWrites().catch(() => {});
  }

  private drainWrites(): Promise<void> {
    if (this.drainPromise) return this.drainPromise;
    const operation = (async () => {
      while (this.activeMeta && this.persistedRevision < this.capturedSamples.length) {
        const ordinal = this.persistedRevision;
        const captured = this.capturedSamples[ordinal];
        await this.storage.appendSampleAndMeta(
          this.activeMeta.id,
          ordinal,
          captured.capturedAt,
          captured.sample,
          captured.checkpoint,
          captured.nativeMeta
        );
        this.persistedRevision++;
        this.activeMeta = {
          ...this.activeMeta,
          sampleRevision: this.persistedRevision,
          sampleCount: this.persistedRevision,
        };
        this.emit({ persistedSampleCount: this.persistedRevision, persistenceError: null });
      }
    })();
    this.drainPromise = operation;
    void operation.finally(() => {
      if (this.drainPromise === operation) this.drainPromise = null;
    }).catch(() => {});
    return operation.catch((error) => {
      const message = error instanceof Error ? error.message : 'Failed to persist GPS samples.';
      this.emit({ persistenceError: message });
      throw error;
    });
  }

  private handleAvailabilityChanged(available: boolean, generation: number): void {
    if (!this.callbackGateOpen || generation !== this.activeWatchGeneration) return;
    this.providerReportedUnavailable = !available;
    const now = this.now();
    if (available) {
      const hasPermissionError =
        this.state.permissionStatus === 'denied' ||
        this.state.error?.code === 'PERMISSION_DENIED';
      const hasProlongedSilence =
        this.state.isSignalLost &&
        now - this.lastSampleWallTime > SIGNAL_LOST_WATCHDOG_MS;
      if (hasPermissionError || hasProlongedSilence) {
        return;
      }
      const clearTransientSignalError =
        this.state.error?.code === 'POSITION_UNAVAILABLE';
      this.emit({
        isSignalLost: false,
        ...(clearTransientSignalError ? { error: null } : {}),
      });
      return;
    }

    const withinRecentValidFixGrace =
      this.lastSampleWallTime > 0 &&
      now - this.lastSampleWallTime <= AVAILABILITY_LOSS_GRACE_MS;
    if (!withinRecentValidFixGrace && !this.state.isSignalLost) {
      this.emit({ isSignalLost: true });
    }
  }

  private handleWatchError(gpsError: GpsError, generation: number): void {
    if (!this.callbackGateOpen || generation !== this.activeWatchGeneration) return;
    if (this.managedWatchHandle !== null) {
      if (gpsError.code === 'PERMISSION_DENIED') {
        this.emit({ permissionStatus: 'denied', isSignalLost: true, error: gpsError });
        return;
      }
      this.emit({ isSignalLost: true, error: gpsError });
      return;
    }
    if (gpsError.code === 'PERMISSION_DENIED') {
      this.emit({ permissionStatus: 'denied', error: gpsError });
      if (this.state.phase !== 'stopping') {
        void this.stopTracking().catch(() => {});
      }
      return;
    }
    this.emit({ isSignalLost: true, error: gpsError });
  }

  private handleExternalStop(
    event: ExternalNativeStopEvent,
    generation: number
  ): Promise<Journey | null> {
    if (this.stopPromise) return this.stopPromise;
    if (
      !this.callbackGateOpen ||
      generation !== this.activeWatchGeneration ||
      !this.activeMeta ||
      !['recording', 'error', 'stopping'].includes(this.state.phase)
    ) {
      return Promise.resolve(null);
    }

    this.stopInitiated = true;
    this.sessionGeneration++;
    this.pendingStopOutcome = event;
    this.emit({ phase: 'stopping' });
    this.clearTimers();

    const operation = this.finishStop(event);
    this.stopPromise = operation;
    void operation
      .finally(() => {
        if (this.stopPromise === operation) this.stopPromise = null;
      })
      .catch(() => {});
    return operation;
  }

  stopTracking(customName?: string): Promise<Journey | null> {
    if (this.stopPromise) return this.stopPromise;
    if (this.state.phase === 'requesting-permission') {
      // Cancel an in-flight location request. Its completion observes the generation change.
      this.callbackGateOpen = false;
      this.activeWatchGeneration = null;
      this.stopInitiated = false;
      this.sessionGeneration++;
      this.startInFlight = false;
      this.emit({ phase: 'idle', error: null, persistenceError: null });
      const pendingLease = this.pendingOwnershipLease;
      if (this.pendingJourneyCreationId) return Promise.resolve(null);
      this.pendingOwnershipLease = null;
      return pendingLease
        ? pendingLease.release().then(() => null).catch((error) => {
            this.emit({ phase: 'error', persistenceError: `Could not release recording ownership: ${error instanceof Error ? error.message : 'unknown error'}` });
            throw error;
          })
        : Promise.resolve(null);
    }
    if (!this.activeMeta || !['recording', 'error', 'stopping'].includes(this.state.phase)) return Promise.resolve(null);

    this.stopInitiated = true;
    this.sessionGeneration++;
    this.emit({ phase: 'stopping' });
    this.clearTimers();
    if (!this.managedWatchHandle) {
      // Non-managed shutdown order: close the gate synchronously, then stop GPS, then drain.
      this.callbackGateOpen = false;
      this.activeWatchGeneration = null;
      try {
        this.stopWatchFn?.();
      } catch (error) {
        this.emit({ persistenceError: `GPS watch cleanup failed: ${error instanceof Error ? error.message : 'unknown error'}` });
      }
      this.stopWatchFn = null;
    }
    if (customName?.trim()) this.customFinalName = customName.trim();
    const operation = this.finishStop(this.pendingStopOutcome ?? undefined);
    this.stopPromise = operation;
    void operation.finally(() => {
      if (this.stopPromise === operation) this.stopPromise = null;
    }).catch(() => {});
    return operation;
  }

  private async finishStop(externalEvent?: ExternalNativeStopEvent): Promise<Journey | null> {
    try {
      let stopOutcome: ExternalNativeStopEvent | undefined =
        externalEvent ?? this.pendingStopOutcome ?? undefined;
      if (this.managedWatchHandle) {
        const handle = this.managedWatchHandle;
        const drainedOutcome = await handle.stopAndDrain();
        if (drainedOutcome && typeof drainedOutcome === 'object') {
          stopOutcome = drainedOutcome;
          this.pendingStopOutcome = drainedOutcome;
        }
        this.callbackGateOpen = false;
        this.activeWatchGeneration = null;
        handle.dispose();
        this.managedWatchHandle = null;
        this.stopWatchFn = null;
      }

      if (stopOutcome?.status === 'recording') {
        await this.drainWrites().catch(() => {});
        if (stopOutcome.isActiveInService && this.activeMeta && this.state.source === 'gps') {
          const activeId = this.activeMeta.id;
          let maxNativeSampleId = 0;
          for (const id of this.seenNativeSampleIds) {
            if (id > maxNativeSampleId) maxNativeSampleId = id;
          }
          const generation = ++this.sessionGeneration;
          this.stopInitiated = false;
          this.pendingStopOutcome = null;
          const providerForReattach =
            this.liveProvider instanceof WaylineNativeGpsProvider
              ? this.liveProvider
              : waylineNativeGpsProvider;
          let managedBufferReady = false;
          const bufferedSamples: Array<{ sample: GpsSample; meta?: NativeSampleIdentity }> = [];
          const bufferedErrors: GpsError[] = [];
          const bufferedAvailability: boolean[] = [];
          const bufferedExternalStops: ExternalNativeStopEvent[] = [];

          try {
            const reattachedHandle = await providerForReattach.reattachManagedWatch(
              {
                sessionId: activeId,
                initialAfterSampleId: maxNativeSampleId,
                seenNativeSampleIds: this.seenNativeSampleIds,
                seenNativeSampleKeys: this.seenNativeSampleKeys,
                lastObservedSampleCount: this.persistedRevision,
              },
              {
                onSample: (sample, meta) => {
                  if (!managedBufferReady) {
                    bufferedSamples.push({ sample, meta });
                    return;
                  }
                  this.handleIncomingSample(sample, generation, meta);
                },
                onError: (error) => {
                  if (!managedBufferReady) {
                    bufferedErrors.push(error);
                    return;
                  }
                  this.handleWatchError(error, generation);
                },
                onAvailabilityChanged: (available) => {
                  if (!managedBufferReady) {
                    bufferedAvailability.push(available);
                    return;
                  }
                  this.handleAvailabilityChanged(available, generation);
                },
                onExternalStop: (event) => {
                  if (!managedBufferReady) {
                    bufferedExternalStops.push(event);
                    return;
                  }
                  void this.handleExternalStop(event, generation).catch(() => {});
                },
              }
            );
            this.managedWatchHandle = reattachedHandle;
            this.stopWatchFn = () => reattachedHandle.dispose();
            this.callbackGateOpen = true;
            this.activeWatchGeneration = generation;
            this.emit({
              phase: 'recording',
              error: stopOutcome.error ?? null,
              persistenceError: null,
              finalizationPending: false,
            });
            this.startTimers();
            managedBufferReady = true;
            for (const available of bufferedAvailability) {
              this.handleAvailabilityChanged(available, generation);
            }
            for (const item of bufferedSamples) {
              this.handleIncomingSample(item.sample, generation, item.meta);
            }
            for (const err of bufferedErrors) {
              this.handleWatchError(err, generation);
            }
            const nextExternalStop = bufferedExternalStops.at(-1);
            if (nextExternalStop) {
              return await this.handleExternalStop(nextExternalStop, generation);
            }
            return null;
          } catch (reattachError) {
            const surfaceError = stopOutcome.error ?? toGpsError(reattachError);
            this.emit({
              phase: 'error',
              error: surfaceError,
              persistenceError: null,
              finalizationPending: false,
            });
            return null;
          }
        }

        const surfaceError = stopOutcome.error ?? {
          code: 'UNKNOWN' as const,
          message: 'Native tracking ended before the session could be finalized.',
          timestamp: this.now(),
        };
        await this.releaseOwnership();
        this.resetAfterSave();
        this.emit({
          phase: 'error',
          permissionStatus:
            surfaceError.code === 'PERMISSION_DENIED'
              ? 'denied'
              : this.state.permissionStatus,
          error: surfaceError,
          persistenceError: null,
        });
        return null;
      }

      await this.drainWrites();
      if (!this.activeMeta) return null;
      if (this.persistedRevision !== this.capturedSamples.length) throw new StorageConflictError('Persisted sample revision does not match the frozen recording sequence.');

      const isInterrupted =
        stopOutcome?.status === 'interrupted' ||
        (stopOutcome?.status === 'unknown' && Boolean(stopOutcome.error));

      if (isInterrupted) {
        const interruptedEndedAt =
          stopOutcome?.endedAt !== null &&
          stopOutcome?.endedAt !== undefined &&
          Number.isFinite(stopOutcome.endedAt)
            ? Math.max(this.activeMeta.startedAt, stopOutcome.endedAt)
            : this.now();
        const journey = await this.storage.finalizeInterruptedJourney(
          this.activeMeta.id,
          interruptedEndedAt,
          this.customFinalName
        );
        this.notifyJourneyFinalized(journey);
        await this.releaseOwnership();
        this.resetAfterSave();
        if (stopOutcome?.error) {
          this.emit({
            phase: 'error',
            permissionStatus:
              stopOutcome.error.code === 'PERMISSION_DENIED'
                ? 'denied'
                : this.state.permissionStatus,
            error: stopOutcome.error,
          });
        }
        return journey;
      }

      const authoritativeEndedAt =
        stopOutcome?.status === 'completed' &&
        stopOutcome.endedAt !== null &&
        Number.isFinite(stopOutcome.endedAt)
          ? Math.max(this.activeMeta.startedAt, stopOutcome.endedAt)
          : null;

      this.finalizationToken ??= makeJourneyId();
      this.finalizationBoundary ??= authoritativeEndedAt ?? this.now();
      const token = this.finalizationToken;
      const boundary = this.finalizationBoundary;
      await this.storage.beginFinalization(this.activeMeta.id, token, this.persistedRevision, boundary);
      this.activeMeta = { ...this.activeMeta, status: 'finalizing', finalizationToken: token };

      const snapshot = await this.storage.getJourneySnapshot(this.activeMeta.id);
      if (!snapshot || snapshot.records.length !== this.persistedRevision || snapshot.metadata.sampleRevision !== this.persistedRevision) {
        throw new StorageConflictError('Persisted sample set changed during finalization.');
      }
      const stats = calculateJourneyStatistics(
        snapshot.rawSamples,
        snapshot.metadata.startedAt,
        boundary,
        snapshot.metadata.statisticsVersion ?? CURRENT_STATISTICS_VERSION
      );
      const finalMeta = {
        ...applyJourneyStatistics(snapshot.metadata, stats),
        name: this.customFinalName || snapshot.metadata.name,
        endedAt: boundary,
        status: 'completed' as const,
        sampleRevision: this.persistedRevision,
        sampleCount: this.persistedRevision,
        finalizationToken: token,
      };
      await this.storage.finalizeJourney(finalMeta, token, this.persistedRevision);
      const journey: Journey = { ...finalMeta, rawSamples: snapshot.rawSamples };
      this.notifyJourneyFinalized(journey);
      await this.releaseOwnership();
      this.resetAfterSave();
      return journey;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to finalize journey.';
      this.emit({ phase: 'error', persistenceError: message, finalizationPending: this.persistedRevision === this.capturedSamples.length });
      throw error;
    }
  }

  private resetAfterSave(): void {
    this.activeMeta = null;
    this.statsAccumulator = null;
    this.capturedSamples = [];
    this.timelineEntries = [];
    this.nextTimelineSequence = 0;
    this.persistedRevision = 0;
    this.pendingStopOutcome = null;
    this.finalizationToken = null;
    this.finalizationBoundary = null;
    this.customFinalName = undefined;
    this.callbackGateOpen = false;
    this.activeWatchGeneration = null;
    this.stopInitiated = false;
    this.providerReportedUnavailable = false;
    this.managedWatchHandle = null;
    this.seenAheadTimestamps.clear();
    this.seenNativeSampleIds.clear();
    this.seenNativeSampleKeys.clear();
    this.emit({
      phase: 'idle', activeJourneyId: null, activeJourneyName: null, startedAt: null,
      elapsedMs: 0, distanceMeters: 0, currentSpeedMps: null, averageSpeedMps: null,
      rawSamples: [], filteredPoints: [], persistedSampleCount: 0,
      persistenceError: null, finalizationPending: false, isSignalLost: false, error: null,
    });
  }

  retryPersistence(): Promise<Journey | null> {
    if (!this.activeMeta) return Promise.resolve(null);
    if (this.emptyCancellationPendingId) {
      return this.retryEmptyCancellation();
    }
    if (this.callbackGateOpen && !this.stopInitiated) {
      this.emit({ persistenceError: null });
      return this.drainWrites().then(() => null);
    }
    return this.stopTracking();
  }

  private async retryEmptyCancellation(): Promise<null> {
    const id = this.emptyCancellationPendingId;
    if (!id) return null;
    try {
      await this.storage.cancelEmptyRecording(id);
      this.emptyCancellationPendingId = null;
      await this.releaseOwnership();
      this.activeMeta = null;
      this.resetAfterSave();
      return null;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to clean up the canceled start.';
      this.emit({ phase: 'error', persistenceError: `The canceled start is still stored and can be retried: ${message}` });
      throw error;
    }
  }

  private async releaseOwnership(): Promise<void> {
    const lease = this.ownershipLease;
    this.ownershipLease = null;
    if (lease) await lease.release();
  }

  private async releasePendingOwnership(lease: RecordingLockLease): Promise<void> {
    if (this.pendingOwnershipLease === lease) this.pendingOwnershipLease = null;
    await lease.release();
  }

  cleanup(): void {
    this.callbackGateOpen = false;
    this.activeWatchGeneration = null;
    this.stopInitiated = false;
    this.providerReportedUnavailable = false;
    this.sessionGeneration++;
    this.managedWatchHandle = null;
    this.stopWatchFn?.();
    this.stopWatchFn = null;
    this.clearTimers();
    this.timelineEntries = [];
    this.nextTimelineSequence = 0;
    this.seenAheadTimestamps.clear();
    this.seenNativeSampleIds.clear();
    this.seenNativeSampleKeys.clear();
  }
}

export const trackingEngine = new TrackingEngine();
