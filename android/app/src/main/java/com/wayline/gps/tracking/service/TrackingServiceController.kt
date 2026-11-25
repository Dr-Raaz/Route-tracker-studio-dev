package com.wayline.gps.tracking.service

import androidx.annotation.GuardedBy
import com.wayline.gps.tracking.db.SessionConflictException
import com.wayline.gps.tracking.db.SessionNotFoundException
import com.wayline.gps.tracking.db.TrackingRepository
import com.wayline.gps.tracking.db.TrackingSession
import com.wayline.gps.tracking.db.TrackingSessionMetadataUpdate
import com.wayline.gps.tracking.db.TrackingSessionStatus
import com.wayline.gps.tracking.db.TrackingStorageException
import com.wayline.gps.tracking.db.NewTrackingSession
import com.wayline.gps.tracking.location.FusedLocationEngine
import com.wayline.gps.tracking.location.LocationAvailabilityStatus
import com.wayline.gps.tracking.location.LocationEngineConfig
import com.wayline.gps.tracking.location.LocationEngineError
import com.wayline.gps.tracking.location.LocationEngineListener
import com.wayline.gps.tracking.location.LocationEngineStartResult
import com.wayline.gps.tracking.location.LocationPermissionChecker
import com.wayline.gps.tracking.location.LocationSampleMapper
import com.wayline.gps.tracking.location.NativeLocationMeasurement
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull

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
    private val onFatalInterruption: (TrackingServiceError) -> Unit = {}
) {
    private val stateLock = Any()
    private val lifecycleMutex = Mutex()
    private val writeMutex = Mutex()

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
    private var persistedSampleCount: Int = 0

    @GuardedBy("stateLock")
    private var stopRequestedBeforeStartFinished: Boolean = false

    private val engineListener = object : LocationEngineListener {
        override fun onLocationMeasurement(measurement: NativeLocationMeasurement) {
            handleIncomingMeasurement(measurement)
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

        return lifecycleMutex.withLock {
            synchronized(stateLock) {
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
                phase = TrackingServicePhase.STARTING
                activeSessionId = validRequest.sessionId
                activeSessionName = validRequest.sessionName
                stopRequestedBeforeStartFinished = false
                stateRegistry.update {
                    it.copy(
                        phase = TrackingServicePhase.STARTING,
                        activeSessionId = validRequest.sessionId,
                        lastError = null
                    )
                }
            }

            if (!permissionChecker.hasLocationPermission()) {
                val error = TrackingServiceError.PermissionMissing(
                    "Location permission (ACCESS_FINE_LOCATION or ACCESS_COARSE_LOCATION) is required to start tracking."
                )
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
                        resetToErrorLockedState(conflict)
                        return@withLock SessionStartOutcome.Failed(conflict)
                    }
                    existing
                } else {
                    val createdAt = validRequest.createdAtMs ?: clockMs()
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
                resetToErrorLockedState(error)
                return@withLock SessionStartOutcome.Failed(error)
            } catch (storage: TrackingStorageException) {
                val error = TrackingServiceError.PersistenceFailure(
                    message = storage.message ?: "Failed to create or load tracking session '${validRequest.sessionId}'.",
                    cause = storage
                )
                resetToErrorLockedState(error)
                return@withLock SessionStartOutcome.Failed(error)
            }

            val wasStopRequestedEarly = synchronized(stateLock) { stopRequestedBeforeStartFinished }
            if (wasStopRequestedEarly) {
                if (createdNewSession) {
                    runCatching {
                        repository.updateSessionStatus(
                            sessionId = session.id,
                            status = TrackingSessionStatus.INTERRUPTED,
                            endedAt = clockMs()
                        )
                    }
                }
                val error = TrackingServiceError.SessionConflict("Tracking start was cancelled before location updates started.")
                resetToIdleLockedState()
                return@withLock SessionStartOutcome.Failed(error)
            }

            synchronized(stateLock) {
                activeSessionName = session.name
                activeSessionStartedAtMs = session.startedAt
                persistedSampleCount = session.sampleCount
                acceptingSamplesForSessionId = session.id
                phase = TrackingServicePhase.RECORDING
            }

            when (val engineResult = locationEngine.start(validRequest.locationConfig)) {
                is LocationEngineStartResult.Rejected -> {
                    synchronized(stateLock) {
                        acceptingSamplesForSessionId = null
                    }
                    if (createdNewSession) {
                        runCatching {
                            repository.updateSessionStatus(
                                sessionId = session.id,
                                status = TrackingSessionStatus.INTERRUPTED,
                                endedAt = clockMs()
                            )
                        }
                    }
                    val mappedError = mapEngineError(engineResult.error)
                    resetToErrorLockedState(mappedError)
                    return@withLock SessionStartOutcome.Failed(mappedError)
                }

                is LocationEngineStartResult.Started -> {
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
        config: LocationEngineConfig = LocationEngineConfig()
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
        val recoverable = unfinished.firstOrNull { it.status == TrackingSessionStatus.RECORDING }
            ?: return null

        return startSession(
            TrackingStartRequest(
                sessionId = recoverable.id,
                sessionName = recoverable.name,
                source = recoverable.source,
                locationConfig = config,
                createdAtMs = recoverable.createdAt
            )
        )
    }

    suspend fun stopSession(
        targetStatus: TrackingSessionStatus = TrackingSessionStatus.COMPLETED
    ): SessionStopOutcome {
        val sessionIdToStop: String?
        val startedAtMs: Long
        synchronized(stateLock) {
            if (phase == TrackingServicePhase.IDLE || phase == TrackingServicePhase.ERROR) {
                return SessionStopOutcome.NotRunning
            }
            if (phase == TrackingServicePhase.STARTING) {
                stopRequestedBeforeStartFinished = true
            }
            acceptingSamplesForSessionId = null
            phase = TrackingServicePhase.STOPPING
            sessionIdToStop = activeSessionId
            startedAtMs = activeSessionStartedAtMs
        }

        locationEngine.stop()

        return lifecycleMutex.withLock {
            val resolvedId = sessionIdToStop ?: synchronized(stateLock) { activeSessionId }
            if (resolvedId == null) {
                resetToIdleLockedState()
                return@withLock SessionStopOutcome.NotRunning
            }

            // Acquire writeMutex after clearing acceptingSamplesForSessionId so any in-flight
            // sample accepted before stop drains cleanly, while post-stop callbacks are rejected.
            val updatedSession = writeMutex.withLock {
                finalizeSessionInRepository(
                    sessionId = resolvedId,
                    startedAtMs = startedAtMs,
                    targetStatus = targetStatus
                )
            }

            resetToIdleLockedState()
            SessionStopOutcome.Stopped(updatedSession)
        }
    }

    /**
     * Synchronously shuts down incoming GPS callbacks before waiting (bounded) for
     * active session interruption persistence in [android.app.Service.onDestroy].
     */
    fun beginImmediateTeardown(): String? {
        val interruptedId: String?
        synchronized(stateLock) {
            stopRequestedBeforeStartFinished = true
            acceptingSamplesForSessionId = null
            interruptedId = when (phase) {
                TrackingServicePhase.RECORDING,
                TrackingServicePhase.STARTING -> {
                    phase = TrackingServicePhase.STOPPING
                    activeSessionId
                }
                TrackingServicePhase.STOPPING -> activeSessionId
                else -> null
            }
        }
        locationEngine.stop()
        return interruptedId
    }

    suspend fun handleServiceDestroyed(timeoutMs: Long = DEFAULT_DESTROY_FLUSH_TIMEOUT_MS) {
        val sessionToInterrupt = beginImmediateTeardown()
        if (sessionToInterrupt != null) {
            withTimeoutOrNull(timeoutMs) {
                lifecycleMutex.withLock {
                    val stillNeedsInterrupt = synchronized(stateLock) {
                        phase == TrackingServicePhase.STOPPING && activeSessionId == sessionToInterrupt
                    }
                    if (stillNeedsInterrupt) {
                        writeMutex.withLock {
                            val startedAt = synchronized(stateLock) { activeSessionStartedAtMs }
                            finalizeSessionInRepository(
                                sessionId = sessionToInterrupt,
                                startedAtMs = startedAt,
                                targetStatus = TrackingSessionStatus.INTERRUPTED
                            )
                        }
                        resetToIdleLockedState()
                    }
                }
            } ?: run {
                resetToIdleLockedState()
            }
        }
    }

    private fun handleIncomingMeasurement(measurement: NativeLocationMeasurement) {
        val targetSessionId: String
        val sessionNameSnapshot: String?
        synchronized(stateLock) {
            val activeId = acceptingSamplesForSessionId
            if (activeId == null || phase != TrackingServicePhase.RECORDING) {
                return
            }
            targetSessionId = activeId
            sessionNameSnapshot = activeSessionName
        }

        serviceScope.launch {
            try {
                val updatedCount = writeMutex.withLock {
                    val stillAccepting = synchronized(stateLock) {
                        acceptingSamplesForSessionId == targetSessionId &&
                            phase == TrackingServicePhase.RECORDING
                    }
                    if (!stillAccepting) {
                        return@withLock null
                    }
                    val sample = LocationSampleMapper.toNewGpsSample(measurement)
                    val result = repository.appendSample(targetSessionId, sample)
                    result.totalSessionSampleCount
                } ?: return@launch

                var shouldNotify = false
                var availableNow = true
                synchronized(stateLock) {
                    if (acceptingSamplesForSessionId == targetSessionId && phase == TrackingServicePhase.RECORDING) {
                        persistedSampleCount = updatedCount
                        shouldNotify = true
                    }
                }
                if (shouldNotify) {
                    stateRegistry.update { state ->
                        availableNow = state.isLocationAvailable
                        if (state.activeSessionId == targetSessionId) {
                            state.copy(
                                sampleCount = updatedCount,
                                lastSampleTimestampMs = measurement.timestampMs,
                                lastError = if (state.lastError is TrackingServiceError.PersistenceFailure) {
                                    null
                                } else {
                                    state.lastError
                                }
                            )
                        } else {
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
                handleFatalRuntimeInterruption(error)
            } catch (storage: TrackingStorageException) {
                recordNonInterruptingError(
                    TrackingServiceError.PersistenceFailure(
                        message = storage.message ?: "Failed to persist GPS sample to Room.",
                        cause = storage
                    )
                )
            }
        }
    }

    private fun handleAvailabilityChange(status: LocationAvailabilityStatus) {
        val sessionNameSnapshot: String?
        val countSnapshot: Int
        synchronized(stateLock) {
            if (phase != TrackingServicePhase.RECORDING && phase != TrackingServicePhase.STARTING) {
                return
            }
            sessionNameSnapshot = activeSessionName
            countSnapshot = persistedSampleCount
        }
        stateRegistry.update {
            it.copy(isLocationAvailable = status.isLocationAvailable)
        }
        onNotificationUpdate(sessionNameSnapshot, countSnapshot, status.isLocationAvailable)
    }

    private fun handleEngineError(error: LocationEngineError) {
        when (error) {
            is LocationEngineError.LocationServicesDisabled -> {
                val sessionNameSnapshot: String?
                val countSnapshot: Int
                synchronized(stateLock) {
                    if (phase != TrackingServicePhase.RECORDING && phase != TrackingServicePhase.STARTING) {
                        return
                    }
                    sessionNameSnapshot = activeSessionName
                    countSnapshot = persistedSampleCount
                }
                val serviceError = mapEngineError(error)
                stateRegistry.update {
                    it.copy(
                        isLocationAvailable = false,
                        lastError = serviceError
                    )
                }
                onNotificationUpdate(sessionNameSnapshot, countSnapshot, false)
            }

            is LocationEngineError.PermissionDenied,
            is LocationEngineError.ProviderFailure -> {
                val shouldHandle = synchronized(stateLock) {
                    phase == TrackingServicePhase.RECORDING
                }
                if (shouldHandle) {
                    handleFatalRuntimeInterruption(mapEngineError(error))
                }
            }

            is LocationEngineError.AlreadyRunning,
            is LocationEngineError.InvalidConfiguration -> {
                recordNonInterruptingError(mapEngineError(error))
            }
        }
    }

    private fun handleFatalRuntimeInterruption(error: TrackingServiceError) {
        val sessionIdToInterrupt = beginImmediateTeardown()
        serviceScope.launch {
            lifecycleMutex.withLock {
                if (sessionIdToInterrupt != null) {
                    writeMutex.withLock {
                        val startedAt = synchronized(stateLock) { activeSessionStartedAtMs }
                        finalizeSessionInRepository(
                            sessionId = sessionIdToInterrupt,
                            startedAtMs = startedAt,
                            targetStatus = TrackingSessionStatus.INTERRUPTED
                        )
                    }
                }
                resetToErrorLockedState(error)
                onFatalInterruption(error)
            }
        }
    }

    private suspend fun finalizeSessionInRepository(
        sessionId: String,
        startedAtMs: Long,
        targetStatus: TrackingSessionStatus
    ): TrackingSession? {
        return try {
            val existing = repository.getSession(sessionId) ?: return null
            val resolvedEndAt = maxOf(clockMs(), existing.startedAt)
            val resolvedStartAt = if (startedAtMs > 0L) minOf(startedAtMs, existing.startedAt) else existing.startedAt
            val durationMs = maxOf(0L, resolvedEndAt - resolvedStartAt)
            repository.updateSessionMetadata(
                sessionId = sessionId,
                update = TrackingSessionMetadataUpdate(
                    endedAt = resolvedEndAt,
                    durationMs = durationMs,
                    updatedAt = resolvedEndAt
                )
            )
            repository.updateSessionStatus(
                sessionId = sessionId,
                status = targetStatus,
                endedAt = resolvedEndAt
            )
        } catch (storage: TrackingStorageException) {
            recordNonInterruptingError(
                TrackingServiceError.PersistenceFailure(
                    message = storage.message ?: "Failed to finalize session '$sessionId'.",
                    cause = storage
                )
            )
            null
        }
    }

    private fun resetToIdleLockedState() {
        synchronized(stateLock) {
            phase = TrackingServicePhase.IDLE
            activeSessionId = null
            activeSessionName = null
            activeSessionStartedAtMs = 0L
            acceptingSamplesForSessionId = null
            persistedSampleCount = 0
            stopRequestedBeforeStartFinished = false
        }
        stateRegistry.update {
            TrackingServiceSnapshotState(
                phase = TrackingServicePhase.IDLE,
                lastError = it.lastError
            )
        }
    }

    private fun resetToErrorLockedState(error: TrackingServiceError) {
        synchronized(stateLock) {
            phase = TrackingServicePhase.ERROR
            activeSessionId = null
            activeSessionName = null
            activeSessionStartedAtMs = 0L
            acceptingSamplesForSessionId = null
            persistedSampleCount = 0
            stopRequestedBeforeStartFinished = false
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
    }
}
