package com.wayline.gps.tracking.service

import androidx.annotation.GuardedBy
import com.wayline.gps.tracking.db.GroupRideLocalStatus
import com.wayline.gps.tracking.db.GroupRideMetadataUpdate
import com.wayline.gps.tracking.db.GroupRideRecord
import com.wayline.gps.tracking.db.GroupRideRepository
import com.wayline.gps.tracking.db.NewGroupRideRecord
import com.wayline.gps.tracking.db.NewTrackingSession
import com.wayline.gps.tracking.db.SessionConflictException
import com.wayline.gps.tracking.db.SessionNotFoundException
import com.wayline.gps.tracking.db.TrackingRepository
import com.wayline.gps.tracking.db.TrackingSession
import com.wayline.gps.tracking.db.TrackingSessionSource
import com.wayline.gps.tracking.db.TrackingSessionStatus
import com.wayline.gps.tracking.db.TrackingStorageException
import com.google.android.gms.location.Granularity
import com.google.android.gms.location.Priority
import com.wayline.gps.tracking.location.FusedLocationEngine
import com.wayline.gps.tracking.location.LocationAvailabilityStatus
import com.wayline.gps.tracking.location.LocationEngineConfig
import com.wayline.gps.tracking.location.LocationEngineError
import com.wayline.gps.tracking.location.LocationEngineListener
import com.wayline.gps.tracking.location.LocationEngineStartResult
import com.wayline.gps.tracking.location.LocationPermissionChecker
import com.wayline.gps.tracking.location.TrackingConsumerId
import kotlinx.coroutines.sync.withLock
import com.wayline.gps.tracking.location.LocationSampleMapper
import com.wayline.gps.tracking.location.NativeLocationMeasurement
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.withTimeoutOrNull
import kotlin.math.roundToLong

/**
 * Coordinates native Fused Location collection, Room session/sample persistence,
 * duplicate/concurrent start protection, post-stop write prevention, and clean teardown.
 */
class TrackingServiceController(
    private val repository: TrackingRepository,
    private val locationEngine: FusedLocationEngine,
    private val permissionChecker: LocationPermissionChecker,
    private val serviceScope: CoroutineScope,
    private val stateRegistry: TrackingServiceStateRegistry = TrackingServiceStateRegistry,
    private val clockMs: () -> Long = { System.currentTimeMillis() },
    private val onNotificationUpdate: (sessionName: String?, sampleCount: Int, isLocationAvailable: Boolean) -> Unit = { _, _, _ -> },
    private val onFatalInterruption: (TrackingServiceError) -> Unit = {},
    private val configStore: TrackingConfigStore = InMemoryTrackingConfigStore(),
    private val lifecycleCoordinator: TrackingLifecycleCoordinator = TrackingLifecycleCoordinator.shared,
    private val onLiveShareEngineTerminated: (LocationEngineError) -> Unit = {},
    private val groupRideRepository: GroupRideRepository? = null,
    private val onGroupRideNotificationUpdate: (rideName: String?, sampleCount: Int, isLocationAvailable: Boolean) -> Unit = { _, _, _ -> },
    private val groupRideStateRegistry: GroupRideRecordingStateRegistry = GroupRideRecordingStateRegistry.shared,
    private val onGroupRideEngineTerminated: (LocationEngineError) -> Unit = {}
) {
    private val stateLock = Any()
    private val lifecycleMutex: Mutex
        get() = lifecycleCoordinator.lifecycleMutex
    private val writeMutex = Mutex()
    private val groupRideWriteMutex = Mutex()

    @GuardedBy("stateLock")
    private var phase: TrackingServicePhase = TrackingServicePhase.IDLE

    @GuardedBy("stateLock")
    private var activeSessionId: String? = null

    @GuardedBy("stateLock")
    private var activeSessionName: String? = null

    @GuardedBy("stateLock")
    private var activeSessionStartedAtMs: Long = 0L

    @GuardedBy("stateLock")
    private var acceptingSamplesForSessionId: String? = null

    @GuardedBy("stateLock")
    private var drainingWritesForSessionId: String? = null

    @GuardedBy("stateLock")
    private var writeGeneration: Long = 0L

    @GuardedBy("stateLock")
    private val pendingAcceptedWrites = LinkedHashSet<CompletableDeferred<Unit>>()

    @GuardedBy("stateLock")
    private var persistedSampleCount: Int = 0

    @GuardedBy("stateLock")
    private var stopRequestedBeforeStartFinished: Boolean = false

    @GuardedBy("stateLock")
    private var pendingStopTargetStatus: TrackingSessionStatus? = null

    @GuardedBy("stateLock")
    private var activeStopCompletion: CompletableDeferred<SessionStopOutcome>? = null

    @GuardedBy("stateLock")
    private var completedStopDuringStartSessionId: String? = null

    @GuardedBy("stateLock")
    private var completedStopDuringStartOutcome: SessionStopOutcome? = null

    // Independent Group Ride local recording state sharing the single FusedLocationEngine.
    @GuardedBy("stateLock")
    private var activeGroupRideId: String? = null

    @GuardedBy("stateLock")
    private var activeGroupRideLocalRecordId: String? = null

    @GuardedBy("stateLock")
    private var activeGroupRideParticipantUserId: String? = null

    @GuardedBy("stateLock")
    private var activeGroupRideTrackingSessionId: String? = null

    @GuardedBy("stateLock")
    private var activeGroupRideName: String? = null

    @GuardedBy("stateLock")
    private var activeGroupRideSampleCount: Int = 0

    @GuardedBy("stateLock")
    private var acceptingGroupRideSamplesForLocalId: String? = null

    @GuardedBy("stateLock")
    private var groupRideWriteGeneration: Long = 0L

    @Volatile
    private var groupRideLivePublisherObserver: LocationEngineListener? = null

    fun setGroupRideLivePublisherObserver(observer: LocationEngineListener?) {
        groupRideLivePublisherObserver = observer
    }

    @GuardedBy("stateLock")
    private val pendingGroupRideWrites = LinkedHashSet<CompletableDeferred<Unit>>()

    // Independent live-sharing consumers sharing the single FusedLocationEngine.
    @GuardedBy("stateLock")
    private val liveShareConsumers = linkedMapOf<TrackingConsumerId, LocationEngineListener>()

    @GuardedBy("stateLock")
    private var sharedEngineObserverHandle: AutoCloseable? = null

    private val sharedEngineForwarder = object : LocationEngineListener {
        private fun targetsSnapshot(): List<LocationEngineListener> = synchronized(stateLock) {
            liveShareConsumers.values.distinctBy { System.identityHashCode(it) }
        }

        override fun onLocationMeasurement(measurement: NativeLocationMeasurement) {
            targetsSnapshot().forEach { it.onLocationMeasurement(measurement) }
        }

        override fun onAvailabilityChanged(status: LocationAvailabilityStatus) {
            targetsSnapshot().forEach { it.onAvailabilityChanged(status) }
        }

        override fun onError(error: LocationEngineError) {
            targetsSnapshot().forEach { it.onError(error) }
        }
    }

    private val engineListener = object : LocationEngineListener {
        override fun onLocationMeasurement(measurement: NativeLocationMeasurement) {
            handleIncomingMeasurement(measurement)
            handleGroupRideMeasurement(measurement)
        }

        override fun onAvailabilityChanged(status: LocationAvailabilityStatus) {
            handleAvailabilityChange(status)
        }

        override fun onError(error: LocationEngineError) {
            handleEngineError(error)
        }
    }

    init {
        locationEngine.setListener(engineListener)
    }

    suspend fun startSharedLocation(observer: LocationEngineListener): LocationEngineStartResult =
        startLiveShareConsumer(
            consumerId = TrackingConsumerId.CHAT_LIVE_SHARE,
            observer = observer,
            config = DEFAULT_CHAT_LIVE_SHARE_CONFIG
        )

    suspend fun stopSharedLocation() {
        stopLiveShareConsumer(TrackingConsumerId.CHAT_LIVE_SHARE)
    }

    /**
     * Registers or updates an independent live-sharing consumer ([TrackingConsumerId.CHAT_LIVE_SHARE]
     * or [TrackingConsumerId.FAMILY_LIVE_SHARE]) on the unified fused GPS engine without disturbing
     * local-only route recording or any other consumer.
     */
    suspend fun startLiveShareConsumer(
        consumerId: TrackingConsumerId,
        observer: LocationEngineListener,
        config: LocationEngineConfig = defaultConfigForConsumer(consumerId)
    ): LocationEngineStartResult = lifecycleMutex.withLock {
        require(consumerId == TrackingConsumerId.CHAT_LIVE_SHARE || consumerId == TrackingConsumerId.FAMILY_LIVE_SHARE) {
            "Consumer $consumerId must not be registered via startLiveShareConsumer."
        }
        val previousConsumerListener: LocationEngineListener?
        synchronized(stateLock) {
            previousConsumerListener = liveShareConsumers[consumerId]
            liveShareConsumers[consumerId] = observer
            if (sharedEngineObserverHandle == null) {
                sharedEngineObserverHandle = locationEngine.addListener(sharedEngineForwarder)
            }
        }

        when (val result = locationEngine.acquireConsumer(consumerId, config)) {
            is LocationEngineStartResult.Started -> result
            is LocationEngineStartResult.Rejected -> {
                synchronized(stateLock) {
                    if (previousConsumerListener != null) {
                        liveShareConsumers[consumerId] = previousConsumerListener
                    } else {
                        liveShareConsumers.remove(consumerId)
                    }
                    if (liveShareConsumers.isEmpty()) {
                        sharedEngineObserverHandle?.close()
                        sharedEngineObserverHandle = null
                    }
                }
                result
            }
        }
    }

    /** Stops only the specified live-sharing consumer; other consumers keep the engine alive. */
    suspend fun stopLiveShareConsumer(consumerId: TrackingConsumerId) {
        lifecycleMutex.withLock {
            val hadConsumer = synchronized(stateLock) {
                val removed = liveShareConsumers.remove(consumerId) != null
                if (liveShareConsumers.isEmpty()) {
                    sharedEngineObserverHandle?.close()
                    sharedEngineObserverHandle = null
                }
                removed
            }
            if (hadConsumer || consumerId in locationEngine.getActiveConsumerIds()) {
                locationEngine.releaseConsumer(consumerId)
            }
        }
    }

    /**
     * Reconciles the unified location request precision when location permissions change
     * (e.g. approximate -> precise in OS Settings) without restarting active tracking/sharing.
     */
    suspend fun reconcileLocationPermissionPrecision(): LocationEngineConfig? = lifecycleMutex.withLock {
        if (!hasAnyLocationOwner() || !permissionChecker.hasLocationPermission()) {
            return@withLock null
        }
        locationEngine.reconcileActiveRequest()
    }

    private fun stopEngineImmediatelyIfUnowned() {
        val shouldStop = synchronized(stateLock) {
            liveShareConsumers.isEmpty() &&
                phase != TrackingServicePhase.RECORDING &&
                phase != TrackingServicePhase.STARTING &&
                activeGroupRideLocalRecordId == null
        }
        if (shouldStop) locationEngine.stop()
    }

    fun hasSharedLocationOwner(): Boolean = synchronized(stateLock) {
        liveShareConsumers.isNotEmpty()
    }

    fun hasLiveShareConsumer(consumerId: TrackingConsumerId): Boolean = synchronized(stateLock) {
        liveShareConsumers.containsKey(consumerId)
    }

    fun isRouteRecordingActive(): Boolean = synchronized(stateLock) {
        phase == TrackingServicePhase.STARTING || phase == TrackingServicePhase.RECORDING
    }

    fun isGroupRideRecordingActive(): Boolean = synchronized(stateLock) {
        activeGroupRideLocalRecordId != null
    }

    fun activeGroupRideInfo(): Triple<String?, String?, Int> = synchronized(stateLock) {
        Triple(activeGroupRideId, activeGroupRideName, activeGroupRideSampleCount)
    }

    fun activeGroupRideIdentity(): Triple<String?, String?, String?> = synchronized(stateLock) {
        Triple(activeGroupRideLocalRecordId, activeGroupRideParticipantUserId, activeGroupRideTrackingSessionId)
    }

    fun hasAnyLocationOwner(): Boolean = synchronized(stateLock) {
        liveShareConsumers.isNotEmpty() ||
            phase == TrackingServicePhase.STARTING ||
            phase == TrackingServicePhase.RECORDING ||
            activeGroupRideLocalRecordId != null
    }

    suspend fun startGroupRideRecording(
        input: NewGroupRideRecord,
        config: LocationEngineConfig = DEFAULT_GROUP_RIDE_RECORDING_CONFIG
    ): LocationEngineStartResult = lifecycleMutex.withLock {
        val repo = groupRideRepository
            ?: return@withLock LocationEngineStartResult.Rejected(
                LocationEngineError.InvalidConfiguration("GroupRideRepository is not configured.")
            )
        if (!permissionChecker.hasLocationPermission()) {
            val msg = "Location permission is required for Group Ride GPS recording."
            groupRideStateRegistry.update {
                it.copy(
                    activeRideId = null,
                    activeLocalRecordId = null,
                    activeParticipantUserId = null,
                    activeTrackingSessionId = null,
                    phase = GroupRideRecordingStatusSnapshot.PHASE_PERMISSION_MISSING,
                    isLocationAvailable = false,
                    lastError = msg
                )
            }
            return@withLock LocationEngineStartResult.Rejected(
                LocationEngineError.PermissionDenied(msg)
            )
        }
        val cleanedRideId = input.rideId.trim()
        val cleanedUserId = input.participantUserId.trim()
        val previousActiveLocalId = synchronized(stateLock) { activeGroupRideLocalRecordId }
        val previousActiveRideId = synchronized(stateLock) { activeGroupRideId }
        val previousActiveUserId = synchronized(stateLock) { activeGroupRideParticipantUserId }
        val alreadyHoldingConsumer = TrackingConsumerId.GROUP_RIDE_RECORDING in locationEngine.getActiveConsumerIds()
        if (previousActiveLocalId != null &&
            (previousActiveRideId != cleanedRideId || previousActiveUserId != cleanedUserId)
        ) {
            // Account switch or ride switch: stop previous recording cleanly without deleting history.
            finalizeGroupRideInternalLocked(
                localRecordId = previousActiveLocalId,
                targetStatus = if (previousActiveUserId != cleanedUserId) {
                    GroupRideLocalStatus.INTERRUPTED
                } else {
                    GroupRideLocalStatus.COMPLETED
                }
            )
        }

        val record = try {
            repo.startOrResumeRecord(input)
        } catch (conflict: SessionConflictException) {
            val msg = conflict.message ?: "Group Ride '$cleanedRideId' has already completed."
            groupRideStateRegistry.update {
                it.copy(
                    activeRideId = if (it.activeRideId == cleanedRideId && it.activeParticipantUserId == cleanedUserId) null else it.activeRideId,
                    activeLocalRecordId = if (it.activeRideId == cleanedRideId && it.activeParticipantUserId == cleanedUserId) null else it.activeLocalRecordId,
                    activeParticipantUserId = if (it.activeRideId == cleanedRideId && it.activeParticipantUserId == cleanedUserId) null else it.activeParticipantUserId,
                    activeTrackingSessionId = if (it.activeRideId == cleanedRideId && it.activeParticipantUserId == cleanedUserId) null else it.activeTrackingSessionId,
                    phase = GroupRideRecordingStatusSnapshot.PHASE_STOPPED,
                    lastError = msg
                )
            }
            return@withLock LocationEngineStartResult.Rejected(
                LocationEngineError.AlreadyRunning(msg)
            )
        } catch (t: Throwable) {
            val msg = t.message ?: "Failed to initialize local Group Ride record."
            groupRideStateRegistry.update {
                it.copy(
                    phase = GroupRideRecordingStatusSnapshot.PHASE_ERROR,
                    lastError = msg
                )
            }
            return@withLock LocationEngineStartResult.Rejected(
                LocationEngineError.ProviderFailure(
                    message = msg,
                    cause = t
                )
            )
        }

        if (previousActiveLocalId == record.localRecordId && alreadyHoldingConsumer) {
            synchronized(stateLock) {
                activeGroupRideId = record.rideId
                activeGroupRideLocalRecordId = record.localRecordId
                activeGroupRideParticipantUserId = record.participantUserId
                activeGroupRideTrackingSessionId = record.trackingSessionId
                activeGroupRideName = record.name
                activeGroupRideSampleCount = record.sampleCount
                acceptingGroupRideSamplesForLocalId = record.localRecordId
            }
            val reconcileConfig = locationEngine.reconcileActiveRequest()
            groupRideStateRegistry.update {
                it.copy(
                    activeRideId = record.rideId,
                    activeLocalRecordId = record.localRecordId,
                    activeParticipantUserId = record.participantUserId,
                    activeTrackingSessionId = record.trackingSessionId,
                    phase = if (record.sampleCount > 0) {
                        GroupRideRecordingStatusSnapshot.PHASE_ACTIVE
                    } else {
                        GroupRideRecordingStatusSnapshot.PHASE_ACQUIRING
                    },
                    sampleCount = record.sampleCount,
                    isLocationAvailable = true,
                    locationServicesEnabled = true,
                    lastError = null
                )
            }
            onGroupRideNotificationUpdate(record.name, record.sampleCount, true)
            return@withLock LocationEngineStartResult.Started(
                config = reconcileConfig ?: config,
                locationServicesEnabled = true
            )
        }

        synchronized(stateLock) {
            activeGroupRideId = record.rideId
            activeGroupRideLocalRecordId = record.localRecordId
            activeGroupRideParticipantUserId = record.participantUserId
            activeGroupRideTrackingSessionId = record.trackingSessionId
            activeGroupRideName = record.name
            activeGroupRideSampleCount = record.sampleCount
            acceptingGroupRideSamplesForLocalId = record.localRecordId
            groupRideWriteGeneration += 1L
        }

        val result = locationEngine.acquireConsumer(TrackingConsumerId.GROUP_RIDE_RECORDING, config)
        when (result) {
            is LocationEngineStartResult.Started -> {
                val initialPhase = when {
                    !result.locationServicesEnabled -> GroupRideRecordingStatusSnapshot.PHASE_LOCATION_DISABLED
                    record.sampleCount > 0 -> GroupRideRecordingStatusSnapshot.PHASE_ACTIVE
                    else -> GroupRideRecordingStatusSnapshot.PHASE_ACQUIRING
                }
                groupRideStateRegistry.update {
                    it.copy(
                        activeRideId = record.rideId,
                        activeLocalRecordId = record.localRecordId,
                        activeParticipantUserId = record.participantUserId,
                        activeTrackingSessionId = record.trackingSessionId,
                        phase = initialPhase,
                        sampleCount = record.sampleCount,
                        lastSampleTimestampMs = record.checkpointCaptureAt,
                        isLocationAvailable = result.locationServicesEnabled,
                        locationServicesEnabled = result.locationServicesEnabled,
                        lastError = if (result.locationServicesEnabled) {
                            null
                        } else {
                            "Turn on device location services to record GPS points for this Group Ride."
                        }
                    )
                }
                onGroupRideNotificationUpdate(
                    record.name,
                    record.sampleCount,
                    result.locationServicesEnabled
                )
                result
            }
            is LocationEngineStartResult.Rejected -> {
                synchronized(stateLock) {
                    if (activeGroupRideLocalRecordId == record.localRecordId) {
                        acceptingGroupRideSamplesForLocalId = null
                        activeGroupRideId = null
                        activeGroupRideLocalRecordId = null
                        activeGroupRideParticipantUserId = null
                        activeGroupRideTrackingSessionId = null
                        activeGroupRideName = null
                        activeGroupRideSampleCount = 0
                        groupRideWriteGeneration += 1L
                    }
                }
                if (previousActiveLocalId != record.localRecordId) {
                    runCatching {
                        repo.finalizeRecord(
                            localRecordId = record.localRecordId,
                            status = GroupRideLocalStatus.INTERRUPTED,
                            endedAt = clockMs(),
                            expectedParticipantUserId = record.participantUserId
                        )
                    }
                }
                val rejectedPhase = when (result.error) {
                    is LocationEngineError.PermissionDenied ->
                        GroupRideRecordingStatusSnapshot.PHASE_PERMISSION_MISSING
                    is LocationEngineError.LocationServicesDisabled ->
                        GroupRideRecordingStatusSnapshot.PHASE_LOCATION_DISABLED
                    else -> GroupRideRecordingStatusSnapshot.PHASE_ERROR
                }
                groupRideStateRegistry.update {
                    it.copy(
                        activeRideId = null,
                        activeLocalRecordId = null,
                        activeParticipantUserId = record.participantUserId,
                        activeTrackingSessionId = null,
                        phase = rejectedPhase,
                        isLocationAvailable = false,
                        locationServicesEnabled = result.error !is LocationEngineError.LocationServicesDisabled,
                        lastError = result.error.message
                    )
                }
                result
            }
        }
    }

    suspend fun updateGroupRideRecordingMetadata(
        rideId: String,
        update: GroupRideMetadataUpdate,
        participantUserId: String? = null
    ): GroupRideRecord? = lifecycleMutex.withLock {
        val repo = groupRideRepository ?: return@withLock null
        val targetLocalId = synchronized(stateLock) {
            if (activeGroupRideId == rideId.trim() &&
                (participantUserId == null || activeGroupRideParticipantUserId == participantUserId.trim())
            ) {
                activeGroupRideLocalRecordId
            } else {
                null
            }
        } ?: if (!participantUserId.isNullOrBlank()) {
            repo.getRecord(rideId.trim(), participantUserId.trim())?.localRecordId
        } else {
            null
        } ?: return@withLock null

        val updated = runCatching {
            groupRideWriteMutex.withLock {
                repo.updateMetadata(
                    localRecordId = targetLocalId,
                    update = update,
                    expectedParticipantUserId = participantUserId
                )
            }
        }.getOrNull() ?: return@withLock null
        var shouldNotify = false
        synchronized(stateLock) {
            if (activeGroupRideLocalRecordId == updated.localRecordId) {
                activeGroupRideName = updated.name
                shouldNotify = true
            }
        }
        if (shouldNotify) {
            onGroupRideNotificationUpdate(updated.name, updated.sampleCount, true)
        }
        updated
    }

    suspend fun stopGroupRideRecording(
        rideId: String? = null,
        participantUserId: String? = null,
        targetStatus: GroupRideLocalStatus = GroupRideLocalStatus.COMPLETED,
        endedAtMs: Long? = null,
        terminalPhase: String = GroupRideRecordingStatusSnapshot.PHASE_STOPPED,
        terminalError: String? = null
    ): GroupRideRecord? = lifecycleMutex.withLock {
        val targetLocalId = synchronized(stateLock) {
            val currentLocalId = activeGroupRideLocalRecordId ?: return@withLock null
            if (rideId != null && activeGroupRideId != rideId.trim()) {
                return@withLock null
            }
            if (participantUserId != null && activeGroupRideParticipantUserId != participantUserId.trim()) {
                return@withLock null
            }
            currentLocalId
        }
        finalizeGroupRideInternalLocked(
            localRecordId = targetLocalId,
            targetStatus = targetStatus,
            endedAtMs = endedAtMs,
            terminalPhase = terminalPhase,
            terminalError = terminalError
        )
    }

    private suspend fun finalizeGroupRideInternalLocked(
        localRecordId: String,
        targetStatus: GroupRideLocalStatus,
        endedAtMs: Long? = null,
        terminalPhase: String = GroupRideRecordingStatusSnapshot.PHASE_STOPPED,
        terminalError: String? = null
    ): GroupRideRecord? {
        val ownerUserId = synchronized(stateLock) {
            if (activeGroupRideLocalRecordId == localRecordId) {
                acceptingGroupRideSamplesForLocalId = null
                activeGroupRideParticipantUserId
            } else {
                null
            }
        }
        if (TrackingConsumerId.GROUP_RIDE_RECORDING in locationEngine.getActiveConsumerIds()) {
            locationEngine.releaseConsumer(TrackingConsumerId.GROUP_RIDE_RECORDING)
        }
        awaitPendingGroupRideWrites()
        val now = clockMs()
        val resolvedEndedAt = endedAtMs?.takeIf { it > 0L } ?: now
        val finalized = groupRideRepository?.let { repo ->
            runCatching {
                groupRideWriteMutex.withLock {
                    repo.finalizeRecord(
                        localRecordId = localRecordId,
                        status = targetStatus,
                        endedAt = resolvedEndedAt,
                        updatedAt = maxOf(now, resolvedEndedAt),
                        expectedParticipantUserId = ownerUserId
                    )
                }
            }.getOrNull()
        }
        synchronized(stateLock) {
            if (activeGroupRideLocalRecordId == localRecordId) {
                activeGroupRideId = null
                activeGroupRideLocalRecordId = null
                activeGroupRideParticipantUserId = null
                activeGroupRideTrackingSessionId = null
                activeGroupRideName = null
                activeGroupRideSampleCount = 0
                acceptingGroupRideSamplesForLocalId = null
                groupRideWriteGeneration += 1L
            }
        }
        groupRideStateRegistry.update { prev ->
            prev.copy(
                activeRideId = null,
                activeLocalRecordId = null,
                activeParticipantUserId = ownerUserId ?: prev.activeParticipantUserId,
                activeTrackingSessionId = null,
                phase = terminalPhase,
                sampleCount = finalized?.sampleCount ?: prev.sampleCount,
                lastSampleTimestampMs = finalized?.checkpointCaptureAt ?: prev.lastSampleTimestampMs,
                isLocationAvailable = terminalPhase != GroupRideRecordingStatusSnapshot.PHASE_PERMISSION_MISSING &&
                    terminalPhase != GroupRideRecordingStatusSnapshot.PHASE_LOCATION_DISABLED,
                lastError = terminalError
            )
        }
        stopEngineImmediatelyIfUnowned()
        onGroupRideNotificationUpdate(null, 0, true)
        return finalized
    }

    fun getPhase(): TrackingServicePhase {
        synchronized(stateLock) {
            return phase
        }
    }

    fun getActiveSessionId(): String? {
        synchronized(stateLock) {
            return activeSessionId
        }
    }

    suspend fun startSession(request: TrackingStartRequest): SessionStartOutcome {
        val validRequest = try {
            request.validate()
        } catch (invalid: IllegalArgumentException) {
            val error = TrackingServiceError.InvalidStartRequest(
                message = invalid.message ?: "Invalid tracking start request.",
                cause = invalid
            )
            recordNonInterruptingError(error)
            return SessionStartOutcome.InvalidRequest(error)
        }

        // If an explicit stop is finishing concurrently, wait for it to drain instead of failing transiently.
        val stopInFlight = synchronized(stateLock) {
            if (phase == TrackingServicePhase.STOPPING) activeStopCompletion else null
        }
        stopInFlight?.await()

        return lifecycleMutex.withLock {
            val unresolvedErrorSessionId = synchronized(stateLock) {
                if (phase == TrackingServicePhase.ERROR) activeSessionId else null
            }
            if (unresolvedErrorSessionId != null) {
                if (validRequest.sessionId != unresolvedErrorSessionId) {
                    val hasPendingWrites = synchronized(stateLock) {
                        pendingAcceptedWrites.isNotEmpty()
                    }
                    if (hasPendingWrites) {
                        val conflict = TrackingServiceError.SessionConflict(
                            "Cannot start session '${validRequest.sessionId}' while session '$unresolvedErrorSessionId' still has unresolved pending sample writes."
                        )
                        return@withLock SessionStartOutcome.Failed(conflict)
                    }
                    val existingUnresolved = try {
                        repository.getSession(unresolvedErrorSessionId)
                    } catch (storage: TrackingStorageException) {
                        val persistenceError = TrackingServiceError.PersistenceFailure(
                            message = storage.message
                                ?: "Failed to verify unresolved session '$unresolvedErrorSessionId' before starting '${validRequest.sessionId}'.",
                            cause = storage
                        )
                        return@withLock SessionStartOutcome.Failed(persistenceError)
                    }
                    if (existingUnresolved != null && existingUnresolved.status.isUnfinished) {
                        val conflict = TrackingServiceError.SessionConflict(
                            "Cannot start session '${validRequest.sessionId}' while unresolved session '$unresolvedErrorSessionId' remains '${existingUnresolved.status.wireValue}'."
                        )
                        return@withLock SessionStartOutcome.Failed(conflict)
                    }
                } else {
                    try {
                        awaitPendingAcceptedWrites()
                    } catch (cancelled: CancellationException) {
                        if (!currentCoroutineContext().isActive) {
                            throw cancelled
                        }
                        val persistenceError = TrackingServiceError.PersistenceFailure(
                            message = "Pending sample writes for session '$unresolvedErrorSessionId' were cancelled before recovery.",
                            cause = cancelled
                        )
                        return@withLock SessionStartOutcome.Failed(persistenceError)
                    } catch (failure: Throwable) {
                        if (failure !is Exception) {
                            throw failure
                        }
                        val persistenceError = TrackingServiceError.PersistenceFailure(
                            message = failure.message
                                ?: "Pending sample writes for session '$unresolvedErrorSessionId' failed before recovery.",
                            cause = failure
                        )
                        return@withLock SessionStartOutcome.Failed(persistenceError)
                    }
                }
            }

            val requestedStartAtMs = synchronized(stateLock) {
                if (phase == TrackingServicePhase.STARTING || phase == TrackingServicePhase.RECORDING) {
                    val existingId = activeSessionId
                    if (existingId == validRequest.sessionId) {
                        return@withLock SessionStartOutcome.AlreadyActiveSameSession(existingId)
                    }
                    if (existingId != null) {
                        return@withLock SessionStartOutcome.AlreadyActiveDifferentSession(existingId)
                    }
                }
                if (phase == TrackingServicePhase.STOPPING) {
                    val conflict = TrackingServiceError.SessionConflict(
                        "Cannot start session '${validRequest.sessionId}' while previous session is still stopping."
                    )
                    return@withLock SessionStartOutcome.Failed(conflict)
                }
                val startTimestampMs = validRequest.createdAtMs ?: clockMs()
                phase = TrackingServicePhase.STARTING
                activeSessionId = validRequest.sessionId
                activeSessionName = validRequest.sessionName
                activeSessionStartedAtMs = startTimestampMs
                persistedSampleCount = 0
                acceptingSamplesForSessionId = null
                drainingWritesForSessionId = null
                writeGeneration += 1L
                stopRequestedBeforeStartFinished = false
                pendingStopTargetStatus = null
                completedStopDuringStartSessionId = null
                completedStopDuringStartOutcome = null
                stateRegistry.update {
                    it.copy(
                        phase = TrackingServicePhase.STARTING,
                        activeSessionId = validRequest.sessionId,
                        sampleCount = 0,
                        lastSampleTimestampMs = null,
                        isLocationAvailable = true,
                        lastError = null
                    )
                }
                startTimestampMs
            }

            if (!permissionChecker.hasLocationPermission()) {
                val error = TrackingServiceError.PermissionMissing(
                    "Location permission (ACCESS_FINE_LOCATION or ACCESS_COARSE_LOCATION) is required to start tracking."
                )
                recordStopOutcomeIfStopInFlight(validRequest.sessionId, SessionStopOutcome.NotRunning)
                resetToErrorLockedState(error)
                return@withLock SessionStartOutcome.Failed(error)
            }

            var createdNewSession = false
            val session = try {
                val existing = repository.getSession(validRequest.sessionId)
                if (existing != null) {
                    if (existing.status != TrackingSessionStatus.RECORDING) {
                        val conflict = TrackingServiceError.SessionConflict(
                            "Session '${validRequest.sessionId}' already exists with status '${existing.status.wireValue}' and cannot be restarted."
                        )
                        recordStopOutcomeIfStopInFlight(validRequest.sessionId, SessionStopOutcome.NotRunning)
                        resetToErrorLockedState(conflict)
                        return@withLock SessionStartOutcome.Failed(conflict)
                    }
                    if (!isNativeSession(existing)) {
                        val conflict = TrackingServiceError.SessionConflict(
                            "Session '${validRequest.sessionId}' is managed externally (${existing.source.wireValue}/${existing.providerKind}) and cannot be resumed by native tracking."
                        )
                        recordStopOutcomeIfStopInFlight(validRequest.sessionId, SessionStopOutcome.NotRunning)
                        resetToErrorLockedState(conflict)
                        return@withLock SessionStartOutcome.Failed(conflict)
                    }
                    existing
                } else {
                    val createdAt = requestedStartAtMs
                    createdNewSession = true
                    repository.createSession(
                        NewTrackingSession(
                            id = validRequest.sessionId,
                            name = validRequest.sessionName,
                            status = TrackingSessionStatus.RECORDING,
                            source = validRequest.source,
                            providerKind = NATIVE_PROVIDER_KIND,
                            createdAt = createdAt,
                            startedAt = createdAt,
                            updatedAt = createdAt
                        )
                    )
                }
            } catch (conflict: SessionConflictException) {
                val error = TrackingServiceError.SessionConflict(
                    message = conflict.message ?: "Tracking session '${validRequest.sessionId}' already exists.",
                    cause = conflict
                )
                recordStopOutcomeIfStopInFlight(validRequest.sessionId, SessionStopOutcome.NotRunning)
                resetToErrorLockedState(error)
                return@withLock SessionStartOutcome.Failed(error)
            } catch (storage: TrackingStorageException) {
                val error = TrackingServiceError.PersistenceFailure(
                    message = storage.message ?: "Failed to create or load tracking session '${validRequest.sessionId}'.",
                    cause = storage
                )
                recordStopOutcomeIfStopInFlight(validRequest.sessionId, SessionStopOutcome.NotRunning)
                resetToErrorLockedState(error)
                return@withLock SessionStartOutcome.Failed(error)
            }

            configStore.saveConfig(session.id, validRequest.locationConfig)

            synchronized(stateLock) {
                activeSessionName = session.name
                activeSessionStartedAtMs = session.startedAt
                persistedSampleCount = session.sampleCount
            }

            val cancelledBeforeEngine = synchronized(stateLock) {
                if (stopRequestedBeforeStartFinished) {
                    pendingStopTargetStatus ?: TrackingSessionStatus.INTERRUPTED
                } else {
                    null
                }
            }
            if (cancelledBeforeEngine != null) {
                val finalizeResult = finalizeSessionInRepository(
                    sessionId = session.id,
                    startedAtMs = session.startedAt,
                    targetStatus = cancelledBeforeEngine,
                    ignoreNotFound = true
                )
                if (finalizeResult.confirmedGoneOrTerminal) {
                    configStore.clearConfig(session.id)
                }
                recordStopOutcomeIfStopInFlight(
                    session.id,
                    SessionStopOutcome.Stopped(finalizeResult.session)
                )
                resetToIdleLockedState(clearTransientError = finalizeResult.error == null)
                return@withLock SessionStartOutcome.Cancelled("Tracking start was cancelled before location updates started.")
            }

            // Keep phase == STARTING and acceptingSamplesForSessionId == null until engine confirms Started.
            when (val engineResult = locationEngine.acquireConsumer(
                TrackingConsumerId.ROUTE_RECORDING,
                validRequest.locationConfig
            )) {
                is LocationEngineStartResult.Rejected -> {
                    synchronized(stateLock) {
                        acceptingSamplesForSessionId = null
                    }
                    val cancelledStatus = synchronized(stateLock) {
                        if (stopRequestedBeforeStartFinished) {
                            pendingStopTargetStatus ?: TrackingSessionStatus.INTERRUPTED
                        } else {
                            null
                        }
                    }
                    if (cancelledStatus != null) {
                        val finalizeResult = finalizeSessionInRepository(
                            sessionId = session.id,
                            startedAtMs = session.startedAt,
                            targetStatus = cancelledStatus,
                            ignoreNotFound = true
                        )
                        if (finalizeResult.confirmedGoneOrTerminal) {
                            configStore.clearConfig(session.id)
                        }
                        recordStopOutcomeIfStopInFlight(
                            session.id,
                            SessionStopOutcome.Stopped(finalizeResult.session)
                        )
                        resetToIdleLockedState(clearTransientError = finalizeResult.error == null)
                        return@withLock SessionStartOutcome.Cancelled("Tracking start was stopped before location registration completed.")
                    }

                    // Genuine engine failure: finalize both newly created and recovered native sessions as INTERRUPTED.
                    if (createdNewSession || isNativeSession(session)) {
                        val finalizeResult = finalizeSessionInRepository(
                            sessionId = session.id,
                            startedAtMs = session.startedAt,
                            targetStatus = TrackingSessionStatus.INTERRUPTED,
                            ignoreNotFound = true
                        )
                        if (finalizeResult.confirmedGoneOrTerminal) {
                            configStore.clearConfig(session.id)
                        }
                    }
                    val mappedError = mapEngineError(engineResult.error)
                    recordStopOutcomeIfStopInFlight(session.id, SessionStopOutcome.NotRunning)
                    resetToErrorLockedState(mappedError)
                    return@withLock SessionStartOutcome.Failed(mappedError)
                }

                is LocationEngineStartResult.Started -> {
                    val cancelledAfterStart = synchronized(stateLock) {
                        if (stopRequestedBeforeStartFinished) {
                            acceptingSamplesForSessionId = null
                            pendingStopTargetStatus ?: TrackingSessionStatus.INTERRUPTED
                        } else {
                            activeSessionName = session.name
                            activeSessionStartedAtMs = session.startedAt
                            persistedSampleCount = session.sampleCount
                            writeGeneration += 1L
                            drainingWritesForSessionId = session.id
                            acceptingSamplesForSessionId = session.id
                            phase = TrackingServicePhase.RECORDING
                            stateRegistry.update {
                                it.copy(
                                    phase = TrackingServicePhase.RECORDING,
                                    activeSessionId = session.id,
                                    sampleCount = session.sampleCount,
                                    isLocationAvailable = engineResult.locationServicesEnabled,
                                    lastError = if (engineResult.locationServicesEnabled) {
                                        null
                                    } else {
                                        TrackingServiceError.LocationEngineFailure(
                                            "Device location services are currently disabled."
                                        )
                                    }
                                )
                            }
                            null
                        }
                    }
                    if (cancelledAfterStart != null) {
                        locationEngine.releaseConsumer(TrackingConsumerId.ROUTE_RECORDING)
                        val finalizeResult = finalizeSessionInRepository(
                            sessionId = session.id,
                            startedAtMs = session.startedAt,
                            targetStatus = cancelledAfterStart,
                            ignoreNotFound = true
                        )
                        if (finalizeResult.confirmedGoneOrTerminal) {
                            configStore.clearConfig(session.id)
                        }
                        recordStopOutcomeIfStopInFlight(
                            session.id,
                            SessionStopOutcome.Stopped(finalizeResult.session)
                        )
                        resetToIdleLockedState(clearTransientError = finalizeResult.error == null)
                        return@withLock SessionStartOutcome.Cancelled("Tracking start was cancelled upon completion.")
                    }

                    onNotificationUpdate(
                        session.name,
                        session.sampleCount,
                        engineResult.locationServicesEnabled
                    )
                    return@withLock SessionStartOutcome.Started(
                        session = session,
                        resumedExisting = !createdNewSession
                    )
                }
            }
        }
    }

    suspend fun recoverUnfinishedRecordingSession(
        fallbackConfig: LocationEngineConfig = LocationEngineConfig()
    ): SessionStartOutcome? {
        val unfinished = try {
            repository.getUnfinishedSessions()
        } catch (storage: TrackingStorageException) {
            recordNonInterruptingError(
                TrackingServiceError.PersistenceFailure(
                    message = storage.message ?: "Failed to inspect unfinished sessions on restart.",
                    cause = storage
                )
            )
            return null
        }

        // Only resume active native GPS recording sessions owned by this service.
        val recoverable = unfinished.firstOrNull {
            it.status == TrackingSessionStatus.RECORDING && isNativeSession(it)
        } ?: return null

        val restoredConfig = configStore.loadConfig(recoverable.id) ?: fallbackConfig

        val outcome = startSession(
            TrackingStartRequest(
                sessionId = recoverable.id,
                sessionName = recoverable.name,
                source = recoverable.source,
                locationConfig = restoredConfig,
                createdAtMs = recoverable.createdAt
            )
        )
        if (outcome is SessionStartOutcome.Started) {
            try {
                lifecycleCoordinator.reconcileOrphanedNativeSessions(
                    repository = repository,
                    configStore = configStore,
                    stateRegistry = stateRegistry,
                    clockMs = clockMs,
                    activeSessionIdOverride = recoverable.id,
                    protectStickyCandidate = false,
                    excludeSessionIds = setOf(recoverable.id),
                    ignoreNotFound = true,
                    onFinalizeFailure = { _, storage ->
                        recordNonInterruptingError(
                            TrackingServiceError.PersistenceFailure(
                                message = storage.message ?: "Failed to reconcile stale orphaned sessions.",
                                cause = storage
                            )
                        )
                    },
                    throwOnStorageError = false
                )
            } catch (storage: TrackingStorageException) {
                recordNonInterruptingError(
                    TrackingServiceError.PersistenceFailure(
                        message = storage.message ?: "Failed to reconcile stale orphaned sessions.",
                        cause = storage
                    )
                )
            }
        } else if (outcome is SessionStartOutcome.Failed && outcome.error is TrackingServiceError.PermissionMissing) {
            lifecycleMutex.withLock {
                val controllerNotActive = synchronized(stateLock) {
                    phase == TrackingServicePhase.IDLE || phase == TrackingServicePhase.ERROR
                }
                if (controllerNotActive) {
                    val endedAt = TrackingLifecycleCoordinator.resolveOrphanRecoveryEndedAt(
                        startedAt = recoverable.startedAt,
                        checkpointCaptureAt = recoverable.checkpointCaptureAt
                    )
                    val finalizeResult = writeMutex.withLock {
                        finalizeSessionInRepository(
                            sessionId = recoverable.id,
                            startedAtMs = recoverable.startedAt,
                            targetStatus = TrackingSessionStatus.INTERRUPTED,
                            endedAtOverride = endedAt,
                            updatedAtOverride = maxOf(clockMs(), endedAt),
                            ignoreNotFound = true
                        )
                    }
                    if (finalizeResult.confirmedGoneOrTerminal) {
                        configStore.clearConfig(recoverable.id)
                    }
                }
            }
        }
        return outcome
    }

    /**
     * Marks unrecoverable native active recording sessions as INTERRUPTED when sticky restart
     * cannot resume due to revoked permission or Android 14+ foreground service restriction.
     */
    suspend fun markUnrecoverableNativeSessionsInterrupted(): Int {
        val activeId = synchronized(stateLock) {
            if (
                phase == TrackingServicePhase.STARTING ||
                phase == TrackingServicePhase.RECORDING ||
                phase == TrackingServicePhase.STOPPING
            ) {
                activeSessionId
            } else {
                null
            }
        }
        return try {
            lifecycleCoordinator.reconcileOrphanedNativeSessions(
                repository = repository,
                configStore = configStore,
                stateRegistry = stateRegistry,
                clockMs = clockMs,
                activeSessionIdOverride = activeId,
                protectStickyCandidate = false,
                ignoreNotFound = true,
                onFinalizeFailure = { session, storage ->
                    recordNonInterruptingError(
                        TrackingServiceError.PersistenceFailure(
                            message = storage.message ?: "Failed to finalize session '${session.id}'.",
                            cause = storage
                        )
                    )
                },
                throwOnStorageError = false
            ).reconciledCount
        } catch (storage: TrackingStorageException) {
            recordNonInterruptingError(
                TrackingServiceError.PersistenceFailure(
                    message = storage.message ?: "Failed to inspect unrecoverable sessions.",
                    cause = storage
                )
            )
            0
        }
    }

    suspend fun stopSession(
        targetStatus: TrackingSessionStatus = TrackingSessionStatus.COMPLETED
    ): SessionStopOutcome {
        var existingStopToAwait: CompletableDeferred<SessionStopOutcome>? = null
        var ownedStopDeferred: CompletableDeferred<SessionStopOutcome>? = null
        var ownedStopOutcome: SessionStopOutcome = SessionStopOutcome.NotRunning
        var stoppingSessionId: String? = null
        var stoppingStartedAtMs = 0L

        synchronized(stateLock) {
            when (phase) {
                TrackingServicePhase.IDLE,
                TrackingServicePhase.ERROR -> {
                    return SessionStopOutcome.NotRunning
                }

                TrackingServicePhase.STOPPING -> {
                    existingStopToAwait = activeStopCompletion
                    if (
                        existingStopToAwait != null &&
                        targetStatus == TrackingSessionStatus.COMPLETED &&
                        pendingStopTargetStatus != TrackingSessionStatus.COMPLETED
                    ) {
                        pendingStopTargetStatus = TrackingSessionStatus.COMPLETED
                    }
                    stoppingSessionId = activeSessionId
                    stoppingStartedAtMs = activeSessionStartedAtMs
                }

                TrackingServicePhase.STARTING,
                TrackingServicePhase.RECORDING -> {
                    val stopDeferred = CompletableDeferred<SessionStopOutcome>()
                    if (phase == TrackingServicePhase.STARTING) {
                        stopRequestedBeforeStartFinished = true
                    }
                    if (pendingStopTargetStatus != TrackingSessionStatus.COMPLETED || targetStatus == TrackingSessionStatus.COMPLETED) {
                        pendingStopTargetStatus = targetStatus
                    }
                    acceptingSamplesForSessionId = null
                    phase = TrackingServicePhase.STOPPING
                    activeStopCompletion = stopDeferred
                    ownedStopDeferred = stopDeferred
                    stoppingSessionId = activeSessionId
                    stoppingStartedAtMs = activeSessionStartedAtMs
                    val stoppingSampleCount = persistedSampleCount
                    val activeIdForSnapshot = stoppingSessionId
                    if (activeIdForSnapshot != null) {
                        stateRegistry.update { current ->
                            current.copy(
                                phase = TrackingServicePhase.STOPPING,
                                activeSessionId = activeIdForSnapshot,
                                sampleCount = maxOf(current.sampleCount, stoppingSampleCount)
                            )
                        }
                    }
                }
            }
        }

        existingStopToAwait?.let { inFlight ->
            return inFlight.await()
        }

        val activeDeferred = ownedStopDeferred
        if (activeDeferred == null) {
            return lifecycleMutex.withLock {
                SessionStopOutcome.NotRunning
            }
        }

        try {
            stopEngineImmediatelyIfUnowned()

            ownedStopOutcome = lifecycleMutex.withLock {
                locationEngine.releaseConsumer(TrackingConsumerId.ROUTE_RECORDING)
                val resolvedId = stoppingSessionId ?: synchronized(stateLock) { activeSessionId }
                val preHandledOutcome = synchronized(stateLock) {
                    val recordedId = completedStopDuringStartSessionId
                    val recordedOutcome = completedStopDuringStartOutcome
                    completedStopDuringStartSessionId = null
                    completedStopDuringStartOutcome = null
                    if (recordedId != null && recordedId == resolvedId) {
                        recordedOutcome
                    } else {
                        null
                    }
                }
                if (preHandledOutcome != null) {
                    return@withLock preHandledOutcome
                }

                val stillStoppingSession = synchronized(stateLock) {
                    phase == TrackingServicePhase.STOPPING &&
                        resolvedId != null &&
                        activeSessionId == resolvedId
                }
                if (!stillStoppingSession || resolvedId == null) {
                    return@withLock SessionStopOutcome.NotRunning
                }

                // Drain any measurement accepted before stop was requested, then prevent further
                // sample writes before acquiring writeMutex to finalize the session cleanly.
                try {
                    awaitPendingAcceptedWrites()
                } catch (cancelled: CancellationException) {
                    val serviceScopeShuttingDown = !serviceScope.isActive || !currentCoroutineContext().isActive
                    val stillOwnsStopping = synchronized(stateLock) {
                        phase == TrackingServicePhase.STOPPING && activeSessionId == resolvedId
                    }
                    if (stillOwnsStopping) {
                        recordNonInterruptingError(
                            TrackingServiceError.PersistenceFailure(
                                message = if (serviceScopeShuttingDown) {
                                    "Tracking service scope was cancelled before pending GPS writes finished draining while stopping session '$resolvedId'."
                                } else {
                                    "Aborted stop drain for session '$resolvedId' after pending GPS write was cancelled."
                                },
                                cause = cancelled
                            )
                        )
                        resetToIdleLockedState(clearTransientError = false)
                    }
                    throw cancelled
                } catch (t: Throwable) {
                    val stillOwnsStopping = synchronized(stateLock) {
                        phase == TrackingServicePhase.STOPPING && activeSessionId == resolvedId
                    }
                    if (stillOwnsStopping) {
                        recordNonInterruptingError(
                            TrackingServiceError.PersistenceFailure(
                                message = t.message
                                    ?: "Pending GPS writes failed before session '$resolvedId' could finalize.",
                                cause = t
                            )
                        )
                        resetToIdleLockedState(clearTransientError = false)
                    }
                    throw t
                }

                val effectiveTargetStatus = synchronized(stateLock) {
                    if (phase != TrackingServicePhase.STOPPING || activeSessionId != resolvedId) {
                        return@withLock SessionStopOutcome.NotRunning
                    }
                    drainingWritesForSessionId = null
                    writeGeneration += 1L
                    pendingStopTargetStatus ?: targetStatus
                }

                val finalizeResult = writeMutex.withLock {
                    finalizeSessionInRepository(
                        sessionId = resolvedId,
                        startedAtMs = stoppingStartedAtMs,
                        targetStatus = effectiveTargetStatus,
                        ignoreNotFound = true
                    )
                }

                if (finalizeResult.confirmedGoneOrTerminal) {
                    configStore.clearConfig(resolvedId)
                }
                resetToIdleLockedState(clearTransientError = finalizeResult.error == null)
                SessionStopOutcome.Stopped(finalizeResult.session)
            }
            return ownedStopOutcome
        } finally {
            synchronized(stateLock) {
                if (activeStopCompletion === activeDeferred) {
                    activeStopCompletion = null
                    completedStopDuringStartSessionId = null
                    completedStopDuringStartOutcome = null
                }
            }
            activeDeferred.complete(ownedStopOutcome)
        }
    }

    internal suspend fun awaitPendingSampleWrites() {
        awaitPendingAcceptedWrites()
    }

    private fun recordStopOutcomeIfStopInFlight(
        sessionId: String,
        outcome: SessionStopOutcome
    ) {
        synchronized(stateLock) {
            if (activeStopCompletion != null) {
                completedStopDuringStartSessionId = sessionId
                completedStopDuringStartOutcome = outcome
            }
        }
    }

    /**
     * Synchronously shuts down incoming GPS callbacks before scheduling off-Main interruption
     * persistence in [android.app.Service.onDestroy]. Never overwrites a [TrackingSessionStatus.COMPLETED] stop.
     */
    fun beginImmediateTeardown(): String? {
        val interruptedId: String?
        synchronized(stateLock) {
            stopRequestedBeforeStartFinished = true
            if (pendingStopTargetStatus == null) {
                pendingStopTargetStatus = TrackingSessionStatus.INTERRUPTED
            }
            acceptingSamplesForSessionId = null
            acceptingGroupRideSamplesForLocalId = null
            interruptedId = when (phase) {
                TrackingServicePhase.RECORDING,
                TrackingServicePhase.STARTING -> {
                    phase = TrackingServicePhase.STOPPING
                    val stoppingSampleCount = persistedSampleCount
                    val stoppingSessionId = activeSessionId
                    if (stoppingSessionId != null) {
                        stateRegistry.update { current ->
                            current.copy(
                                phase = TrackingServicePhase.STOPPING,
                                activeSessionId = stoppingSessionId,
                                sampleCount = maxOf(current.sampleCount, stoppingSampleCount)
                            )
                        }
                    }
                    stoppingSessionId
                }
                TrackingServicePhase.STOPPING -> activeSessionId
                else -> null
            }
        }
        synchronized(stateLock) {
            liveShareConsumers.clear()
            sharedEngineObserverHandle?.close()
            sharedEngineObserverHandle = null
        }
        locationEngine.stop()
        return interruptedId
    }

    fun hasPendingTeardownWork(): Boolean = synchronized(stateLock) {
        activeGroupRideId != null ||
            phase == TrackingServicePhase.STARTING ||
            phase == TrackingServicePhase.RECORDING ||
            phase == TrackingServicePhase.STOPPING
    }

    private fun beginRouteOnlyTeardown(): String? {
        val interruptedId: String?
        val hasLiveConsumers: Boolean
        synchronized(stateLock) {
            stopRequestedBeforeStartFinished = true
            if (pendingStopTargetStatus == null) {
                pendingStopTargetStatus = TrackingSessionStatus.INTERRUPTED
            }
            acceptingSamplesForSessionId = null
            interruptedId = when (phase) {
                TrackingServicePhase.RECORDING,
                TrackingServicePhase.STARTING -> {
                    phase = TrackingServicePhase.STOPPING
                    val stoppingSampleCount = persistedSampleCount
                    val stoppingSessionId = activeSessionId
                    if (stoppingSessionId != null) {
                        stateRegistry.update { current ->
                            current.copy(
                                phase = TrackingServicePhase.STOPPING,
                                activeSessionId = stoppingSessionId,
                                sampleCount = maxOf(current.sampleCount, stoppingSampleCount)
                            )
                        }
                    }
                    stoppingSessionId
                }
                TrackingServicePhase.STOPPING -> activeSessionId
                else -> null
            }
            hasLiveConsumers = liveShareConsumers.isNotEmpty() || activeGroupRideLocalRecordId != null
        }
        if (!hasLiveConsumers) {
            locationEngine.stop()
        }
        return interruptedId
    }

    suspend fun handleServiceDestroyed(timeoutMs: Long = DEFAULT_DESTROY_FLUSH_TIMEOUT_MS) {
        val sessionToInterrupt = beginImmediateTeardown()
        val activeGroupRideLocalId = synchronized(stateLock) { activeGroupRideLocalRecordId }
        if (activeGroupRideLocalId != null) {
            withTimeoutOrNull(timeoutMs) {
                lifecycleMutex.withLock {
                    if (TrackingConsumerId.GROUP_RIDE_RECORDING in locationEngine.getActiveConsumerIds()) {
                        locationEngine.releaseConsumer(TrackingConsumerId.GROUP_RIDE_RECORDING)
                    }
                    awaitPendingGroupRideWrites()
                    // Preserve Room `status = 'recording'` on service kill/process death so
                    // sticky recovery / connectivity return can verify remote Group Ride status
                    // instead of blindly marking an ongoing ride as INTERRUPTED.
                    synchronized(stateLock) {
                        if (activeGroupRideLocalRecordId == activeGroupRideLocalId) {
                            acceptingGroupRideSamplesForLocalId = null
                            activeGroupRideId = null
                            activeGroupRideLocalRecordId = null
                            activeGroupRideParticipantUserId = null
                            activeGroupRideTrackingSessionId = null
                            activeGroupRideName = null
                            activeGroupRideSampleCount = 0
                            groupRideWriteGeneration += 1L
                        }
                    }
                }
            }
        }
        if (sessionToInterrupt != null) {
            withTimeoutOrNull(timeoutMs) {
                lifecycleMutex.withLock {
                    val shouldFinalizeAsInterrupted = synchronized(stateLock) {
                        phase == TrackingServicePhase.STOPPING &&
                            activeSessionId == sessionToInterrupt &&
                            pendingStopTargetStatus != TrackingSessionStatus.COMPLETED
                    }
                    if (shouldFinalizeAsInterrupted) {
                        val startedAt = synchronized(stateLock) { activeSessionStartedAtMs }
                        try {
                            awaitPendingAcceptedWrites()
                        } catch (cancelled: CancellationException) {
                            if (cancelled is TimeoutCancellationException || !currentCoroutineContext().isActive) {
                                throw cancelled
                            }
                            handleAbortedFatalDrain(
                                sessionId = sessionToInterrupt,
                                originalError = TrackingServiceError.PersistenceFailure(
                                    message = "Tracking service destroyed before pending GPS writes finished draining.",
                                    cause = cancelled
                                ),
                                failure = cancelled,
                                serviceScopeShuttingDown = !serviceScope.isActive
                            )
                            return@withLock
                        } catch (failure: Throwable) {
                            handleAbortedFatalDrain(
                                sessionId = sessionToInterrupt,
                                originalError = TrackingServiceError.PersistenceFailure(
                                    message = "Tracking service destroyed before pending GPS writes finished draining.",
                                    cause = failure
                                ),
                                failure = failure,
                                serviceScopeShuttingDown = false
                            )
                            if (failure !is Exception) {
                                throw failure
                            }
                            return@withLock
                        }
                        synchronized(stateLock) {
                            drainingWritesForSessionId = null
                        }
                        val finalizeResult = writeMutex.withLock {
                            finalizeSessionInRepository(
                                sessionId = sessionToInterrupt,
                                startedAtMs = startedAt,
                                targetStatus = TrackingSessionStatus.INTERRUPTED,
                                ignoreNotFound = true
                            )
                        }
                        if (finalizeResult.confirmedGoneOrTerminal) {
                            configStore.clearConfig(sessionToInterrupt)
                        }
                        resetToIdleLockedState(clearTransientError = finalizeResult.error == null)
                    }
                }
            } ?: run {
                resetToIdleLockedState(clearTransientError = true)
            }
        }
    }

    private fun handleIncomingMeasurement(measurement: NativeLocationMeasurement) {
        val targetSessionId: String
        val sessionNameSnapshot: String?
        val expectedGeneration: Long
        val writeDone: CompletableDeferred<Unit>
        synchronized(stateLock) {
            val activeId = acceptingSamplesForSessionId
            if (activeId == null || phase != TrackingServicePhase.RECORDING) {
                return
            }
            targetSessionId = activeId
            sessionNameSnapshot = activeSessionName
            expectedGeneration = writeGeneration
            writeDone = CompletableDeferred()
            pendingAcceptedWrites.add(writeDone)
        }

        try {
            val job = serviceScope.launch {
                try {
                    val updatedCount = writeMutex.withLock {
                        val stillAccepting = synchronized(stateLock) {
                            writeGeneration == expectedGeneration &&
                                drainingWritesForSessionId == targetSessionId &&
                                (
                                    phase == TrackingServicePhase.RECORDING ||
                                        phase == TrackingServicePhase.STOPPING ||
                                        phase == TrackingServicePhase.ERROR
                                    )
                        }
                        if (!stillAccepting) {
                            return@withLock null
                        }
                        val sample = LocationSampleMapper.toNewGpsSample(measurement)
                        val result = repository.appendSample(targetSessionId, sample)
                        result.totalSessionSampleCount
                    } ?: return@launch

                    val measurementUsableForAvailability =
                        LocationSampleMapper.isUsableForAvailability(measurement, clockMs())
                    var shouldNotify = false
                    var availableNow = true
                    synchronized(stateLock) {
                        if (writeGeneration == expectedGeneration && drainingWritesForSessionId == targetSessionId) {
                            persistedSampleCount = updatedCount
                            shouldNotify = acceptingSamplesForSessionId == targetSessionId &&
                                phase == TrackingServicePhase.RECORDING
                        }
                    }
                    if (shouldNotify) {
                        stateRegistry.update { state ->
                            if (state.activeSessionId == targetSessionId) {
                                availableNow = if (measurementUsableForAvailability) {
                                    true
                                } else {
                                    state.isLocationAvailable
                                }
                                val updatedError = when (state.lastError) {
                                    is TrackingServiceError.PersistenceFailure -> null
                                    is TrackingServiceError.LocationEngineFailure ->
                                        if (measurementUsableForAvailability) null else state.lastError
                                    else -> state.lastError
                                }
                                state.copy(
                                    sampleCount = updatedCount,
                                    lastSampleTimestampMs = measurement.timestampMs,
                                    isLocationAvailable = availableNow,
                                    lastError = updatedError
                                )
                            } else {
                                availableNow = state.isLocationAvailable
                                state
                            }
                        }
                        onNotificationUpdate(sessionNameSnapshot, updatedCount, availableNow)
                    }
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (missing: SessionNotFoundException) {
                    val error = TrackingServiceError.PersistenceFailure(
                        message = missing.message ?: "Active tracking session '$targetSessionId' was removed.",
                        cause = missing
                    )
                    handleFatalRuntimeInterruption(error, routeOnly = true)
                } catch (storage: TrackingStorageException) {
                    recordNonInterruptingError(
                        TrackingServiceError.PersistenceFailure(
                            message = storage.message ?: "Failed to persist GPS sample to Room.",
                            cause = storage
                        )
                    )
                }
            }
            job.invokeOnCompletion { cause ->
                synchronized(stateLock) {
                    pendingAcceptedWrites.remove(writeDone)
                }
                if (cause != null) {
                    writeDone.completeExceptionally(cause)
                } else {
                    writeDone.complete(Unit)
                }
            }
        } catch (t: Throwable) {
            synchronized(stateLock) {
                pendingAcceptedWrites.remove(writeDone)
            }
            writeDone.completeExceptionally(t)
            if (t !is CancellationException) {
                throw t
            }
        }
    }

    private fun handleGroupRideMeasurement(measurement: NativeLocationMeasurement) {
        // Decoupled remote live Group Ride publishing — errors never interrupt Room recording.
        runCatching {
            groupRideLivePublisherObserver?.onLocationMeasurement(measurement)
        }
        val repo = groupRideRepository ?: return
        val targetLocalRecordId: String
        val targetRideId: String?
        val targetUserId: String?
        val rideNameSnapshot: String?
        val expectedGen: Long
        val writeDone: CompletableDeferred<Unit>
        synchronized(stateLock) {
            val activeLocalId = acceptingGroupRideSamplesForLocalId ?: return
            targetLocalRecordId = activeLocalId
            targetRideId = activeGroupRideId
            targetUserId = activeGroupRideParticipantUserId
            rideNameSnapshot = activeGroupRideName
            expectedGen = groupRideWriteGeneration
            writeDone = CompletableDeferred()
            pendingGroupRideWrites.add(writeDone)
        }
        try {
            val job = serviceScope.launch {
                    val updatedCount = try {
                        groupRideWriteMutex.withLock {
                            val stillAccepting = synchronized(stateLock) {
                                groupRideWriteGeneration == expectedGen &&
                                    acceptingGroupRideSamplesForLocalId == targetLocalRecordId
                            }
                            if (!stillAccepting) return@withLock null
                            val sampleKey = buildGroupRideSampleKey(targetLocalRecordId, measurement)
                            val sample = LocationSampleMapper.toNewGpsSample(measurement)
                                .copy(sampleKey = sampleKey)
                            repo.appendSample(targetLocalRecordId, sample, targetUserId).totalSampleCount
                        }
                    } catch (cancelled: CancellationException) {
                        throw cancelled
                    } catch (missing: SessionNotFoundException) {
                        scheduleStopGroupRideFromWriteFailure(
                            targetLocalRecordId = targetLocalRecordId,
                            targetRideId = targetRideId,
                            targetUserId = targetUserId,
                            expectedGen = expectedGen,
                            targetStatus = GroupRideLocalStatus.INTERRUPTED,
                            terminalPhase = GroupRideRecordingStatusSnapshot.PHASE_ERROR,
                            terminalError = missing.message ?: "Local Group Ride record was removed."
                        )
                        return@launch
                    } catch (conflict: SessionConflictException) {
                        scheduleStopGroupRideFromWriteFailure(
                            targetLocalRecordId = targetLocalRecordId,
                            targetRideId = targetRideId,
                            targetUserId = targetUserId,
                            expectedGen = expectedGen,
                            targetStatus = GroupRideLocalStatus.COMPLETED,
                            terminalPhase = GroupRideRecordingStatusSnapshot.PHASE_STOPPED,
                            terminalError = conflict.message
                        )
                        return@launch
                    } catch (storage: TrackingStorageException) {
                        groupRideStateRegistry.update { prev ->
                            if (prev.activeLocalRecordId == targetLocalRecordId) {
                                prev.copy(
                                    lastError = storage.message ?: "Failed to save a GPS point locally."
                                )
                            } else {
                                prev
                            }
                        }
                        return@launch
                    } ?: return@launch

                    var shouldNotify = false
                    synchronized(stateLock) {
                        if (groupRideWriteGeneration == expectedGen &&
                            acceptingGroupRideSamplesForLocalId == targetLocalRecordId
                        ) {
                            activeGroupRideSampleCount = updatedCount
                            shouldNotify = true
                        }
                    }
                    if (shouldNotify) {
                        val availableNow = LocationSampleMapper.isUsableForAvailability(measurement, clockMs())
                        groupRideStateRegistry.update { prev ->
                            if (prev.activeLocalRecordId == targetLocalRecordId) {
                                val nextAvailable = if (availableNow) true else prev.isLocationAvailable
                                prev.copy(
                                    phase = if (availableNow) {
                                        GroupRideRecordingStatusSnapshot.PHASE_ACTIVE
                                    } else {
                                        prev.phase
                                    },
                                    sampleCount = updatedCount,
                                    lastSampleTimestampMs = measurement.timestampMs,
                                    isLocationAvailable = nextAvailable,
                                    locationServicesEnabled = if (availableNow) true else prev.locationServicesEnabled,
                                    lastError = if (availableNow) null else prev.lastError
                                )
                            } else {
                                prev
                            }
                        }
                        onGroupRideNotificationUpdate(rideNameSnapshot, updatedCount, availableNow)
                    }
                }
            job.invokeOnCompletion { cause ->
                synchronized(stateLock) {
                    pendingGroupRideWrites.remove(writeDone)
                }
                if (cause != null) {
                    writeDone.completeExceptionally(cause)
                } else {
                    writeDone.complete(Unit)
                }
            }
        } catch (t: Throwable) {
            synchronized(stateLock) {
                pendingGroupRideWrites.remove(writeDone)
            }
            writeDone.completeExceptionally(t)
            if (t !is CancellationException) {
                throw t
            }
        }
    }

    private fun scheduleStopGroupRideFromWriteFailure(
        targetLocalRecordId: String,
        targetRideId: String?,
        targetUserId: String?,
        expectedGen: Long,
        targetStatus: GroupRideLocalStatus,
        terminalPhase: String,
        terminalError: String?
    ) {
        val shouldStop = synchronized(stateLock) {
            val matches = groupRideWriteGeneration == expectedGen &&
                activeGroupRideLocalRecordId == targetLocalRecordId
            if (matches && acceptingGroupRideSamplesForLocalId == targetLocalRecordId) {
                acceptingGroupRideSamplesForLocalId = null
            }
            matches
        }
        if (!shouldStop) return
        // Launch outside the write job so invokeOnCompletion removes this job's writeDone before
        // finalizeGroupRideInternalLocked awaits pendingGroupRideWrites.
        serviceScope.launch {
            stopGroupRideRecording(
                rideId = targetRideId,
                participantUserId = targetUserId,
                targetStatus = targetStatus,
                terminalPhase = terminalPhase,
                terminalError = terminalError
            )
            onGroupRideEngineTerminated(
                LocationEngineError.ProviderFailure(
                    terminalError ?: "Group Ride local recording stopped."
                )
            )
        }
    }

    private suspend fun awaitPendingGroupRideWrites() {
        while (true) {
            val snapshot = synchronized(stateLock) {
                pendingGroupRideWrites.toList()
            }
            if (snapshot.isEmpty()) return
            runCatching { snapshot.awaitAll() }
        }
    }

    private fun handleAvailabilityChange(status: LocationAvailabilityStatus) {
        val sessionNameSnapshot: String?
        val countSnapshot: Int
        val groupRideNameSnapshot: String?
        val groupRideCountSnapshot: Int
        val groupRideLocalIdSnapshot: String?
        val routeActive: Boolean
        val groupRideActive: Boolean
        synchronized(stateLock) {
            routeActive = phase == TrackingServicePhase.RECORDING || phase == TrackingServicePhase.STARTING
            groupRideLocalIdSnapshot = activeGroupRideLocalRecordId
            groupRideActive = groupRideLocalIdSnapshot != null
            if (!routeActive && !groupRideActive) {
                return
            }
            sessionNameSnapshot = activeSessionName
            countSnapshot = persistedSampleCount
            groupRideNameSnapshot = activeGroupRideName
            groupRideCountSnapshot = activeGroupRideSampleCount
        }
        if (routeActive) {
            stateRegistry.update { state ->
                val updatedError = if (
                    status.isLocationAvailable &&
                    state.lastError is TrackingServiceError.LocationEngineFailure
                ) {
                    null
                } else {
                    state.lastError
                }
                state.copy(
                    isLocationAvailable = status.isLocationAvailable,
                    lastError = updatedError
                )
            }
            onNotificationUpdate(sessionNameSnapshot, countSnapshot, status.isLocationAvailable)
        }
        if (groupRideActive && groupRideLocalIdSnapshot != null) {
            groupRideStateRegistry.update { prev ->
                if (prev.activeLocalRecordId == groupRideLocalIdSnapshot) {
                    val nextPhase = when {
                        !status.isLocationAvailable -> GroupRideRecordingStatusSnapshot.PHASE_SIGNAL_UNAVAILABLE
                        prev.sampleCount > 0 -> GroupRideRecordingStatusSnapshot.PHASE_ACTIVE
                        else -> GroupRideRecordingStatusSnapshot.PHASE_ACQUIRING
                    }
                    prev.copy(
                        phase = nextPhase,
                        isLocationAvailable = status.isLocationAvailable,
                        lastError = if (status.isLocationAvailable && prev.phase == GroupRideRecordingStatusSnapshot.PHASE_SIGNAL_UNAVAILABLE) {
                            null
                        } else {
                            prev.lastError
                        }
                    )
                } else {
                    prev
                }
            }
            onGroupRideNotificationUpdate(groupRideNameSnapshot, groupRideCountSnapshot, status.isLocationAvailable)
        }
    }

    private fun handleEngineError(error: LocationEngineError) {
        when (error) {
            is LocationEngineError.LocationServicesDisabled -> {
                val sessionNameSnapshot: String?
                val countSnapshot: Int
                val groupRideNameSnapshot: String?
                val groupRideCountSnapshot: Int
                val groupRideLocalIdSnapshot: String?
                val routeActive: Boolean
                val groupRideActive: Boolean
                synchronized(stateLock) {
                    routeActive = phase == TrackingServicePhase.RECORDING || phase == TrackingServicePhase.STARTING
                    groupRideLocalIdSnapshot = activeGroupRideLocalRecordId
                    groupRideActive = groupRideLocalIdSnapshot != null
                    if (!routeActive && !groupRideActive) {
                        return
                    }
                    sessionNameSnapshot = activeSessionName
                    countSnapshot = persistedSampleCount
                    groupRideNameSnapshot = activeGroupRideName
                    groupRideCountSnapshot = activeGroupRideSampleCount
                }
                if (routeActive) {
                    val serviceError = mapEngineError(error)
                    stateRegistry.update {
                        it.copy(
                            isLocationAvailable = false,
                            lastError = serviceError
                        )
                    }
                    onNotificationUpdate(sessionNameSnapshot, countSnapshot, false)
                }
                if (groupRideActive && groupRideLocalIdSnapshot != null) {
                    groupRideStateRegistry.update { prev ->
                        if (prev.activeLocalRecordId == groupRideLocalIdSnapshot) {
                            prev.copy(
                                phase = GroupRideRecordingStatusSnapshot.PHASE_LOCATION_DISABLED,
                                isLocationAvailable = false,
                                locationServicesEnabled = false,
                                lastError = error.message
                            )
                        } else {
                            prev
                        }
                    }
                    onGroupRideNotificationUpdate(groupRideNameSnapshot, groupRideCountSnapshot, false)
                }
            }

            is LocationEngineError.PermissionDenied,
            is LocationEngineError.ProviderFailure -> {
                val groupRideActive = synchronized(stateLock) { activeGroupRideLocalRecordId != null }
                val groupRideTerminalPhase = if (error is LocationEngineError.PermissionDenied) {
                    GroupRideRecordingStatusSnapshot.PHASE_PERMISSION_MISSING
                } else {
                    GroupRideRecordingStatusSnapshot.PHASE_ERROR
                }
                val routeTargets = synchronized(stateLock) {
                    // During STARTING, startSession() owns the Rejected result (recovery finalization,
                    // ERROR state, and config retention on storage errors); interrupting here would
                    // set stopRequestedBeforeStartFinished and misreport the failure as Cancelled.
                    if (phase == TrackingServicePhase.RECORDING) {
                        liveShareConsumers.values.distinctBy { System.identityHashCode(it) }
                    } else {
                        null
                    }
                }
                if (routeTargets != null) {
                    // Forward before beginImmediateTeardown() clears liveShareConsumers so observers
                    // still receive PermissionDenied/ProviderFailure and preserve terminal GPS stage.
                    routeTargets.forEach { it.onError(error) }
                    handleFatalRuntimeInterruption(mapEngineError(error))
                    if (groupRideActive) {
                        serviceScope.launch {
                            stopGroupRideRecording(
                                targetStatus = GroupRideLocalStatus.INTERRUPTED,
                                terminalPhase = groupRideTerminalPhase,
                                terminalError = error.message
                            )
                            onGroupRideEngineTerminated(error)
                        }
                    }
                } else {
                    if (groupRideActive) {
                        serviceScope.launch {
                            stopGroupRideRecording(
                                targetStatus = GroupRideLocalStatus.INTERRUPTED,
                                terminalPhase = groupRideTerminalPhase,
                                terminalError = error.message
                            )
                            onGroupRideEngineTerminated(error)
                        }
                    }
                    val shouldTerminateLiveShare = !locationEngine.isActive() || error is LocationEngineError.PermissionDenied
                    val liveShareOnlyTargets = if (shouldTerminateLiveShare) {
                        synchronized(stateLock) {
                            if (liveShareConsumers.isNotEmpty()) {
                                val snapshot = liveShareConsumers.values.distinctBy { System.identityHashCode(it) }
                                liveShareConsumers.clear()
                                sharedEngineObserverHandle?.close()
                                sharedEngineObserverHandle = null
                                snapshot
                            } else {
                                null
                            }
                        }
                    } else {
                        null
                    }
                    if (liveShareOnlyTargets != null) {
                        liveShareOnlyTargets.forEach { it.onError(error) }
                        onLiveShareEngineTerminated(error)
                    }
                }
            }

            is LocationEngineError.AlreadyRunning,
            is LocationEngineError.InvalidConfiguration -> {
                recordNonInterruptingError(mapEngineError(error))
            }
        }
    }

    private fun handleFatalRuntimeInterruption(
        error: TrackingServiceError,
        routeOnly: Boolean = false
    ) {
        val sessionIdToInterrupt = if (routeOnly) beginRouteOnlyTeardown() else beginImmediateTeardown()
        if (sessionIdToInterrupt == null) return
        serviceScope.launch {
            lifecycleMutex.withLock {
                if (routeOnly) {
                    locationEngine.releaseConsumer(TrackingConsumerId.ROUTE_RECORDING)
                }
                val shouldDrain = synchronized(stateLock) {
                    phase == TrackingServicePhase.STOPPING &&
                        activeSessionId == sessionIdToInterrupt &&
                        pendingStopTargetStatus != TrackingSessionStatus.COMPLETED
                }
                if (!shouldDrain) {
                    return@withLock
                }

                try {
                    awaitPendingAcceptedWrites()
                } catch (cancelled: CancellationException) {
                    val serviceScopeShuttingDown = !serviceScope.isActive || !currentCoroutineContext().isActive
                    handleAbortedFatalDrain(
                        sessionId = sessionIdToInterrupt,
                        originalError = error,
                        failure = cancelled,
                        serviceScopeShuttingDown = serviceScopeShuttingDown
                    )
                    throw cancelled
                } catch (failure: Throwable) {
                    handleAbortedFatalDrain(
                        sessionId = sessionIdToInterrupt,
                        originalError = error,
                        failure = failure,
                        serviceScopeShuttingDown = false
                    )
                    if (failure !is Exception) {
                        throw failure
                    }
                    return@withLock
                }

                val startedAt = synchronized(stateLock) {
                    if (
                        phase != TrackingServicePhase.STOPPING ||
                        activeSessionId != sessionIdToInterrupt ||
                        pendingStopTargetStatus == TrackingSessionStatus.COMPLETED
                    ) {
                        return@withLock
                    }
                    drainingWritesForSessionId = null
                    writeGeneration += 1L
                    activeSessionStartedAtMs
                }

                val finalizeResult = writeMutex.withLock {
                    finalizeSessionInRepository(
                        sessionId = sessionIdToInterrupt,
                        startedAtMs = startedAt,
                        targetStatus = TrackingSessionStatus.INTERRUPTED,
                        ignoreNotFound = true
                    )
                }
                if (finalizeResult.confirmedGoneOrTerminal) {
                    configStore.clearConfig(sessionIdToInterrupt)
                }
                resetToErrorLockedState(error)
                onFatalInterruption(error)
            }
        }
    }

    private fun handleAbortedFatalDrain(
        sessionId: String,
        originalError: TrackingServiceError,
        failure: Throwable,
        serviceScopeShuttingDown: Boolean
    ) {
        val drainError = if (serviceScopeShuttingDown) {
            TrackingServiceError.PersistenceFailure(
                message = "Tracking service scope was cancelled before pending GPS writes finished draining for session '$sessionId' after interruption (${originalError.message}).",
                cause = failure
            )
        } else {
            TrackingServiceError.PersistenceFailure(
                message = "Aborted interruption drain for session '$sessionId' after pending GPS write failed or was cancelled (${originalError.message}).",
                cause = failure
            )
        }

        synchronized(stateLock) {
            if (
                phase != TrackingServicePhase.STOPPING ||
                activeSessionId != sessionId ||
                pendingStopTargetStatus == TrackingSessionStatus.COMPLETED
            ) {
                return
            }

            // Preserve activeSessionId, drainingWritesForSessionId, writeGeneration, and any remaining
            // non-cancelled pendingAcceptedWrites so other in-flight pre-teardown writes can still
            // complete and a different session cannot silently take over the unfinished session.
            phase = TrackingServicePhase.ERROR
            acceptingSamplesForSessionId = null
            stopRequestedBeforeStartFinished = false
            pendingStopTargetStatus = null
            val latestSampleCount = persistedSampleCount
            stateRegistry.update { current ->
                current.copy(
                    phase = TrackingServicePhase.ERROR,
                    activeSessionId = sessionId,
                    sampleCount = maxOf(current.sampleCount, latestSampleCount),
                    lastError = drainError
                )
            }
        }
    }

    private suspend fun awaitPendingAcceptedWrites() {
        while (true) {
            val snapshot = synchronized(stateLock) {
                pendingAcceptedWrites.toList()
            }
            if (snapshot.isEmpty()) {
                return
            }
            snapshot.awaitAll()
        }
    }

    private fun isNativeSession(session: TrackingSession): Boolean {
        return session.source == TrackingSessionSource.GPS &&
            session.providerKind == NATIVE_PROVIDER_KIND
    }

    private data class FinalizeResult(
        val session: TrackingSession?,
        val confirmedGoneOrTerminal: Boolean = false,
        val error: TrackingServiceError.PersistenceFailure? = null
    )

    private suspend fun finalizeSessionInRepository(
        sessionId: String,
        startedAtMs: Long,
        targetStatus: TrackingSessionStatus,
        endedAtOverride: Long? = null,
        updatedAtOverride: Long? = null,
        ignoreNotFound: Boolean = false
    ): FinalizeResult {
        val resolvedEndedAt = endedAtOverride ?: clockMs()
        val resolvedUpdatedAt = updatedAtOverride ?: resolvedEndedAt
        return try {
            val finalized = repository.finalizeSession(
                sessionId = sessionId,
                status = targetStatus,
                endedAt = resolvedEndedAt,
                startedAtHintMs = startedAtMs.takeIf { it > 0L },
                updatedAt = resolvedUpdatedAt
            )
            FinalizeResult(
                session = finalized,
                confirmedGoneOrTerminal = !finalized.status.isUnfinished
            )
        } catch (_: SessionNotFoundException) {
            if (ignoreNotFound) {
                FinalizeResult(session = null, confirmedGoneOrTerminal = true)
            } else {
                val error = TrackingServiceError.PersistenceFailure(
                    message = "Tracking session '$sessionId' does not exist."
                )
                recordNonInterruptingError(error)
                FinalizeResult(session = null, confirmedGoneOrTerminal = true, error = error)
            }
        } catch (storage: TrackingStorageException) {
            val error = TrackingServiceError.PersistenceFailure(
                message = storage.message ?: "Failed to finalize session '$sessionId'.",
                cause = storage
            )
            recordNonInterruptingError(error)
            FinalizeResult(session = null, confirmedGoneOrTerminal = false, error = error)
        }
    }

    private fun resetToIdleLockedState(clearTransientError: Boolean) {
        val staleWrites = synchronized(stateLock) {
            phase = TrackingServicePhase.IDLE
            activeSessionId = null
            activeSessionName = null
            activeSessionStartedAtMs = 0L
            acceptingSamplesForSessionId = null
            drainingWritesForSessionId = null
            writeGeneration += 1L
            persistedSampleCount = 0
            stopRequestedBeforeStartFinished = false
            pendingStopTargetStatus = null
            pendingAcceptedWrites.toList().also { pendingAcceptedWrites.clear() }
        }
        staleWrites.forEach {
            it.completeExceptionally(
                CancellationException("Tracking controller reset before pending sample write completed.")
            )
        }
        stateRegistry.update {
            TrackingServiceSnapshotState(
                phase = TrackingServicePhase.IDLE,
                lastError = if (clearTransientError) null else it.lastError
            )
        }
    }

    private fun resetToErrorLockedState(error: TrackingServiceError) {
        val staleWrites = synchronized(stateLock) {
            phase = TrackingServicePhase.ERROR
            activeSessionId = null
            activeSessionName = null
            activeSessionStartedAtMs = 0L
            acceptingSamplesForSessionId = null
            drainingWritesForSessionId = null
            writeGeneration += 1L
            persistedSampleCount = 0
            stopRequestedBeforeStartFinished = false
            pendingStopTargetStatus = null
            pendingAcceptedWrites.toList().also { pendingAcceptedWrites.clear() }
        }
        staleWrites.forEach {
            it.completeExceptionally(
                CancellationException("Tracking controller transitioned to error before pending sample write completed.")
            )
        }
        stateRegistry.update {
            TrackingServiceSnapshotState(
                phase = TrackingServicePhase.ERROR,
                lastError = error
            )
        }
    }

    private fun recordNonInterruptingError(error: TrackingServiceError) {
        stateRegistry.update {
            it.copy(lastError = error)
        }
    }

    private fun mapEngineError(error: LocationEngineError): TrackingServiceError {
        return when (error) {
            is LocationEngineError.PermissionDenied ->
                TrackingServiceError.PermissionMissing(error.message, error.cause)
            is LocationEngineError.LocationServicesDisabled ->
                TrackingServiceError.LocationEngineFailure(error.message, error.cause)
            is LocationEngineError.AlreadyRunning ->
                TrackingServiceError.SessionConflict(error.message)
            is LocationEngineError.InvalidConfiguration ->
                TrackingServiceError.InvalidStartRequest(error.message, error.cause)
            is LocationEngineError.ProviderFailure ->
                TrackingServiceError.LocationEngineFailure(error.message, error.cause)
        }
    }

    companion object {
        const val NATIVE_PROVIDER_KIND = "android-fused-service"
        const val DEFAULT_DESTROY_FLUSH_TIMEOUT_MS = 1_500L

        val DEFAULT_CHAT_LIVE_SHARE_CONFIG = LocationEngineConfig(
            intervalMillis = 4_000L,
            minUpdateIntervalMillis = 2_000L,
            minUpdateDistanceMeters = 0f,
            priority = Priority.PRIORITY_HIGH_ACCURACY,
            waitForAccurateLocation = false,
            granularity = Granularity.GRANULARITY_FINE
        )

        val DEFAULT_FAMILY_LIVE_SHARE_CONFIG = LocationEngineConfig(
            intervalMillis = 8_000L,
            minUpdateIntervalMillis = 4_000L,
            minUpdateDistanceMeters = 0f,
            priority = Priority.PRIORITY_HIGH_ACCURACY,
            waitForAccurateLocation = false,
            granularity = Granularity.GRANULARITY_FINE
        )

        val DEFAULT_GROUP_RIDE_RECORDING_CONFIG = LocationEngineConfig(
            intervalMillis = 4_000L,
            minUpdateIntervalMillis = 2_000L,
            minUpdateDistanceMeters = 0f,
            priority = Priority.PRIORITY_HIGH_ACCURACY,
            waitForAccurateLocation = false,
            granularity = Granularity.GRANULARITY_FINE
        )

        fun defaultConfigForConsumer(consumerId: TrackingConsumerId): LocationEngineConfig = when (consumerId) {
            TrackingConsumerId.ROUTE_RECORDING -> LocationEngineConfig()
            TrackingConsumerId.CHAT_LIVE_SHARE -> DEFAULT_CHAT_LIVE_SHARE_CONFIG
            TrackingConsumerId.FAMILY_LIVE_SHARE -> DEFAULT_FAMILY_LIVE_SHARE_CONFIG
            TrackingConsumerId.GROUP_RIDE_RECORDING -> DEFAULT_GROUP_RIDE_RECORDING_CONFIG
        }

        /**
         * Builds a deterministic sample key scoped by local recording identity so duplicate
         * FusedLocation callbacks (matching elapsedRealtimeNanos or timestamp + rounded lat/lng)
         * are suppressed cleanly by Room's unique index on `sample_key`, while different users
         * or sessions recording the same `rideId` never collide.
         */
        fun buildGroupRideSampleKey(localRecordId: String, measurement: NativeLocationMeasurement): String {
            val latMicro = (measurement.latitude * 1_000_000.0).roundToLong()
            val lngMicro = (measurement.longitude * 1_000_000.0).roundToLong()
            val elapsedPart = measurement.elapsedRealtimeNanos?.takeIf { it > 0L }?.let { "e$it" } ?: "e0"
            return "gr:$localRecordId:t${measurement.timestampMs}:$elapsedPart:$latMicro:$lngMicro"
        }
    }
}
