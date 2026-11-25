package com.wayline.gps.tracking.service

import com.wayline.gps.tracking.db.BatchSampleInsertResult
import com.wayline.gps.tracking.db.GpsSampleEntity
import com.wayline.gps.tracking.db.GpsSampleRecord
import com.wayline.gps.tracking.db.NewGpsSample
import com.wayline.gps.tracking.db.NewTrackingSession
import com.wayline.gps.tracking.db.SessionConflictException
import com.wayline.gps.tracking.db.SessionNotFoundException
import com.wayline.gps.tracking.db.TrackingLocalStore
import com.wayline.gps.tracking.db.TrackingRepository
import com.wayline.gps.tracking.db.TrackingSession
import com.wayline.gps.tracking.db.TrackingSessionEntity
import com.wayline.gps.tracking.db.TrackingSessionMetadataUpdate
import com.wayline.gps.tracking.db.TrackingSessionSnapshot
import com.wayline.gps.tracking.db.TrackingSessionStatus
import com.wayline.gps.tracking.db.toDomain
import com.wayline.gps.tracking.db.toEntity
import com.wayline.gps.tracking.location.FusedLocationEngine
import com.wayline.gps.tracking.location.LocationClientGateway
import com.wayline.gps.tracking.location.LocationClientSubscription
import com.wayline.gps.tracking.location.LocationEngineConfig
import com.wayline.gps.tracking.location.LocationPermissionChecker
import com.wayline.gps.tracking.location.LocationSettingsInspector
import com.wayline.gps.tracking.location.NativeLocationMeasurement
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class TrackingServiceControllerTest {

    @Test
    fun startPersistsSessionAndSamplesAndStopUpdatesStatusWithoutPostStopWrites() = runTest {
        TrackingServiceStateRegistry.resetForTesting()
        var now = 1_760_000_000_000L
        val store = TestTrackingLocalStore()
        val repository = TrackingRepository(
            localStore = store,
            ioDispatcher = UnconfinedTestDispatcher(testScheduler),
            clockMs = { now }
        )
        val gateway = FakeGateway()
        val engine = FusedLocationEngine(
            clientGateway = gateway,
            permissionChecker = FakePermissions(true),
            settingsInspector = FakeSettings(true),
            clockMs = { now }
        )
        val controllerScope = CoroutineScope(SupervisorJob() + StandardTestDispatcher(testScheduler))
        val notifications = mutableListOf<Triple<String?, Int, Boolean>>()
        val controller = TrackingServiceController(
            repository = repository,
            locationEngine = engine,
            permissionChecker = FakePermissions(true),
            serviceScope = controllerScope,
            clockMs = { now },
            onNotificationUpdate = { name, count, available ->
                notifications.add(Triple(name, count, available))
            }
        )

        val startOutcome = controller.startSession(
            TrackingStartRequest(sessionId = "jrn-native-1", sessionName = "Ridge Loop")
        )
        assertTrue(startOutcome is SessionStartOutcome.Started)
        assertEquals(TrackingServicePhase.RECORDING, controller.getPhase())

        now = 1_760_000_005_000L
        gateway.emitSample(37.8049, -122.4440, now)
        now = 1_760_000_010_000L
        gateway.emitSample(37.8054, -122.4435, now)
        advanceUntilIdle()

        assertEquals(2, repository.getSampleCount("jrn-native-1"))
        val samples = repository.getSamplesForSession("jrn-native-1")
        assertEquals(listOf(1_760_000_005_000L, 1_760_000_010_000L), samples.map { it.timestamp })
        assertEquals(2, TrackingServiceStateRegistry.current().sampleCount)
        assertEquals(2, notifications.last().second)

        now = 1_760_000_020_000L
        val stopOutcome = controller.stopSession()
        assertTrue(stopOutcome is SessionStopOutcome.Stopped)
        assertEquals(TrackingServicePhase.IDLE, controller.getPhase())
        assertEquals(1, gateway.unregisterCount)

        // Late sample delivered after stop must NEVER be persisted to Room
        now = 1_760_000_025_000L
        gateway.emitSample(37.8099, -122.4400, now)
        advanceUntilIdle()

        assertEquals(2, repository.getSampleCount("jrn-native-1"))
        val finalSession = repository.getSession("jrn-native-1")
        assertNotNull(finalSession)
        assertEquals(TrackingSessionStatus.COMPLETED, finalSession!!.status)
        assertEquals(1_760_000_020_000L, finalSession.endedAt)
        assertEquals(20_000L, finalSession.durationMs)
        assertEquals(TrackingServiceController.NATIVE_PROVIDER_KIND, finalSession.providerKind)

        controllerScope.cancel()
    }

    @Test
    fun duplicateSameAndConcurrentDifferentStartsAreHandledWithoutDuplicateSessions() = runTest {
        TrackingServiceStateRegistry.resetForTesting()
        var now = 1_760_000_000_000L
        val store = TestTrackingLocalStore()
        val repository = TrackingRepository(
            localStore = store,
            ioDispatcher = UnconfinedTestDispatcher(testScheduler),
            clockMs = { now }
        )
        val gateway = FakeGateway()
        val engine = FusedLocationEngine(gateway, FakePermissions(true), FakeSettings(true))
        val controllerScope = CoroutineScope(SupervisorJob() + UnconfinedTestDispatcher(testScheduler))
        val controller = TrackingServiceController(
            repository = repository,
            locationEngine = engine,
            permissionChecker = FakePermissions(true),
            serviceScope = controllerScope,
            clockMs = { now }
        )

        assertTrue(controller.startSession(TrackingStartRequest("jrn-1", "Session 1")) is SessionStartOutcome.Started)

        val duplicateSame = controller.startSession(TrackingStartRequest("jrn-1", "Session 1"))
        assertTrue(duplicateSame is SessionStartOutcome.AlreadyActiveSameSession)

        val differentSession = controller.startSession(TrackingStartRequest("jrn-2", "Session 2"))
        assertTrue(differentSession is SessionStartOutcome.AlreadyActiveDifferentSession)
        assertEquals("jrn-1", (differentSession as SessionStartOutcome.AlreadyActiveDifferentSession).activeSessionId)

        assertEquals(1, store.createSessionCount)
        assertEquals(1, gateway.registerCount)
        assertEquals(null, repository.getSession("jrn-2"))

        controllerScope.cancel()
    }

    @Test
    fun invalidStartAndMissingPermissionDoNotCreateSessionsOrCrash() = runTest {
        TrackingServiceStateRegistry.resetForTesting()
        val store = TestTrackingLocalStore()
        val repository = TrackingRepository(store, UnconfinedTestDispatcher(testScheduler))
        val gateway = FakeGateway()
        val permissions = FakePermissions(false)
        val engine = FusedLocationEngine(gateway, permissions, FakeSettings(true))
        val controllerScope = CoroutineScope(SupervisorJob() + UnconfinedTestDispatcher(testScheduler))
        val controller = TrackingServiceController(
            repository = repository,
            locationEngine = engine,
            permissionChecker = permissions,
            serviceScope = controllerScope
        )

        val invalid = controller.startSession(TrackingStartRequest(sessionId = "   "))
        assertTrue(invalid is SessionStartOutcome.InvalidRequest)
        assertEquals(0, store.createSessionCount)

        val denied = controller.startSession(TrackingStartRequest(sessionId = "jrn-perm", sessionName = "Test"))
        assertTrue(denied is SessionStartOutcome.Failed)
        assertTrue((denied as SessionStartOutcome.Failed).error is TrackingServiceError.PermissionMissing)
        assertEquals(0, store.createSessionCount)
        assertEquals(0, gateway.registerCount)
        assertEquals(TrackingServicePhase.ERROR, controller.getPhase())

        controllerScope.cancel()
    }

    @Test
    fun permissionRevocationMidStreamMarksSessionInterruptedAndNotifiesService() = runTest {
        TrackingServiceStateRegistry.resetForTesting()
        var now = 1_760_000_000_000L
        val store = TestTrackingLocalStore()
        val repository = TrackingRepository(store, UnconfinedTestDispatcher(testScheduler), clockMs = { now })
        val gateway = FakeGateway()
        val engine = FusedLocationEngine(gateway, FakePermissions(true), FakeSettings(true))
        val controllerScope = CoroutineScope(SupervisorJob() + UnconfinedTestDispatcher(testScheduler))
        val interruptions = mutableListOf<TrackingServiceError>()
        val controller = TrackingServiceController(
            repository = repository,
            locationEngine = engine,
            permissionChecker = FakePermissions(true),
            serviceScope = controllerScope,
            clockMs = { now },
            onFatalInterruption = { interruptions.add(it) }
        )

        assertTrue(controller.startSession(TrackingStartRequest("jrn-revoke", "Walk")) is SessionStartOutcome.Started)
        now += 5_000L
        gateway.emitSample(37.8, -122.4, now)
        now += 5_000L
        gateway.emitFailure(SecurityException("Permission revoked"))
        advanceUntilIdle()

        assertEquals(1, interruptions.size)
        assertTrue(interruptions.single() is TrackingServiceError.PermissionMissing)
        assertEquals(1, gateway.unregisterCount)
        assertEquals(TrackingServicePhase.ERROR, controller.getPhase())

        val persisted = repository.getSession("jrn-revoke")!!
        assertEquals(TrackingSessionStatus.INTERRUPTED, persisted.status)
        assertEquals(1, persisted.sampleCount)

        controllerScope.cancel()
    }

    @Test
    fun stickyRestartResumesExistingRecordingSessionWithoutDuplicationAndDestroyMarksInterrupted() = runTest {
        TrackingServiceStateRegistry.resetForTesting()
        var now = 1_760_000_000_000L
        val store = TestTrackingLocalStore()
        val repository = TrackingRepository(store, UnconfinedTestDispatcher(testScheduler), clockMs = { now })
        repository.createSession(
            NewTrackingSession(
                id = "jrn-sticky-1",
                name = "Recovered Track",
                status = TrackingSessionStatus.RECORDING,
                createdAt = now
            )
        )

        val gateway = FakeGateway()
        val engine = FusedLocationEngine(gateway, FakePermissions(true), FakeSettings(true))
        val controllerScope = CoroutineScope(SupervisorJob() + UnconfinedTestDispatcher(testScheduler))
        val controller = TrackingServiceController(
            repository = repository,
            locationEngine = engine,
            permissionChecker = FakePermissions(true),
            serviceScope = controllerScope,
            clockMs = { now }
        )

        val recovered = controller.recoverUnfinishedRecordingSession()
        assertTrue(recovered is SessionStartOutcome.Started)
        assertTrue((recovered as SessionStartOutcome.Started).resumedExisting)
        assertEquals("jrn-sticky-1", recovered.session.id)
        assertEquals(1, store.createSessionCount) // Only the initial setup session exists

        now += 4_000L
        gateway.emitSample(37.81, -122.45, now)

        now += 4_000L
        assertEquals("jrn-sticky-1", controller.beginImmediateTeardown())
        controller.handleServiceDestroyed()
        advanceUntilIdle()

        // Post-destroy fix is ignored
        gateway.emitSample(37.82, -122.46, now + 10_000L)
        advanceUntilIdle()

        assertEquals(1, gateway.unregisterCount)
        assertEquals(1, repository.getSampleCount("jrn-sticky-1"))
        assertEquals(TrackingSessionStatus.INTERRUPTED, repository.getSession("jrn-sticky-1")!!.status)
        assertEquals(TrackingServicePhase.IDLE, controller.getPhase())

        controllerScope.cancel()
    }

    private class FakePermissions(var granted: Boolean) : LocationPermissionChecker {
        override fun hasLocationPermission(): Boolean = granted
    }

    private class FakeSettings(var enabled: Boolean) : LocationSettingsInspector {
        override fun isLocationEnabled(): Boolean = enabled
    }

    private class FakeGateway : LocationClientGateway {
        var registerCount = 0
        var unregisterCount = 0
        private var onLocationsCb: ((List<NativeLocationMeasurement>) -> Unit)? = null
        private var onFailureCb: ((Throwable) -> Unit)? = null

        override suspend fun registerUpdates(
            config: LocationEngineConfig,
            onLocations: (List<NativeLocationMeasurement>) -> Unit,
            onAvailability: (Boolean) -> Unit,
            onFailure: (Throwable) -> Unit
        ): Result<LocationClientSubscription> {
            registerCount += 1
            onLocationsCb = onLocations
            onFailureCb = onFailure
            return Result.success(
                object : LocationClientSubscription {
                    override fun unregister() {
                        unregisterCount += 1
                    }
                }
            )
        }

        fun emitSample(lat: Double, lng: Double, timestampMs: Long) {
            onLocationsCb?.invoke(
                listOf(
                    NativeLocationMeasurement(
                        latitude = lat,
                        longitude = lng,
                        timestampMs = timestampMs,
                        capturedAtMs = timestampMs,
                        elapsedRealtimeNanos = 50_000L,
                        accuracyMeters = 5.0,
                        altitudeMeters = 12.0,
                        verticalAccuracyMeters = 2.0,
                        speedMps = 2.5,
                        speedAccuracyMps = 0.2,
                        bearingDegrees = 45.0,
                        bearingAccuracyDegrees = 4.0,
                        provider = "fused",
                        isMock = false
                    )
                )
            )
        }

        fun emitFailure(t: Throwable) {
            onFailureCb?.invoke(t)
        }
    }

    private class TestTrackingLocalStore : TrackingLocalStore {
        private val sessions = LinkedHashMap<String, TrackingSessionEntity>()
        private val samples = ArrayList<GpsSampleEntity>()
        private var nextSampleId = 1L
        var createSessionCount = 0

        override suspend fun createSession(input: NewTrackingSession): TrackingSession {
            if (sessions.containsKey(input.id)) {
                throw SessionConflictException("Duplicate session ${input.id}")
            }
            createSessionCount += 1
            val entity = input.toEntity()
            sessions[entity.id] = entity
            return entity.toDomain()
        }

        override suspend fun getSession(sessionId: String): TrackingSession? = sessions[sessionId]?.toDomain()

        override suspend fun getSessionsByStatuses(statuses: List<TrackingSessionStatus>): List<TrackingSession> =
            sessions.values.filter { it.status in statuses }.sortedByDescending { it.startedAt }.map { it.toDomain() }

        override suspend fun getAllSessions(): List<TrackingSession> =
            sessions.values.sortedByDescending { it.startedAt }.map { it.toDomain() }

        override suspend fun getSessionSnapshot(sessionId: String): TrackingSessionSnapshot? {
            val session = sessions[sessionId] ?: return null
            return TrackingSessionSnapshot(session.toDomain(), getSamplesForSessionChronological(sessionId))
        }

        override suspend fun updateSessionStatus(
            sessionId: String,
            status: TrackingSessionStatus,
            endedAt: Long?,
            clearEndedAt: Boolean,
            finalizationToken: String?,
            clearFinalizationToken: Boolean,
            finalizationBoundary: Long?,
            updatedAt: Long
        ): TrackingSession {
            val existing = sessions[sessionId] ?: throw SessionNotFoundException(sessionId)
            val updated = existing.copy(
                status = status,
                endedAt = if (clearEndedAt) null else (endedAt ?: existing.endedAt),
                finalizationToken = if (clearFinalizationToken) null else (finalizationToken ?: existing.finalizationToken),
                finalizationBoundary = finalizationBoundary ?: existing.finalizationBoundary,
                updatedAt = updatedAt
            )
            sessions[sessionId] = updated
            return updated.toDomain()
        }

        override suspend fun updateSessionMetadata(
            sessionId: String,
            update: TrackingSessionMetadataUpdate,
            defaultUpdatedAt: Long
        ): TrackingSession {
            val existing = sessions[sessionId] ?: throw SessionNotFoundException(sessionId)
            val updated = existing.copy(
                name = update.name?.trim() ?: existing.name,
                endedAt = if (update.clearEndedAt) null else (update.endedAt ?: existing.endedAt),
                durationMs = update.durationMs ?: existing.durationMs,
                distanceMeters = update.distanceMeters ?: existing.distanceMeters,
                updatedAt = update.updatedAt ?: defaultUpdatedAt
            )
            sessions[sessionId] = updated
            return updated.toDomain()
        }

        override suspend fun appendSamples(
            sessionId: String,
            samples: List<NewGpsSample>,
            updatedAt: Long
        ): BatchSampleInsertResult {
            val existing = sessions[sessionId] ?: throw SessionNotFoundException(sessionId)
            if (samples.isEmpty()) {
                return BatchSampleInsertResult(emptyList(), 0, 0, getSampleCountForSession(sessionId))
            }
            var nextOrd = (this.samples.filter { it.sessionId == sessionId }.mapNotNull { it.ordinal }.maxOrNull() ?: -1) + 1
            val insertedIds = ArrayList<Long>()
            val existingKeys = this.samples.mapNotNull { it.sampleKey }.toHashSet()
            for (sample in samples) {
                val ord = sample.ordinal ?: nextOrd++
                val key = sample.sampleKey ?: "journey:$sessionId:$ord"
                if (existingKeys.add(key)) {
                    val entity = sample.toEntity(sessionId, ord, key).copy(id = nextSampleId++)
                    this.samples.add(entity)
                    insertedIds.add(entity.id)
                }
            }
            val ordered = getSamplesForSessionChronological(sessionId)
            if (insertedIds.isNotEmpty()) {
                sessions[sessionId] = existing.copy(
                    sampleCount = ordered.size,
                    sampleRevision = maxOf(existing.sampleRevision, ordered.size),
                    startLatitude = ordered.first().latitude,
                    startLongitude = ordered.first().longitude,
                    endLatitude = ordered.last().latitude,
                    endLongitude = ordered.last().longitude,
                    updatedAt = updatedAt
                )
            }
            return BatchSampleInsertResult(
                insertedSampleIds = insertedIds,
                insertedCount = insertedIds.size,
                skippedCount = samples.size - insertedIds.size,
                totalSessionSampleCount = ordered.size
            )
        }

        override suspend fun getSamplesForSessionChronological(sessionId: String): List<GpsSampleRecord> =
            samples.filter { it.sessionId == sessionId }
                .sortedWith(compareBy({ it.timestamp }, { it.ordinal ?: Int.MAX_VALUE }, { it.id }))
                .map { it.toDomain() }

        override suspend fun getSamplesForSessionAfterId(sessionId: String, afterSampleId: Long): List<GpsSampleRecord> =
            getSamplesForSessionChronological(sessionId).filter { it.id > afterSampleId }

        override suspend fun getSamplesForSessionInTimeRange(
            sessionId: String,
            fromTimestampMs: Long,
            toTimestampMs: Long
        ): List<GpsSampleRecord> =
            getSamplesForSessionChronological(sessionId).filter { it.timestamp in fromTimestampMs..toTimestampMs }

        override suspend fun getSampleCountForSession(sessionId: String): Int =
            samples.count { it.sessionId == sessionId }

        override suspend fun getLatestSampleForSession(sessionId: String): GpsSampleRecord? =
            getSamplesForSessionChronological(sessionId).lastOrNull()

        override suspend fun deleteSession(sessionId: String, allowActive: Boolean): Boolean {
            val existing = sessions[sessionId] ?: return false
            if (existing.status.isUnfinished && !allowActive) {
                throw SessionConflictException("Active session")
            }
            sessions.remove(sessionId)
            samples.removeAll { it.sessionId == sessionId }
            return true
        }
    }
}
