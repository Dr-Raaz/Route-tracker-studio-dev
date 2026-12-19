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
import com.wayline.gps.tracking.db.SessionConflictException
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

        val completedJson = """[{"ride_id":"r1","name":"Pacific Coast","status":"completed","ended_at":"2026-12-19T10:15:30.250Z","participants":[{"user_id":"u1","status":"active"}]}]"""
        val completedOutcome = GroupRideRemoteStatusParser.classifyResponse("r1", 200, completedJson, "u1")
        assertTrue(completedOutcome is GroupRideRemoteStatusOutcome.EndedOrRemoved)
        assertEquals(
            1_797_675_330_250L,
            (completedOutcome as GroupRideRemoteStatusOutcome.EndedOrRemoved).endedAtMs
        )

        assertTrue(GroupRideRemoteStatusParser.classifyResponse("r1", 200, "[]", "u1") is GroupRideRemoteStatusOutcome.EndedOrRemoved)
        assertTrue(GroupRideRemoteStatusParser.classifyResponse("r1", 403, """{"code":"42501","message":"forbidden"}""", "u1") is GroupRideRemoteStatusOutcome.EndedOrRemoved)
        assertTrue(GroupRideRemoteStatusParser.classifyResponse("r1", 0, """{"message":"timeout"}""", "u1") is GroupRideRemoteStatusOutcome.TransientFailure)
        assertTrue(GroupRideRemoteStatusParser.classifyResponse("r1", 503, "", "u1") is GroupRideRemoteStatusOutcome.TransientFailure)
    }

    @Test
    fun remoteEndedAtParserHandlesOffsetsFractionalSecondsAndRejectsInvalidValues() {
        val utcMs = GroupRideRemoteStatusParser.parseRemoteEndedAtMs("2026-12-19T10:15:30.25Z")
        assertEquals(1_797_675_330_250L, utcMs)
        // +05:30 offset representing the exact same instant
        assertEquals(utcMs, GroupRideRemoteStatusParser.parseRemoteEndedAtMs("2026-12-19T15:45:30.250000+05:30"))
        // -05:00 offset representing the exact same instant
        assertEquals(utcMs, GroupRideRemoteStatusParser.parseRemoteEndedAtMs("2026-12-19T05:15:30.250-05:00"))
        // PostgreSQL space separator + short +00 offset
        assertEquals(1_797_675_330_000L, GroupRideRemoteStatusParser.parseRemoteEndedAtMs("2026-12-19 10:15:30+00"))

        assertNull(GroupRideRemoteStatusParser.parseRemoteEndedAtMs(null))
        assertNull(GroupRideRemoteStatusParser.parseRemoteEndedAtMs(""))
        assertNull(GroupRideRemoteStatusParser.parseRemoteEndedAtMs("not-a-timestamp"))
        assertNull(GroupRideRemoteStatusParser.parseRemoteEndedAtMs("2026-02-30T10:00:00Z"))
        assertNull(GroupRideRemoteStatusParser.parseRemoteEndedAtMs("2026-13-01T00:00:00Z"))
        assertNull(GroupRideRemoteStatusParser.parseRemoteEndedAtMs("2026-12-19T25:00:00Z"))
        assertNull(GroupRideRemoteStatusParser.parseRemoteEndedAtMs("1970-01-01T00:00:00Z"))
        assertNull(GroupRideRemoteStatusParser.parseRemoteEndedAtMs(12345))
    }

    @Test
    fun recoveryCoordinatorPreservesAuthoritativeEndedAtForCompletedCancelledAndLateReconnect() = runTest {
        val startedAtMs = 1_797_670_000_000L
        val completedRemoteEndedAtMs = startedAtMs + 1_800_000L // +30 min
        val cancelledRemoteEndedAtMs = startedAtMs + 300_000L // +5 min
        val delayedReconnectNowMs = startedAtMs + 86_400_000L // +24 hours later!

        val groupStore = InMemoryGroupRideLocalStore()
        val groupRepo = GroupRideRepository(groupStore, UnconfinedTestDispatcher(testScheduler)) { delayedReconnectNowMs }

        groupRepo.startOrResumeRecord(
            NewGroupRideRecord(
                rideId = "ride-completed",
                name = "Morning Run",
                createdAt = startedAtMs,
                startedAt = startedAtMs
            )
        )
        groupRepo.appendSamples(
            "ride-completed",
            listOf(
                NewGpsSample(latitude = 37.80, longitude = -122.40, timestamp = startedAtMs + 60_000L, accuracyMeters = 4.0),
                NewGpsSample(latitude = 37.81, longitude = -122.41, timestamp = startedAtMs + 120_000L, accuracyMeters = 4.0)
            )
        )

        groupRepo.startOrResumeRecord(
            NewGroupRideRecord(
                rideId = "ride-cancelled",
                name = "Cancelled Ride",
                createdAt = startedAtMs,
                startedAt = startedAtMs
            )
        )
        groupRepo.appendSample(
            "ride-cancelled",
            NewGpsSample(latitude = 37.82, longitude = -122.42, timestamp = startedAtMs + 30_000L, accuracyMeters = 5.0)
        )

        val transport = object : GroupRideRemoteStatusTransport {
            override fun checkRideStatus(
                credentials: NativeGroupRideCredentialStore.GroupRideCredentials
            ): GroupRideRemoteStatusOutcome {
                return when (credentials.activeRideId) {
                    "ride-completed" -> GroupRideRemoteStatusOutcome.EndedOrRemoved(
                        rideId = credentials.activeRideId,
                        reason = "Group Ride remote status is 'completed'.",
                        endedAtMs = completedRemoteEndedAtMs
                    )
                    "ride-cancelled" -> GroupRideRemoteStatusOutcome.EndedOrRemoved(
                        rideId = credentials.activeRideId,
                        reason = "Group Ride remote status is 'cancelled'.",
                        endedAtMs = cancelledRemoteEndedAtMs
                    )
                    else -> GroupRideRemoteStatusOutcome.TransientFailure("Unexpected ride")
                }
            }
        }

        val coordinator = GroupRideRecoveryCoordinator(groupRepo, transport) { delayedReconnectNowMs }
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
            onResumeRide = { _, _ -> false }
        )

        assertEquals(listOf("ride-completed", "ride-cancelled"), summary.finalizedRideIds)

        // Completed ride preserves authoritative ended_at rather than 24h-later reconnect time.
        val completedRecord = groupRepo.getRecord("ride-completed")!!
        assertEquals(GroupRideLocalStatus.COMPLETED, completedRecord.status)
        assertEquals(completedRemoteEndedAtMs, completedRecord.endedAt)
        assertEquals(completedRemoteEndedAtMs - startedAtMs, completedRecord.durationMs)
        // All GPS samples remain completely intact after finalization.
        assertEquals(2, completedRecord.sampleCount)
        assertEquals(2, groupRepo.getSamplesChronological("ride-completed").size)

        // Cancelled ride also preserves authoritative remote ended_at.
        val cancelledRecord = groupRepo.getRecord("ride-cancelled")!!
        assertEquals(GroupRideLocalStatus.COMPLETED, cancelledRecord.status)
        assertEquals(cancelledRemoteEndedAtMs, cancelledRecord.endedAt)
        assertEquals(1, cancelledRecord.sampleCount)
        assertEquals(1, groupRepo.getSamplesChronological("ride-cancelled").size)

        // Repeated reconciliation and repeated direct finalizeRecord must NOT overwrite original endedAt.
        val secondPass = coordinator.reconcileUnfinishedRecords(
            loadCredentials = { rideId ->
                NativeGroupRideCredentialStore.GroupRideCredentials(
                    supabaseUrl = "https://example.supabase.co",
                    publishableKey = "anon-key",
                    accessToken = "token",
                    refreshToken = "refresh",
                    activeRideId = rideId
                )
            },
            onResumeRide = { _, _ -> false }
        )
        assertEquals(0, secondPass.inspectedCount)

        val directRefinalize = groupRepo.finalizeRecord(
            rideId = "ride-completed",
            status = GroupRideLocalStatus.COMPLETED,
            endedAt = delayedReconnectNowMs + 99_999L,
            updatedAt = delayedReconnectNowMs + 99_999L
        )
        assertEquals(completedRemoteEndedAtMs, directRefinalize.endedAt)
        assertEquals(2, groupRepo.getSamplesChronological("ride-completed").size)
    }

    @Test
    fun recoveryCoordinatorFallsBackSafelyForMissingMalformedAndSkewedRemoteTimestamps() = runTest {
        val startedAtMs = 1_797_670_000_000L
        val checkpointAtMs = startedAtMs + 45_000L
        val clockNowMs = startedAtMs + 600_000L

        val groupStore = InMemoryGroupRideLocalStore()
        val groupRepo = GroupRideRepository(groupStore, UnconfinedTestDispatcher(testScheduler)) { clockNowMs }

        // Ride A: missing remote ended_at + valid checkpointCaptureAt -> uses checkpointCaptureAt
        groupRepo.startOrResumeRecord(
            NewGroupRideRecord(rideId = "ride-fallback-checkpoint", name = "Checkpoint Ride", createdAt = startedAtMs, startedAt = startedAtMs)
        )
        groupRepo.appendSample(
            "ride-fallback-checkpoint",
            NewGpsSample(latitude = 37.80, longitude = -122.40, timestamp = checkpointAtMs, accuracyMeters = 4.0)
        )

        // Ride B: malformed remote ended_at + no checkpointCaptureAt -> uses fallback clockMs
        groupRepo.startOrResumeRecord(
            NewGroupRideRecord(rideId = "ride-fallback-clock", name = "Clock Ride", createdAt = startedAtMs, startedAt = startedAtMs)
        )

        // Ride C: skewed remote ended_at earlier than startedAt -> clamped to >= startedAt
        groupRepo.startOrResumeRecord(
            NewGroupRideRecord(rideId = "ride-skewed-early", name = "Skewed Ride", createdAt = startedAtMs, startedAt = startedAtMs)
        )

        val transport = object : GroupRideRemoteStatusTransport {
            override fun checkRideStatus(
                credentials: NativeGroupRideCredentialStore.GroupRideCredentials
            ): GroupRideRemoteStatusOutcome {
                return when (credentials.activeRideId) {
                    "ride-fallback-checkpoint" -> GroupRideRemoteStatusOutcome.EndedOrRemoved(
                        rideId = credentials.activeRideId,
                        reason = "missing ended_at",
                        endedAtMs = null
                    )
                    "ride-fallback-clock" -> GroupRideRemoteStatusParser.classifyResponse(
                        rideId = credentials.activeRideId,
                        httpStatus = 200,
                        responseBody = """[{"ride_id":"ride-fallback-clock","status":"completed","ended_at":"invalid-date","participants":[]}]""",
                        callerUserId = "u1"
                    )
                    "ride-skewed-early" -> GroupRideRemoteStatusOutcome.EndedOrRemoved(
                        rideId = credentials.activeRideId,
                        reason = "clock skew",
                        endedAtMs = startedAtMs - 10_000L
                    )
                    else -> GroupRideRemoteStatusOutcome.TransientFailure("Unexpected")
                }
            }
        }

        val coordinator = GroupRideRecoveryCoordinator(groupRepo, transport) { clockNowMs }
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
            onResumeRide = { _, _ -> false }
        )

        assertEquals(3, summary.finalizedRideIds.size)
        assertEquals(checkpointAtMs, groupRepo.getRecord("ride-fallback-checkpoint")?.endedAt)
        assertEquals(clockNowMs, groupRepo.getRecord("ride-fallback-clock")?.endedAt)
        assertEquals(startedAtMs, groupRepo.getRecord("ride-skewed-early")?.endedAt)
        assertEquals(1, groupRepo.getSamplesChronological("ride-fallback-checkpoint").size)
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

    @Test
    fun deterministicGroupRideSampleKeySuppressesDuplicatesAndSeparatesDistinctFixes() {
        val m1 = NativeLocationMeasurement(
            latitude = 37.7749001,
            longitude = -122.4194001,
            timestampMs = 1_760_000_005_000L,
            capturedAtMs = 1_760_000_005_000L,
            elapsedRealtimeNanos = 99_000_000_000L,
            accuracyMeters = 5.0,
            altitudeMeters = null,
            verticalAccuracyMeters = null,
            speedMps = null,
            speedAccuracyMps = null,
            bearingDegrees = null,
            bearingAccuracyDegrees = null,
            provider = "gps",
            isMock = false
        )
        val duplicate = m1.copy(latitude = 37.7749002, longitude = -122.4194002)
        val distinctTime = m1.copy(timestampMs = 1_760_000_009_000L)
        val distinctLocation = m1.copy(latitude = 37.7755, longitude = -122.4194)

        val k1 = TrackingServiceController.buildGroupRideSampleKey("ride-1", m1)
        assertEquals(k1, TrackingServiceController.buildGroupRideSampleKey("ride-1", duplicate))
        assertTrue(k1 != TrackingServiceController.buildGroupRideSampleKey("ride-1", distinctTime))
        assertTrue(k1 != TrackingServiceController.buildGroupRideSampleKey("ride-1", distinctLocation))
        assertTrue(k1 != TrackingServiceController.buildGroupRideSampleKey("ride-2", m1))
    }

    @Test
    fun completedGroupRideCannotBeResumedAndStateRegistryTracksLifecycle() = runTest {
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
        val registry = GroupRideRecordingStateRegistry()
        val controllerScope = CoroutineScope(SupervisorJob() + StandardTestDispatcher(testScheduler))
        val controller = TrackingServiceController(
            repository = soloRepo,
            locationEngine = engine,
            permissionChecker = FixedPermissions(true),
            serviceScope = controllerScope,
            clockMs = { now },
            groupRideRepository = groupRepo,
            groupRideStateRegistry = registry
        )

        val started = controller.startGroupRideRecording(
            NewGroupRideRecord(rideId = "ride-phase3", name = "Coastal Ride", createdAt = now)
        )
        assertTrue(started is LocationEngineStartResult.Started)
        assertEquals(GroupRideRecordingStatusSnapshot.PHASE_ACQUIRING, registry.current().phase)
        assertEquals("ride-phase3", registry.current().activeRideId)

        now += 4_000L
        gateway.emit(37.8000, -122.4000, now)
        advanceUntilIdle()
        assertEquals(GroupRideRecordingStatusSnapshot.PHASE_ACTIVE, registry.current().phase)
        assertEquals(1, registry.current().sampleCount)

        // Stop ride cleanly with explicit authoritative endedAtMs
        val authoritativeEnd = now + 60_000L
        val finalized = controller.stopGroupRideRecording(
            rideId = "ride-phase3",
            targetStatus = GroupRideLocalStatus.COMPLETED,
            endedAtMs = authoritativeEnd
        )
        assertNotNull(finalized)
        assertEquals(authoritativeEnd, finalized?.endedAt)
        assertEquals(GroupRideRecordingStatusSnapshot.PHASE_STOPPED, registry.current().phase)
        assertNull(registry.current().activeRideId)

        // Attempting to restart the COMPLETED ride must be rejected without mutating endedAt
        val restartAttempt = controller.startGroupRideRecording(
            NewGroupRideRecord(rideId = "ride-phase3", name = "Coastal Ride", createdAt = now + 120_000L)
        )
        assertTrue(restartAttempt is LocationEngineStartResult.Rejected)
        assertTrue((restartAttempt as LocationEngineStartResult.Rejected).error is LocationEngineError.AlreadyRunning)
        assertEquals(GroupRideLocalStatus.COMPLETED, groupRepo.getRecord("ride-phase3")?.status)
        assertEquals(authoritativeEnd, groupRepo.getRecord("ride-phase3")?.endedAt)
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
            if (existing != null && existing.status == GroupRideLocalStatus.COMPLETED.wireValue) {
                throw SessionConflictException(
                    "Group Ride '${input.rideId}' has already completed and cannot be resumed."
                )
            }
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
            if (existing.status == GroupRideLocalStatus.COMPLETED.wireValue && existing.endedAt != null) {
                return existing.toDomain()
            }
            val resolvedEndAt = maxOf(endedAt, existing.startedAt)
            val ordered = getSamplesChronological(rideId)
            val stats = GroupRideRouteStatsCalculator.compute(existing.startedAt, resolvedEndAt, ordered)
            val updated = existing.copy(
                status = status.wireValue,
                endedAt = resolvedEndAt,
                updatedAt = maxOf(updatedAt, existing.updatedAt),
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
