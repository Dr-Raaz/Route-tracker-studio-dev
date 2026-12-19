package com.wayline.gps.tracking.service

import com.wayline.gps.tracking.db.BatchSampleInsertResult
import com.wayline.gps.tracking.db.GpsSamplePage
import com.wayline.gps.tracking.db.GpsSampleRecord
import com.wayline.gps.tracking.db.GroupRideLocalStatus
import com.wayline.gps.tracking.db.GroupRideLocalStore
import com.wayline.gps.tracking.db.GroupRideMetadataUpdate
import com.wayline.gps.tracking.db.GroupRideRecord
import com.wayline.gps.tracking.db.GroupRideRepository
import com.wayline.gps.tracking.db.GroupRideRouteStatsCalculator
import com.wayline.gps.tracking.db.GroupRideSampleAppendResult
import com.wayline.gps.tracking.db.GroupRideSampleEntity
import com.wayline.gps.tracking.db.GroupRideSamplePage
import com.wayline.gps.tracking.db.GroupRideSampleRecord
import com.wayline.gps.tracking.db.NewGpsSample
import com.wayline.gps.tracking.db.NewGroupRideRecord
import com.wayline.gps.tracking.db.NewTrackingSession
import com.wayline.gps.tracking.db.SessionNotFoundException
import com.wayline.gps.tracking.db.TrackingLocalStore
import com.wayline.gps.tracking.db.TrackingRepository
import com.wayline.gps.tracking.db.TrackingSession
import com.wayline.gps.tracking.db.TrackingSessionMetadataUpdate
import com.wayline.gps.tracking.db.TrackingSessionStatus
import com.wayline.gps.tracking.db.toDomain
import com.wayline.gps.tracking.db.toEntity
import com.wayline.gps.tracking.db.toGroupRideEntity
import com.wayline.gps.tracking.location.FusedLocationEngine
import com.wayline.gps.tracking.location.LocationClientGateway
import com.wayline.gps.tracking.location.LocationClientSubscription
import com.wayline.gps.tracking.location.LocationEngineConfig
import com.wayline.gps.tracking.location.LocationEngineError
import com.wayline.gps.tracking.location.LocationEngineListener
import com.wayline.gps.tracking.location.LocationEngineStartResult
import com.wayline.gps.tracking.location.LocationPermissionChecker
import com.wayline.gps.tracking.location.LocationSettingsInspector
import com.wayline.gps.tracking.location.NativeLocationMeasurement
import com.wayline.gps.tracking.location.TrackingConsumerId
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Base64

@OptIn(ExperimentalCoroutinesApi::class)
class GroupRideRecoveryMonitorTest {

    @Test
    fun lifecycleCoordinatorCompletesAndFailsPendingGroupRideStartConfirmations() = runTest {
        val coordinator = TrackingLifecycleCoordinator()
        val (okToken, okDeferred) = coordinator.registerPendingGroupRideStart()
        val started = LocationEngineStartResult.Started(LocationEngineConfig(), true)
        coordinator.completePendingGroupRideStart(okToken, started)
        assertTrue(okDeferred.isCompleted)
        assertTrue(okDeferred.await() is LocationEngineStartResult.Started)

        val (failToken, failDeferred) = coordinator.registerPendingGroupRideStart()
        coordinator.failPendingGroupRideStart(
            failToken,
            LocationEngineError.PermissionDenied("Missing GPS permission")
        )
        val rejected = failDeferred.await() as LocationEngineStartResult.Rejected
        assertTrue(rejected.error is LocationEngineError.PermissionDenied)

        val (_, destroyDeferred) = coordinator.registerPendingGroupRideStart()
        coordinator.failAllPendingGroupRideStarts("Service destroyed")
        val destroyedOutcome = destroyDeferred.await() as LocationEngineStartResult.Rejected
        assertEquals("Service destroyed", destroyedOutcome.error.message)
    }

    @Test
    fun handleServiceDestroyedPreservesGroupRideRecordingStatusForRemoteVerification() = runTest {
        TrackingServiceStateRegistry.resetForTesting()
        var now = 1_760_000_000_000L
        val soloStore = InMemorySoloStore()
        val groupStore = InMemoryGroupRideLocalStore()
        val dispatcher = UnconfinedTestDispatcher(testScheduler)
        val soloRepo = TrackingRepository(soloStore, dispatcher) { now }
        val groupRepo = GroupRideRepository(groupStore, dispatcher) { now }
        val gateway = FakeLocationGateway()
        val engine = FusedLocationEngine(
            clientGateway = gateway,
            permissionChecker = FixedPermissions(true),
            settingsInspector = FixedSettings(true),
            clockMs = { now }
        )
        val controllerScope = CoroutineScope(SupervisorJob() + StandardTestDispatcher(testScheduler))
        val controller = TrackingServiceController(
            repository = soloRepo,
            locationEngine = engine,
            permissionChecker = FixedPermissions(true),
            serviceScope = controllerScope,
            clockMs = { now },
            groupRideRepository = groupRepo
        )

        // Start solo recording and Group Ride recording simultaneously.
        assertTrue(
            controller.startSession(TrackingStartRequest("solo-1", "Solo Loop")) is SessionStartOutcome.Started
        )
        val firstStart = controller.startGroupRideRecording(
            NewGroupRideRecord(
                rideId = "ride-active-1",
                name = "Sunset Cruise",
                groupUsername = "sunset_cruise",
                transportCategory = "motorcycle",
                role = "rider",
                createdAt = now
            )
        )
        assertTrue(firstStart is LocationEngineStartResult.Started)

        // Duplicate startGroupRideRecording for the same active ride is idempotent.
        val duplicateStart = controller.startGroupRideRecording(
            NewGroupRideRecord(
                rideId = "ride-active-1",
                name = "Sunset Cruise Updated",
                transportCategory = "motorcycle",
                role = "rider",
                participantCount = 4,
                createdAt = now
            )
        )
        assertTrue(duplicateStart is LocationEngineStartResult.Started)
        assertEquals("Sunset Cruise Updated", groupRepo.getRecord("ride-active-1")?.name)

        now += 5_000L
        gateway.emit(37.8000, -122.4000, now)
        advanceUntilIdle()
        assertEquals(1, soloRepo.getSampleCount("solo-1"))
        assertEquals(1, groupRepo.getRecord("ride-active-1")?.sampleCount)

        // Service killed / process death:
        // Solo route marks INTERRUPTED, while Group Ride preserves status='recording' and all samples
        // so sticky recovery / connectivity return verifies remotely.
        now += 10_000L
        controller.handleServiceDestroyed()

        assertEquals(TrackingSessionStatus.INTERRUPTED, soloRepo.getSession("solo-1")?.status)
        val preservedGroupRide = groupRepo.getRecord("ride-active-1")!!
        assertEquals(GroupRideLocalStatus.RECORDING, preservedGroupRide.status)
        assertEquals(1, preservedGroupRide.sampleCount)
        assertNull(preservedGroupRide.endedAt)
    }

    @Test
    fun recoveryCoordinatorResumesActiveRideFinalizesEndedRideAndPreservesOfflineRide() = runTest {
        var now = 1_760_000_000_000L
        val groupStore = InMemoryGroupRideLocalStore()
        val groupRepo = GroupRideRepository(groupStore, UnconfinedTestDispatcher(testScheduler)) { now }

        groupRepo.startOrResumeRecord(
            NewGroupRideRecord(
                rideId = "ride-still-active",
                name = "Hill Loop",
                createdAt = now
            )
        )
        groupRepo.appendSample(
            "ride-still-active",
            NewGpsSample(latitude = 37.81, longitude = -122.41, timestamp = now + 2_000L, accuracyMeters = 4.0)
        )

        groupRepo.startOrResumeRecord(
            NewGroupRideRecord(
                rideId = "ride-ended-remote",
                name = "Bay Run",
                createdAt = now
            )
        )
        groupRepo.appendSample(
            "ride-ended-remote",
            NewGpsSample(latitude = 37.82, longitude = -122.42, timestamp = now + 3_000L, accuracyMeters = 5.0)
        )

        groupRepo.startOrResumeRecord(
            NewGroupRideRecord(
                rideId = "ride-offline",
                name = "Ridge Tour",
                createdAt = now
            )
        )
        groupRepo.appendSample(
            "ride-offline",
            NewGpsSample(latitude = 37.83, longitude = -122.43, timestamp = now + 4_000L, accuracyMeters = 6.0)
        )

        var rotatedTokens: Pair<String, String>? = null
        val resumed = mutableListOf<String>()
        val finalizedNotifications = mutableListOf<String>()

        val transport = object : GroupRideRemoteStatusTransport {
            override fun checkRideStatus(
                credentials: NativeGroupRideCredentialStore.GroupRideCredentials
            ): GroupRideRemoteStatusOutcome {
                return when (credentials.activeRideId) {
                    "ride-still-active" -> GroupRideRemoteStatusOutcome.StillActive(
                        rideId = credentials.activeRideId,
                        name = "Hill Loop Live",
                        participantCount = 3,
                        rotatedAccessToken = "new-access",
                        rotatedRefreshToken = "new-refresh"
                    )
                    "ride-ended-remote" -> GroupRideRemoteStatusOutcome.EndedOrRemoved(
                        rideId = credentials.activeRideId,
                        reason = "completed"
                    )
                    else -> GroupRideRemoteStatusOutcome.TransientFailure("Offline")
                }
            }
        }

        val coordinator = GroupRideRecoveryCoordinator(groupRepo, transport) { now + 30_000L }
        val summary = coordinator.reconcileUnfinishedRecords(
            loadCredentials = { rideId ->
                NativeGroupRideCredentialStore.GroupRideCredentials(
                    supabaseUrl = "https://example.supabase.co",
                    publishableKey = "anon-key",
                    accessToken = "token",
                    refreshToken = "refresh",
                    activeRideId = rideId
                )
            },
            onTokensRotated = { access, refresh -> rotatedTokens = access to refresh },
            onResumeRide = { record, outcome ->
                assertEquals(1, record.sampleCount)
                resumed.add("${record.rideId}:${outcome.participantCount}")
                true
            },
            onRideFinalized = { finalizedNotifications.add(it) }
        )

        assertEquals(3, summary.inspectedCount)
        assertEquals(listOf("ride-still-active"), summary.resumedRideIds)
        assertEquals(listOf("ride-still-active:3"), resumed)
        assertEquals(listOf("ride-ended-remote"), summary.finalizedRideIds)
        assertEquals(listOf("ride-ended-remote"), finalizedNotifications)
        assertEquals(listOf("ride-offline"), summary.pendingRetryRideIds)
        assertEquals("new-access" to "new-refresh", rotatedTokens)

        // Verify Room statuses and preserved sample counts
        assertEquals(GroupRideLocalStatus.RECORDING, groupRepo.getRecord("ride-still-active")?.status)
        assertEquals(1, groupRepo.getRecord("ride-still-active")?.sampleCount)

        assertEquals(GroupRideLocalStatus.COMPLETED, groupRepo.getRecord("ride-ended-remote")?.status)
        assertEquals(1, groupRepo.getRecord("ride-ended-remote")?.sampleCount)

        // Offline ride stays untouched in 'recording' waiting for connectivity return
        assertEquals(GroupRideLocalStatus.RECORDING, groupRepo.getRecord("ride-offline")?.status)
        assertEquals(1, groupRepo.getRecord("ride-offline")?.sampleCount)
    }

    @Test
    fun remoteStatusParserClassifiesActiveCompletedRemovedEmptyAndTransientResponses() {
        val activeJson = """[{"ride_id":"r1","name":"Pacific Coast","status":"active","participants":[{"user_id":"u1","status":"active"},{"user_id":"u2","status":"active"}]}]"""
        val active = GroupRideRemoteStatusParser.classifyResponse("r1", 200, activeJson, "u1")
        assertTrue(active is GroupRideRemoteStatusOutcome.StillActive)
        assertEquals(2, (active as GroupRideRemoteStatusOutcome.StillActive).participantCount)

        val removedFromParticipants = GroupRideRemoteStatusParser.classifyResponse("r1", 200, activeJson, "u99")
        assertTrue(removedFromParticipants is GroupRideRemoteStatusOutcome.EndedOrRemoved)

        val completedJson = """[{"ride_id":"r1","name":"Pacific Coast","status":"completed","participants":[{"user_id":"u1","status":"active"}]}]"""
        assertTrue(GroupRideRemoteStatusParser.classifyResponse("r1", 200, completedJson, "u1") is GroupRideRemoteStatusOutcome.EndedOrRemoved)

        assertTrue(GroupRideRemoteStatusParser.classifyResponse("r1", 200, "[]", "u1") is GroupRideRemoteStatusOutcome.EndedOrRemoved)
        assertTrue(GroupRideRemoteStatusParser.classifyResponse("r1", 403, """{"code":"42501","message":"forbidden"}""", "u1") is GroupRideRemoteStatusOutcome.EndedOrRemoved)
        assertTrue(GroupRideRemoteStatusParser.classifyResponse("r1", 0, """{"message":"timeout"}""", "u1") is GroupRideRemoteStatusOutcome.TransientFailure)
        assertTrue(GroupRideRemoteStatusParser.classifyResponse("r1", 503, "", "u1") is GroupRideRemoteStatusOutcome.TransientFailure)
    }

    @Test
    fun groupRideCredentialCodecAndIdentityIsolationWorkCleanly() {
        val creds = NativeGroupRideCredentialStore.GroupRideCredentials(
            supabaseUrl = "https://demo.supabase.co",
            publishableKey = "pk_test",
            accessToken = fakeJwt("user-a", 2000L),
            refreshToken = "refresh-a",
            activeRideId = "ride-1"
        )
        val encoded = GroupRideCredentialCodec.encode(creds)
        assertEquals(creds, GroupRideCredentialCodec.decode(encoded))

        val sameUser = GroupRideCredentialStateMachine.applyAuthUpdate(
            current = creds,
            supabaseUrl = null,
            publishableKey = null,
            accessToken = fakeJwt("user-a", 3000L),
            refreshToken = "refresh-a2"
        )
        assertEquals(GroupRideCredentialStateMachine.UpdateStatus.UPDATED, sameUser.status)
        assertEquals("refresh-a2", sameUser.credentials?.refreshToken)

        val switchedUser = GroupRideCredentialStateMachine.applyAuthUpdate(
            current = creds,
            supabaseUrl = null,
            publishableKey = null,
            accessToken = fakeJwt("user-b", 3000L),
            refreshToken = "refresh-b"
        )
        assertEquals(GroupRideCredentialStateMachine.UpdateStatus.CLEARED_IDENTITY_CHANGED, switchedUser.status)
        assertNull(switchedUser.credentials)
    }

    private fun fakeJwt(sub: String, expSeconds: Long): String {
        val enc = Base64.getUrlEncoder().withoutPadding()
        val header = enc.encodeToString("""{"alg":"HS256","typ":"JWT"}""".toByteArray())
        val payload = enc.encodeToString("""{"sub":"$sub","exp":$expSeconds}""".toByteArray())
        return "$header.$payload.sig"
    }

    private class FixedPermissions(private val granted: Boolean) : LocationPermissionChecker {
        override fun hasLocationPermission(): Boolean = granted
        override fun hasFineLocationPermission(): Boolean = granted
    }

    private class FixedSettings(private val enabled: Boolean) : LocationSettingsInspector {
        override fun isLocationEnabled(): Boolean = enabled
    }

    private class FakeLocationGateway : LocationClientGateway {
        private var currentListener: LocationEngineListener? = null
        override fun subscribe(
            config: LocationEngineConfig,
            listener: LocationEngineListener
        ): LocationClientSubscription {
            currentListener = listener
            return object : LocationClientSubscription {
                override fun cancel() {
                    currentListener = null
                }
            }
        }

        fun emit(lat: Double, lon: Double, tsMs: Long) {
            currentListener?.onLocationMeasurement(
                NativeLocationMeasurement(
                    latitude = lat,
                    longitude = lon,
                    timestampMs = tsMs,
                    accuracyMeters = 4.0,
                    source = "gps"
                )
            )
        }
    }

    private class InMemorySoloStore : TrackingLocalStore {
        private val sessions = LinkedHashMap<String, TrackingSession>()
        private val samples = ArrayList<GpsSampleRecord>()
        private var nextId = 1L

        override suspend fun createSession(input: NewTrackingSession): TrackingSession {
            val entity = TrackingSession(
                id = input.id,
                name = input.name,
                status = input.status,
                source = input.source,
                providerKind = input.providerKind,
                createdAt = input.createdAt,
                startedAt = input.startedAt ?: input.createdAt,
                endedAt = input.endedAt,
                updatedAt = input.updatedAt ?: input.createdAt,
                durationMs = 0L,
                distanceMeters = 0.0,
                averageSpeedMps = null,
                maxSpeedMps = null,
                sampleCount = 0,
                filteredPointCount = 0,
                startLocation = null,
                endLocation = null,
                startLabel = null,
                endLabel = null,
                previewCoordinates = emptyList(),
                sampleRevision = 0L,
                statisticsVersion = 1,
                finalizationToken = null,
                checkpointCaptureAt = null,
                finalizationBoundary = null
            )
            sessions[input.id] = entity
            return entity
        }

        override suspend fun getSession(sessionId: String): TrackingSession? = sessions[sessionId]
        override suspend fun getAllSessions(): List<TrackingSession> = sessions.values.toList()
        override suspend fun getUnfinishedSessions(): List<TrackingSession> =
            sessions.values.filter { it.status.isUnfinished }

        override suspend fun getSessionsByStatuses(statuses: List<TrackingSessionStatus>): List<TrackingSession> =
            sessions.values.filter { it.status in statuses }

        override suspend fun appendSamples(
            sessionId: String,
            samples: List<NewGpsSample>,
            updatedAt: Long
        ): BatchSampleInsertResult {
            val session = sessions[sessionId] ?: throw SessionNotFoundException(sessionId)
            val ids = ArrayList<Long>()
            for (s in samples) {
                val id = nextId++
                this.samples.add(
                    GpsSampleRecord(
                        id = id,
                        sessionId = sessionId,
                        ordinal = s.ordinal,
                        sampleKey = s.sampleKey,
                        latitude = s.latitude,
                        longitude = s.longitude,
                        timestamp = s.timestamp,
                        capturedAt = s.capturedAt,
                        elapsedRealtimeNanos = s.elapsedRealtimeNanos,
                        accuracyMeters = s.accuracyMeters,
                        altitudeMeters = s.altitudeMeters,
                        verticalAccuracyMeters = s.verticalAccuracyMeters,
                        speedMps = s.speedMps,
                        speedAccuracyMps = s.speedAccuracyMps,
                        bearingDegrees = s.bearingDegrees,
                        bearingAccuracyDegrees = s.bearingAccuracyDegrees,
                        provider = s.provider,
                        source = s.source,
                        isMock = s.isMock
                    )
                )
                ids.add(id)
            }
            val total = this.samples.count { it.sessionId == sessionId }
            val updated = session.copy(sampleCount = total, updatedAt = updatedAt)
            sessions[sessionId] = updated
            return BatchSampleInsertResult(ids, ids.size, 0, total, updated)
        }

        override suspend fun updateSessionMetadata(
            sessionId: String,
            update: TrackingSessionMetadataUpdate,
            defaultUpdatedAt: Long
        ): TrackingSession = sessions[sessionId] ?: throw SessionNotFoundException(sessionId)

        override suspend fun finalizeSession(
            sessionId: String,
            status: TrackingSessionStatus,
            endedAt: Long,
            updatedAt: Long,
            startedAtHintMs: Long?
        ): TrackingSession {
            val existing = sessions[sessionId] ?: throw SessionNotFoundException(sessionId)
            val finalized = existing.copy(status = status, endedAt = endedAt, updatedAt = updatedAt)
            sessions[sessionId] = finalized
            return finalized
        }

        override suspend fun deleteSession(sessionId: String): Boolean {
            samples.removeAll { it.sessionId == sessionId }
            return sessions.remove(sessionId) != null
        }

        override suspend fun getSamplesForSession(sessionId: String): List<GpsSampleRecord> =
            samples.filter { it.sessionId == sessionId }

        override suspend fun getSamplesPage(sessionId: String, afterSampleId: Long, limit: Int): GpsSamplePage {
            val matching = getSamplesForSession(sessionId).filter { it.id > afterSampleId }
            val page = matching.take(limit)
            return GpsSamplePage(sessionId, afterSampleId, page.maxOfOrNull { it.id } ?: afterSampleId, matching.size > limit, page)
        }

        override suspend fun getSampleCount(sessionId: String): Int =
            samples.count { it.sessionId == sessionId }

        override suspend fun getLatestSample(sessionId: String): GpsSampleRecord? =
            samples.lastOrNull { it.sessionId == sessionId }
    }

    private class InMemoryGroupRideLocalStore : GroupRideLocalStore {
        private val records = LinkedHashMap<String, com.wayline.gps.tracking.db.GroupRideRecordEntity>()
        private val samples = ArrayList<GroupRideSampleEntity>()
        private var nextSampleId = 1L

        override suspend fun startOrResumeRecord(input: NewGroupRideRecord): GroupRideRecord {
            val existing = records[input.rideId]
            val entity = if (existing == null) {
                input.toEntity()
            } else {
                existing.copy(
                    name = input.name,
                    participantCount = maxOf(existing.participantCount, input.participantCount),
                    status = GroupRideLocalStatus.RECORDING.wireValue,
                    endedAt = null,
                    updatedAt = maxOf(existing.updatedAt, input.updatedAt)
                )
            }
            records[entity.rideId] = entity
            return entity.toDomain()
        }

        override suspend fun getRecord(rideId: String): GroupRideRecord? = records[rideId]?.toDomain()

        override suspend fun getAllRecords(): List<GroupRideRecord> =
            records.values.map { it.toDomain() }

        override suspend fun getUnfinishedRecords(): List<GroupRideRecord> =
            records.values.filter { it.status == GroupRideLocalStatus.RECORDING.wireValue }.map { it.toDomain() }

        override suspend fun updateMetadata(rideId: String, update: GroupRideMetadataUpdate, defaultUpdatedAt: Long): GroupRideRecord {
            val existing = records[rideId] ?: throw SessionNotFoundException(rideId)
            val updated = existing.copy(
                name = update.name ?: existing.name,
                participantCount = update.participantCount ?: existing.participantCount,
                updatedAt = update.updatedAt ?: defaultUpdatedAt
            )
            records[rideId] = updated
            return updated.toDomain()
        }

        override suspend fun appendSamples(rideId: String, samples: List<NewGpsSample>, updatedAt: Long): GroupRideSampleAppendResult {
            val existing = records[rideId] ?: throw SessionNotFoundException(rideId)
            val insertedIds = ArrayList<Long>()
            var ord = this.samples.count { it.rideId == rideId }
            for (s in samples) {
                val id = nextSampleId++
                this.samples.add(s.toGroupRideEntity(rideId, s.ordinal ?: ord++, s.sampleKey ?: "k:$rideId:$id").copy(id = id))
                insertedIds.add(id)
            }
            val ordered = getSamplesChronological(rideId)
            val stats = GroupRideRouteStatsCalculator.compute(existing.startedAt, existing.endedAt, ordered)
            val updated = existing.copy(
                sampleCount = ordered.size,
                distanceMeters = stats.totalDistanceMeters,
                averageSpeedMps = stats.averageSpeedMps,
                maxSpeedMps = stats.maxSpeedMps,
                durationMs = stats.durationMs,
                checkpointCaptureAt = stats.checkpointCaptureAt,
                updatedAt = updatedAt
            )
            records[rideId] = updated
            return GroupRideSampleAppendResult(insertedIds, insertedIds.size, 0, ordered.size, updated.toDomain())
        }

        override suspend fun finalizeRecord(rideId: String, status: GroupRideLocalStatus, endedAt: Long, updatedAt: Long): GroupRideRecord {
            val existing = records[rideId] ?: throw SessionNotFoundException(rideId)
            if (existing.status == GroupRideLocalStatus.COMPLETED.wireValue && status == GroupRideLocalStatus.INTERRUPTED) {
                return existing.toDomain()
            }
            val ordered = getSamplesChronological(rideId)
            val stats = GroupRideRouteStatsCalculator.compute(existing.startedAt, endedAt, ordered)
            val updated = existing.copy(
                status = status.wireValue,
                endedAt = endedAt,
                updatedAt = updatedAt,
                durationMs = stats.durationMs,
                distanceMeters = stats.totalDistanceMeters,
                sampleCount = ordered.size
            )
            records[rideId] = updated
            return updated.toDomain()
        }

        override suspend fun getSamplesPage(rideId: String, afterSampleId: Long, limit: Int): GroupRideSamplePage {
            val ordered = getSamplesChronological(rideId).filter { it.id > afterSampleId }
            return GroupRideSamplePage(rideId, afterSampleId, ordered.lastOrNull()?.id ?: afterSampleId, false, ordered)
        }

        override suspend fun getSamplesChronological(rideId: String): List<GroupRideSampleRecord> =
            samples.filter { it.rideId == rideId }.map { it.toDomain() }

        override suspend fun deleteRecord(rideId: String): Boolean {
            samples.removeAll { it.rideId == rideId }
            return records.remove(rideId) != null
        }
    }
}
