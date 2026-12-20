package com.wayline.gps.tracking.service

import com.wayline.gps.tracking.db.BatchSampleInsertResult
import com.wayline.gps.tracking.db.GpsSamplePage
import com.wayline.gps.tracking.db.GpsSampleRecord
import com.wayline.gps.tracking.db.GroupRideLocalStatus
import com.wayline.gps.tracking.db.GroupRideLocalStore
import com.wayline.gps.tracking.db.GroupRideMetadataUpdate
import com.wayline.gps.tracking.db.GroupRideRecord
import com.wayline.gps.tracking.db.GroupRideRecordEntity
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
import com.wayline.gps.tracking.db.TrackingSessionSnapshot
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
import kotlinx.coroutines.cancel
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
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
                participantUserId = "user-a",
                trackingSessionId = "grs-user-a-1",
                name = "Sunset Cruise",
                groupUsername = "sunset_cruise",
                transportCategory = "motorcycle",
                role = "rider",
                createdAt = now
            )
        )
        assertTrue(firstStart is LocationEngineStartResult.Started)

        // Duplicate startGroupRideRecording for the same (rideId, participantUserId) is idempotent.
        val duplicateStart = controller.startGroupRideRecording(
            NewGroupRideRecord(
                rideId = "ride-active-1",
                participantUserId = "user-a",
                trackingSessionId = "grs-user-a-dup",
                name = "Sunset Cruise Updated",
                transportCategory = "motorcycle",
                role = "rider",
                participantCount = 4,
                createdAt = now
            )
        )
        assertTrue(duplicateStart is LocationEngineStartResult.Started)
        val afterDup = groupRepo.getRecord("ride-active-1", "user-a")!!
        assertEquals("Sunset Cruise Updated", afterDup.name)
        assertEquals("grs-user-a-1", afterDup.trackingSessionId)

        now += 5_000L
        gateway.emit(37.8000, -122.4000, now)
        advanceUntilIdle()
        assertEquals(1, soloRepo.getSampleCount("solo-1"))
        assertEquals(1, groupRepo.getRecord("ride-active-1", "user-a")?.sampleCount)

        // Service killed / process death:
        // Solo route marks INTERRUPTED, while Group Ride preserves status='recording' and all samples
        // so sticky recovery / connectivity return verifies remotely.
        now += 10_000L
        controller.handleServiceDestroyed()

        assertEquals(TrackingSessionStatus.INTERRUPTED, soloRepo.getSession("solo-1")?.status)
        val preservedGroupRide = groupRepo.getRecord("ride-active-1", "user-a")!!
        assertEquals(GroupRideLocalStatus.RECORDING, preservedGroupRide.status)
        assertEquals(1, preservedGroupRide.sampleCount)
        assertNull(preservedGroupRide.endedAt)
    }

    @Test
    fun recoveryCoordinatorResumesActiveRideFinalizesEndedRideAndPreservesOfflineRide() = runTest {
        val now = 1_760_000_000_000L
        val groupStore = InMemoryGroupRideLocalStore()
        val groupRepo = GroupRideRepository(groupStore, UnconfinedTestDispatcher(testScheduler)) { now }

        val activeRec = groupRepo.startOrResumeRecord(
            NewGroupRideRecord(
                rideId = "ride-still-active",
                participantUserId = "user-a",
                trackingSessionId = "grs-active-a",
                name = "Hill Loop",
                createdAt = now
            )
        )
        groupRepo.appendSample(
            activeRec.localRecordId,
            NewGpsSample(latitude = 37.81, longitude = -122.41, timestamp = now + 2_000L, accuracyMeters = 4.0),
            expectedParticipantUserId = "user-a"
        )

        val endedRec = groupRepo.startOrResumeRecord(
            NewGroupRideRecord(
                rideId = "ride-ended-remote",
                participantUserId = "user-a",
                trackingSessionId = "grs-ended-a",
                name = "Bay Run",
                createdAt = now
            )
        )
        groupRepo.appendSample(
            endedRec.localRecordId,
            NewGpsSample(latitude = 37.82, longitude = -122.42, timestamp = now + 3_000L, accuracyMeters = 5.0),
            expectedParticipantUserId = "user-a"
        )

        val offlineRec = groupRepo.startOrResumeRecord(
            NewGroupRideRecord(
                rideId = "ride-offline",
                participantUserId = "user-a",
                trackingSessionId = "grs-offline-a",
                name = "Ridge Tour",
                createdAt = now
            )
        )
        groupRepo.appendSample(
            offlineRec.localRecordId,
            NewGpsSample(latitude = 37.83, longitude = -122.43, timestamp = now + 4_000L, accuracyMeters = 6.0),
            expectedParticipantUserId = "user-a"
        )

        // Legacy v2 record with NULL unknown ownership MUST NEVER be recovered or finalized.
        groupStore.seedLegacyRecord(rideId = "ride-legacy-null", name = "Legacy Unknown", startedAt = now)

        var rotatedTokens: Pair<String, String>? = null
        val resumed = mutableListOf<String>()
        val finalizedNotifications = mutableListOf<Pair<String, String>>()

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

        val coordinator = GroupRideRecoveryCoordinator(groupRepo, transport, clockMs = { now + 30_000L })
        val summary = coordinator.reconcileUnfinishedRecords(
            participantUserId = "user-a",
            loadCredentials = { rideId, expectedUid ->
                NativeGroupRideCredentialStore.GroupRideCredentials(
                    supabaseUrl = "https://example.supabase.co",
                    publishableKey = "anon-key",
                    accessToken = fakeJwt(expectedUid, 9_999_999_999L),
                    refreshToken = "refresh",
                    activeRideId = rideId,
                    participantUserId = expectedUid
                )
            },
            onTokensRotated = { access, refresh -> rotatedTokens = access to refresh },
            onResumeRide = { record, outcome ->
                assertEquals(1, record.sampleCount)
                resumed.add("${record.rideId}:${outcome.participantCount}")
                true
            },
            onRideFinalized = { rideId, localRecordId ->
                finalizedNotifications.add(rideId to localRecordId)
            }
        )

        assertEquals(3, summary.inspectedCount)
        assertEquals(listOf("ride-still-active"), summary.resumedRideIds)
        assertEquals(listOf("ride-still-active:3"), resumed)
        assertEquals(listOf("ride-ended-remote"), summary.finalizedRideIds)
        assertEquals(listOf("ride-ended-remote" to endedRec.localRecordId), finalizedNotifications)
        assertEquals(listOf("ride-offline"), summary.pendingRetryRideIds)
        assertEquals("new-access" to "new-refresh", rotatedTokens)

        // Verify Room statuses and preserved sample counts
        assertEquals(GroupRideLocalStatus.RECORDING, groupRepo.getRecordByLocalId(activeRec.localRecordId)?.status)
        assertEquals(1, groupRepo.getRecordByLocalId(activeRec.localRecordId)?.sampleCount)

        assertEquals(GroupRideLocalStatus.COMPLETED, groupRepo.getRecordByLocalId(endedRec.localRecordId)?.status)
        assertEquals(1, groupRepo.getRecordByLocalId(endedRec.localRecordId)?.sampleCount)

        // Offline ride stays untouched in 'recording' waiting for connectivity return
        assertEquals(GroupRideLocalStatus.RECORDING, groupRepo.getRecordByLocalId(offlineRec.localRecordId)?.status)
        assertEquals(1, groupRepo.getRecordByLocalId(offlineRec.localRecordId)?.sampleCount)

        // Legacy NULL-owner record remains untouched and invisible to user-a
        assertEquals(GroupRideLocalStatus.RECORDING, groupRepo.getRecordByLocalId("legacy:ride-legacy-null")?.status)
        assertNull(groupRepo.getRecordByLocalId("legacy:ride-legacy-null")?.participantUserId)
    }

    @Test
    fun sameRideIdUnderDifferentUsersIsStrictlyIsolatedAcrossStorageStatusAndDelete() = runTest {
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

        // User A starts recording ride "shared-ride-99"
        val startA = controller.startGroupRideRecording(
            NewGroupRideRecord(
                rideId = "shared-ride-99",
                participantUserId = "user-a",
                trackingSessionId = "grs-a-99",
                name = "Shared Ride",
                createdAt = now
            )
        )
        assertTrue(startA is LocationEngineStartResult.Started)
        now += 3_000L
        gateway.emit(37.7700, -122.4100, now)
        advanceUntilIdle()
        assertEquals("user-a", registry.current().activeParticipantUserId)
        assertEquals("grr:grs-a-99", registry.current().activeLocalRecordId)

        // Account switch: User B starts recording the SAME rideId "shared-ride-99"
        // User A's active recording must stop cleanly without deleting User A's saved history.
        now += 5_000L
        val startB = controller.startGroupRideRecording(
            NewGroupRideRecord(
                rideId = "shared-ride-99",
                participantUserId = "user-b",
                trackingSessionId = "grs-b-99",
                name = "Shared Ride",
                createdAt = now
            )
        )
        assertTrue(startB is LocationEngineStartResult.Started)
        now += 3_000L
        gateway.emit(37.7800, -122.4200, now)
        advanceUntilIdle()

        val recA = groupRepo.getRecord("shared-ride-99", "user-a")!!
        val recB = groupRepo.getRecord("shared-ride-99", "user-b")!!
        assertNotEquals(recA.localRecordId, recB.localRecordId)
        assertNotEquals(recA.trackingSessionId, recB.trackingSessionId)
        assertEquals(GroupRideLocalStatus.INTERRUPTED, recA.status)
        assertEquals(GroupRideLocalStatus.RECORDING, recB.status)
        assertEquals(1, recA.sampleCount)
        assertEquals(1, recB.sampleCount)
        assertEquals(37.7700, groupRepo.getSamplesChronological(recA.localRecordId, "user-a").single().latitude, 0.0001)
        assertEquals(37.7800, groupRepo.getSamplesChronological(recB.localRecordId, "user-b").single().latitude, 0.0001)

        // Cross-account delete MUST return false and leave User A's record intact.
        assertFalse(groupRepo.deleteRecordForParticipant("shared-ride-99", "user-b", recA.localRecordId))
        assertNotNull(groupRepo.getRecordByLocalId(recA.localRecordId))

        // Scoped listRecords returns only own records.
        assertEquals(listOf(recA.localRecordId), groupRepo.getRecordsForParticipant("user-a").map { it.localRecordId })
        assertEquals(listOf(recB.localRecordId), groupRepo.getRecordsForParticipant("user-b").map { it.localRecordId })

        // Stopping User B completes only User B's record.
        controller.stopGroupRideRecording(
            rideId = "shared-ride-99",
            participantUserId = "user-b",
            targetStatus = GroupRideLocalStatus.COMPLETED,
            endedAtMs = now + 1_000L
        )
        assertEquals(GroupRideLocalStatus.COMPLETED, groupRepo.getRecordByLocalId(recB.localRecordId)?.status)
        assertEquals(GroupRideLocalStatus.INTERRUPTED, groupRepo.getRecordByLocalId(recA.localRecordId)?.status)
    }

    @Test
    fun legacyUnknownOwnerRecordCannotBeClaimedModifiedAppendedOrRecovered() = runTest {
        val now = 1_760_000_000_000L
        val groupStore = InMemoryGroupRideLocalStore()
        val groupRepo = GroupRideRepository(groupStore, UnconfinedTestDispatcher(testScheduler)) { now }

        groupStore.seedLegacyRecord(rideId = "legacy-ride-1", name = "Old v2 Ride", startedAt = now)

        assertTrue(groupRepo.getRecordsForParticipant("user-a").isEmpty())
        assertTrue(groupRepo.getUnfinishedRecordsForParticipant("user-a").isEmpty())
        assertNull(groupRepo.getRecord("legacy-ride-1", "user-a"))
        assertFalse(groupRepo.deleteRecordForParticipant("legacy-ride-1", "user-a", "legacy:legacy-ride-1"))

        var appendRejected = false
        try {
            groupRepo.appendSample(
                localRecordId = "legacy:legacy-ride-1",
                sample = NewGpsSample(latitude = 37.8, longitude = -122.4, timestamp = now + 1000L, accuracyMeters = 4.0)
            )
        } catch (_: SessionConflictException) {
            appendRejected = true
        }
        assertTrue(appendRejected)

        var finalizeRejected = false
        try {
            groupRepo.finalizeRecord(
                localRecordId = "legacy:legacy-ride-1",
                status = GroupRideLocalStatus.COMPLETED,
                endedAt = now + 5000L,
                expectedParticipantUserId = "user-a"
            )
        } catch (_: SessionConflictException) {
            finalizeRejected = true
        }
        assertTrue(finalizeRejected)
    }

    @Test
    fun simultaneousSoloAndGroupRideStayIsolatedAcrossBothStopOrdersAndSoloNotFound() = runTest {
        // Order 1: stop solo first, Group Ride keeps recording on the shared engine.
        run {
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
            val controller = TrackingServiceController(
                repository = soloRepo,
                locationEngine = engine,
                permissionChecker = FixedPermissions(true),
                serviceScope = CoroutineScope(SupervisorJob() + StandardTestDispatcher(testScheduler)),
                clockMs = { now },
                groupRideRepository = groupRepo
            )

            assertTrue(controller.startSession(TrackingStartRequest("solo-order-1", "Solo 1")) is SessionStartOutcome.Started)
            assertTrue(
                controller.startGroupRideRecording(
                    NewGroupRideRecord(
                        rideId = "group-order-1",
                        participantUserId = "user-a",
                        trackingSessionId = "grs-order-1",
                        name = "Group 1",
                        createdAt = now
                    )
                ) is LocationEngineStartResult.Started
            )

            now += 2_000L
            gateway.emit(37.70, -122.40, now)
            advanceUntilIdle()
            assertEquals(1, soloRepo.getSampleCount("solo-order-1"))
            assertEquals(1, groupRepo.getRecord("group-order-1", "user-a")?.sampleCount)

            // Stop solo first -> engine MUST remain active for Group Ride.
            assertTrue(controller.stopSession() is SessionStopOutcome.Stopped)
            assertTrue(engine.isActive())
            assertTrue(TrackingConsumerId.GROUP_RIDE_RECORDING in engine.getActiveConsumerIds())

            now += 4_000L
            gateway.emit(37.71, -122.41, now)
            advanceUntilIdle()
            assertEquals(1, soloRepo.getSampleCount("solo-order-1"))
            assertEquals(2, groupRepo.getRecord("group-order-1", "user-a")?.sampleCount)

            // Stopping Group Ride now releases the last consumer and stops engine.
            controller.stopGroupRideRecording("group-order-1", "user-a")
            assertFalse(engine.isActive())
        }

        // Order 2: stop Group Ride first, solo keeps recording on the shared engine.
        run {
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
            val controller = TrackingServiceController(
                repository = soloRepo,
                locationEngine = engine,
                permissionChecker = FixedPermissions(true),
                serviceScope = CoroutineScope(SupervisorJob() + StandardTestDispatcher(testScheduler)),
                clockMs = { now },
                groupRideRepository = groupRepo
            )

            assertTrue(controller.startSession(TrackingStartRequest("solo-order-2", "Solo 2")) is SessionStartOutcome.Started)
            assertTrue(
                controller.startGroupRideRecording(
                    NewGroupRideRecord(
                        rideId = "group-order-2",
                        participantUserId = "user-a",
                        trackingSessionId = "grs-order-2",
                        name = "Group 2",
                        createdAt = now
                    )
                ) is LocationEngineStartResult.Started
            )

            now += 2_000L
            gateway.emit(37.80, -122.40, now)
            advanceUntilIdle()

            // Stop Group Ride first -> engine MUST remain active for solo route recording.
            controller.stopGroupRideRecording("group-order-2", "user-a")
            assertTrue(engine.isActive())
            assertTrue(TrackingConsumerId.ROUTE_RECORDING in engine.getActiveConsumerIds())

            now += 4_000L
            gateway.emit(37.81, -122.41, now)
            advanceUntilIdle()
            assertEquals(2, soloRepo.getSampleCount("solo-order-2"))
            assertEquals(1, groupRepo.getRecord("group-order-2", "user-a")?.sampleCount)

            assertTrue(controller.stopSession() is SessionStopOutcome.Stopped)
            assertFalse(engine.isActive())
        }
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
        assertEquals(utcMs, GroupRideRemoteStatusParser.parseRemoteEndedAtMs("2026-12-19T15:45:30.250000+05:30"))
        assertEquals(utcMs, GroupRideRemoteStatusParser.parseRemoteEndedAtMs("2026-12-19T05:15:30.250-05:00"))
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
        val completedRemoteEndedAtMs = startedAtMs + 1_800_000L
        val cancelledRemoteEndedAtMs = startedAtMs + 300_000L
        val delayedReconnectNowMs = startedAtMs + 86_400_000L

        val groupStore = InMemoryGroupRideLocalStore()
        val groupRepo = GroupRideRepository(groupStore, UnconfinedTestDispatcher(testScheduler)) { delayedReconnectNowMs }

        val completedInit = groupRepo.startOrResumeRecord(
            NewGroupRideRecord(
                rideId = "ride-completed",
                participantUserId = "user-a",
                trackingSessionId = "grs-comp-a",
                name = "Morning Run",
                createdAt = startedAtMs,
                startedAt = startedAtMs
            )
        )
        groupRepo.appendSamples(
            completedInit.localRecordId,
            listOf(
                NewGpsSample(latitude = 37.80, longitude = -122.40, timestamp = startedAtMs + 60_000L, accuracyMeters = 4.0),
                NewGpsSample(latitude = 37.81, longitude = -122.41, timestamp = startedAtMs + 120_000L, accuracyMeters = 4.0)
            ),
            expectedParticipantUserId = "user-a"
        )

        val cancelledInit = groupRepo.startOrResumeRecord(
            NewGroupRideRecord(
                rideId = "ride-cancelled",
                participantUserId = "user-a",
                trackingSessionId = "grs-canc-a",
                name = "Cancelled Ride",
                createdAt = startedAtMs,
                startedAt = startedAtMs
            )
        )
        groupRepo.appendSample(
            cancelledInit.localRecordId,
            NewGpsSample(latitude = 37.82, longitude = -122.42, timestamp = startedAtMs + 30_000L, accuracyMeters = 5.0),
            expectedParticipantUserId = "user-a"
        )

        // User B has an unfinished record for the same rideId "ride-completed" — reconciling User A must NOT finalize User B.
        val userBRec = groupRepo.startOrResumeRecord(
            NewGroupRideRecord(
                rideId = "ride-completed",
                participantUserId = "user-b",
                trackingSessionId = "grs-comp-b",
                name = "Morning Run",
                createdAt = startedAtMs,
                startedAt = startedAtMs
            )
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

        val coordinator = GroupRideRecoveryCoordinator(groupRepo, transport, clockMs = { delayedReconnectNowMs })
        val summary = coordinator.reconcileUnfinishedRecords(
            participantUserId = "user-a",
            loadCredentials = { rideId, expectedUid ->
                NativeGroupRideCredentialStore.GroupRideCredentials(
                    supabaseUrl = "https://example.supabase.co",
                    publishableKey = "anon-key",
                    accessToken = fakeJwt(expectedUid, 9_999_999_999L),
                    refreshToken = "refresh",
                    activeRideId = rideId,
                    participantUserId = expectedUid
                )
            },
            onResumeRide = { _, _ -> false }
        )

        assertEquals(listOf("ride-completed", "ride-cancelled"), summary.finalizedRideIds)
        assertEquals(GroupRideLocalStatus.RECORDING, groupRepo.getRecordByLocalId(userBRec.localRecordId)?.status)

        val completedRecord = groupRepo.getRecordByLocalId(completedInit.localRecordId)!!
        assertEquals(GroupRideLocalStatus.COMPLETED, completedRecord.status)
        assertEquals(completedRemoteEndedAtMs, completedRecord.endedAt)
        assertEquals(completedRemoteEndedAtMs - startedAtMs, completedRecord.durationMs)
        assertEquals(2, completedRecord.sampleCount)
        assertEquals(2, groupRepo.getSamplesChronological(completedInit.localRecordId, "user-a").size)

        val cancelledRecord = groupRepo.getRecordByLocalId(cancelledInit.localRecordId)!!
        assertEquals(GroupRideLocalStatus.COMPLETED, cancelledRecord.status)
        assertEquals(cancelledRemoteEndedAtMs, cancelledRecord.endedAt)
        assertEquals(1, cancelledRecord.sampleCount)

        // Repeated direct finalizeRecord must NOT overwrite original endedAt.
        val directRefinalize = groupRepo.finalizeRecord(
            localRecordId = completedInit.localRecordId,
            status = GroupRideLocalStatus.COMPLETED,
            endedAt = delayedReconnectNowMs + 99_999L,
            updatedAt = delayedReconnectNowMs + 99_999L,
            expectedParticipantUserId = "user-a"
        )
        assertEquals(completedRemoteEndedAtMs, directRefinalize.endedAt)
        assertEquals(2, groupRepo.getSamplesChronological(completedInit.localRecordId, "user-a").size)
    }

    @Test
    fun recoveryCoordinatorFallsBackSafelyForMissingMalformedAndSkewedRemoteTimestamps() = runTest {
        val startedAtMs = 1_797_670_000_000L
        val checkpointAtMs = startedAtMs + 45_000L
        val clockNowMs = startedAtMs + 600_000L

        val groupStore = InMemoryGroupRideLocalStore()
        val groupRepo = GroupRideRepository(groupStore, UnconfinedTestDispatcher(testScheduler)) { clockNowMs }

        val cp = groupRepo.startOrResumeRecord(
            NewGroupRideRecord(
                rideId = "ride-fallback-checkpoint",
                participantUserId = "user-a",
                trackingSessionId = "grs-cp",
                name = "Checkpoint Ride",
                createdAt = startedAtMs,
                startedAt = startedAtMs
            )
        )
        groupRepo.appendSample(
            cp.localRecordId,
            NewGpsSample(latitude = 37.80, longitude = -122.40, timestamp = checkpointAtMs, accuracyMeters = 4.0),
            expectedParticipantUserId = "user-a"
        )

        val ck = groupRepo.startOrResumeRecord(
            NewGroupRideRecord(
                rideId = "ride-fallback-clock",
                participantUserId = "user-a",
                trackingSessionId = "grs-ck",
                name = "Clock Ride",
                createdAt = startedAtMs,
                startedAt = startedAtMs
            )
        )

        val sk = groupRepo.startOrResumeRecord(
            NewGroupRideRecord(
                rideId = "ride-skewed-early",
                participantUserId = "user-a",
                trackingSessionId = "grs-sk",
                name = "Skewed Ride",
                createdAt = startedAtMs,
                startedAt = startedAtMs
            )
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
                        callerUserId = "user-a"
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

        val coordinator = GroupRideRecoveryCoordinator(groupRepo, transport, clockMs = { clockNowMs })
        val summary = coordinator.reconcileUnfinishedRecords(
            participantUserId = "user-a",
            loadCredentials = { rideId, expectedUid ->
                NativeGroupRideCredentialStore.GroupRideCredentials(
                    supabaseUrl = "https://example.supabase.co",
                    publishableKey = "anon-key",
                    accessToken = fakeJwt(expectedUid, 9_999_999_999L),
                    refreshToken = "refresh",
                    activeRideId = rideId,
                    participantUserId = expectedUid
                )
            },
            onResumeRide = { _, _ -> false }
        )

        assertEquals(3, summary.finalizedRideIds.size)
        assertEquals(checkpointAtMs, groupRepo.getRecordByLocalId(cp.localRecordId)?.endedAt)
        assertEquals(clockNowMs, groupRepo.getRecordByLocalId(ck.localRecordId)?.endedAt)
        assertEquals(startedAtMs, groupRepo.getRecordByLocalId(sk.localRecordId)?.endedAt)
        assertEquals(1, groupRepo.getSamplesChronological(cp.localRecordId, "user-a").size)
    }

    @Test
    fun groupRideCredentialCodecAndIdentityIsolationWorkCleanly() {
        val nowMs = 1_000_000L
        val creds = NativeGroupRideCredentialStore.GroupRideCredentials(
            supabaseUrl = "https://demo.supabase.co",
            publishableKey = "pk_test",
            accessToken = fakeJwt("user-a", 2000L),
            refreshToken = "refresh-a",
            activeRideId = "ride-1",
            participantUserId = "user-a",
            trackingSessionId = "grs-1",
            localRecordId = "grr:grs-1"
        )
        val encoded = GroupRideCredentialCodec.encode(creds)
        assertEquals(creds, GroupRideCredentialCodec.decode(encoded))

        val sameUser = GroupRideCredentialStateMachine.applyAuthUpdate(
            current = creds,
            supabaseUrl = null,
            publishableKey = null,
            accessToken = fakeJwt("user-a", 3000L),
            refreshToken = "refresh-a2",
            nowMs = nowMs
        )
        assertEquals(GroupRideCredentialStateMachine.UpdateStatus.UPDATED, sameUser.status)
        assertEquals("refresh-a2", sameUser.credentials?.refreshToken)

        val olderSameUser = GroupRideCredentialStateMachine.applyAuthUpdate(
            current = creds,
            supabaseUrl = null,
            publishableKey = null,
            accessToken = fakeJwt("user-a", 1500L),
            refreshToken = "refresh-older",
            nowMs = nowMs
        )
        assertEquals(GroupRideCredentialStateMachine.UpdateStatus.IGNORED_STALE, olderSameUser.status)
        assertEquals("refresh-a", olderSameUser.credentials?.refreshToken)

        val expiredSameUser = GroupRideCredentialStateMachine.applyAuthUpdate(
            current = creds,
            supabaseUrl = null,
            publishableKey = null,
            accessToken = fakeJwt("user-a", 900L),
            refreshToken = "refresh-expired",
            nowMs = nowMs
        )
        assertEquals(GroupRideCredentialStateMachine.UpdateStatus.IGNORED_STALE, expiredSameUser.status)
        assertEquals("refresh-a", expiredSameUser.credentials?.refreshToken)

        val switchedUser = GroupRideCredentialStateMachine.applyAuthUpdate(
            current = creds,
            supabaseUrl = null,
            publishableKey = null,
            accessToken = fakeJwt("user-b", 3000L),
            refreshToken = "refresh-b",
            nowMs = nowMs
        )
        assertEquals(GroupRideCredentialStateMachine.UpdateStatus.CLEARED_IDENTITY_CHANGED, switchedUser.status)
        assertNull(switchedUser.credentials)
    }

    @Test
    fun deterministicGroupRideSampleKeySuppressesDuplicatesAndSeparatesDistinctLocalRecords() {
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

        val k1 = TrackingServiceController.buildGroupRideSampleKey("grr:sess-1", m1)
        assertEquals(k1, TrackingServiceController.buildGroupRideSampleKey("grr:sess-1", duplicate))
        assertTrue(k1 != TrackingServiceController.buildGroupRideSampleKey("grr:sess-1", distinctTime))
        assertTrue(k1 != TrackingServiceController.buildGroupRideSampleKey("grr:sess-1", distinctLocation))
        assertTrue(k1 != TrackingServiceController.buildGroupRideSampleKey("grr:sess-2", m1))
    }

    @Test
    fun completedGroupRideCannotBeResumedOrAppendedAndStateRegistryTracksLifecycle() = runTest {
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
            NewGroupRideRecord(
                rideId = "ride-phase3",
                participantUserId = "user-a",
                trackingSessionId = "grs-phase3-a",
                name = "Coastal Ride",
                createdAt = now
            )
        )
        assertTrue(started is LocationEngineStartResult.Started)
        assertEquals(GroupRideRecordingStatusSnapshot.PHASE_ACQUIRING, registry.current().phase)
        assertEquals("ride-phase3", registry.current().activeRideId)
        assertEquals("grr:grs-phase3-a", registry.current().activeLocalRecordId)
        assertEquals("user-a", registry.current().activeParticipantUserId)

        now += 4_000L
        gateway.emit(37.8000, -122.4000, now)
        advanceUntilIdle()
        assertEquals(GroupRideRecordingStatusSnapshot.PHASE_ACTIVE, registry.current().phase)
        assertEquals(1, registry.current().sampleCount)

        // Stop ride cleanly with explicit authoritative endedAtMs
        val authoritativeEnd = now + 60_000L
        val finalized = controller.stopGroupRideRecording(
            rideId = "ride-phase3",
            participantUserId = "user-a",
            targetStatus = GroupRideLocalStatus.COMPLETED,
            endedAtMs = authoritativeEnd
        )
        assertNotNull(finalized)
        assertEquals(authoritativeEnd, finalized?.endedAt)
        assertEquals(GroupRideRecordingStatusSnapshot.PHASE_STOPPED, registry.current().phase)
        assertNull(registry.current().activeRideId)
        assertNull(registry.current().activeLocalRecordId)

        // Attempting to append samples to a COMPLETED record must fail.
        var appendRejected = false
        try {
            groupRepo.appendSample(
                localRecordId = finalized!!.localRecordId,
                sample = NewGpsSample(latitude = 37.81, longitude = -122.41, timestamp = authoritativeEnd + 5_000L, accuracyMeters = 4.0),
                expectedParticipantUserId = "user-a"
            )
        } catch (_: SessionConflictException) {
            appendRejected = true
        }
        assertTrue(appendRejected)

        // Attempting to restart the COMPLETED ride for the same user must be rejected without mutating endedAt
        val restartAttempt = controller.startGroupRideRecording(
            NewGroupRideRecord(
                rideId = "ride-phase3",
                participantUserId = "user-a",
                trackingSessionId = "grs-phase3-a-new",
                name = "Coastal Ride",
                createdAt = now + 120_000L
            )
        )
        assertTrue(restartAttempt is LocationEngineStartResult.Rejected)
        assertTrue((restartAttempt as LocationEngineStartResult.Rejected).error is LocationEngineError.AlreadyRunning)
        assertEquals(GroupRideLocalStatus.COMPLETED, groupRepo.getRecord("ride-phase3", "user-a")?.status)
        assertEquals(authoritativeEnd, groupRepo.getRecord("ride-phase3", "user-a")?.endedAt)
        controllerScope.cancel()
    }

    @Test
    fun writeFailureSessionNotFoundOrConflictStopsGroupRideWithoutDeadlockingLifecycleMutex() = runTest {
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
        val terminatedErrors = ArrayList<LocationEngineError>()
        val controllerScope = CoroutineScope(SupervisorJob() + StandardTestDispatcher(testScheduler))
        val controller = TrackingServiceController(
            repository = soloRepo,
            locationEngine = engine,
            permissionChecker = FixedPermissions(true),
            serviceScope = controllerScope,
            clockMs = { now },
            groupRideRepository = groupRepo,
            groupRideStateRegistry = registry,
            onGroupRideEngineTerminated = { terminatedErrors.add(it) }
        )

        val started = controller.startGroupRideRecording(
            NewGroupRideRecord(
                rideId = "ride-deadlock-check",
                participantUserId = "user-a",
                trackingSessionId = "grs-deadlock-a",
                name = "Deadlock Check",
                createdAt = now
            )
        )
        assertTrue(started is LocationEngineStartResult.Started)
        assertTrue(controller.isGroupRideRecordingActive())
        assertTrue(controller.hasAnyLocationOwner())

        // Delete the local record externally while active, then emit a GPS fix -> triggers
        // SessionNotFoundException inside handleGroupRideMeasurement. Before the fix, this
        // deadlocked lifecycleMutex by awaiting its own writeDone deferred inline.
        assertTrue(groupRepo.deleteRecordForParticipant("ride-deadlock-check", "user-a", "grr:grs-deadlock-a"))
        now += 4_000L
        gateway.emit(37.8010, -122.4010, now)
        advanceUntilIdle()

        assertFalse(controller.isGroupRideRecordingActive())
        assertFalse(controller.hasAnyLocationOwner())
        assertEquals(GroupRideRecordingStatusSnapshot.PHASE_ERROR, registry.current().phase)
        assertEquals(1, terminatedErrors.size)
        controllerScope.cancel()
    }

    @Test
    fun soloJourneyAndGroupRideRemainStrictlyIsolatedWhenStartedAndStoppedInEitherOrder() = runTest {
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

        assertTrue(
            controller.startSession(TrackingStartRequest("solo-coex-1", "Solo Run")) is SessionStartOutcome.Started
        )
        assertTrue(
            controller.startGroupRideRecording(
                NewGroupRideRecord(
                    rideId = "ride-coex-1",
                    participantUserId = "user-a",
                    trackingSessionId = "grs-coex-1",
                    name = "Group Coex",
                    createdAt = now
                )
            ) is LocationEngineStartResult.Started
        )
        assertEquals(1, gateway.registerCount)

        now += 4_000L
        gateway.emit(37.7750, -122.4190, now)
        advanceUntilIdle()

        assertEquals(1, soloRepo.getSampleCount("solo-coex-1"))
        assertEquals(1, groupRepo.getRecord("ride-coex-1", "user-a")?.sampleCount)

        // Stop solo first -> Group Ride must continue receiving samples on shared gateway
        controller.stopSession(TrackingSessionStatus.COMPLETED)
        assertFalse(controller.isRouteRecordingActive())
        assertTrue(controller.isGroupRideRecordingActive())
        assertTrue(controller.hasAnyLocationOwner())
        assertEquals(0, gateway.unregisterCount)

        now += 4_000L
        gateway.emit(37.7760, -122.4190, now)
        advanceUntilIdle()
        assertEquals(1, soloRepo.getSampleCount("solo-coex-1"))
        assertEquals(2, groupRepo.getRecord("ride-coex-1", "user-a")?.sampleCount)

        // Stop Group Ride -> shared engine unregisters cleanly
        controller.stopGroupRideRecording(rideId = "ride-coex-1", participantUserId = "user-a")
        assertFalse(controller.isGroupRideRecordingActive())
        assertFalse(controller.hasAnyLocationOwner())
        assertEquals(1, gateway.unregisterCount)
        controllerScope.cancel()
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
        var registerCount = 0
        var unregisterCount = 0
        private var onLocationsCb: ((List<NativeLocationMeasurement>) -> Unit)? = null
        private var onAvailabilityCb: ((Boolean) -> Unit)? = null
        private var onFailureCb: ((Throwable) -> Unit)? = null

        override suspend fun registerUpdates(
            config: LocationEngineConfig,
            onLocations: (List<NativeLocationMeasurement>) -> Unit,
            onAvailability: (Boolean) -> Unit,
            onFailure: (Throwable) -> Unit
        ): Result<LocationClientSubscription> {
            registerCount += 1
            onLocationsCb = onLocations
            onAvailabilityCb = onAvailability
            onFailureCb = onFailure
            return Result.success(
                object : LocationClientSubscription {
                    override fun unregister() {
                        unregisterCount += 1
                        onLocationsCb = null
                        onAvailabilityCb = null
                        onFailureCb = null
                    }
                }
            )
        }

        fun emit(lat: Double, lon: Double, tsMs: Long) {
            onLocationsCb?.invoke(
                listOf(
                    NativeLocationMeasurement(
                        latitude = lat,
                        longitude = lon,
                        timestampMs = tsMs,
                        capturedAtMs = tsMs,
                        elapsedRealtimeNanos = 1_000_000_000L,
                        accuracyMeters = 4.0,
                        altitudeMeters = null,
                        verticalAccuracyMeters = null,
                        speedMps = null,
                        speedAccuracyMps = null,
                        bearingDegrees = null,
                        bearingAccuracyDegrees = null,
                        provider = "gps",
                        isMock = false
                    )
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
                previewCoordinatesJson = "[]",
                sampleRevision = 0,
                statisticsVersion = 1,
                finalizationToken = null,
                checkpointCaptureAt = null,
                finalizationBoundary = null,
            )
            sessions[input.id] = entity
            return entity
        }

        override suspend fun getSession(sessionId: String): TrackingSession? = sessions[sessionId]
        override suspend fun getAllSessions(): List<TrackingSession> = sessions.values.toList()
        override suspend fun getSessionsByStatuses(statuses: List<TrackingSessionStatus>): List<TrackingSession> =
            sessions.values.filter { it.status in statuses }

        override suspend fun getSessionSnapshot(sessionId: String): TrackingSessionSnapshot? {
            val session = sessions[sessionId] ?: return null
            return TrackingSessionSnapshot(session, getSamplesForSessionChronological(sessionId))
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
            return updated
        }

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
            return BatchSampleInsertResult(ids, ids.size, 0, total)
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
            startedAtHintMs: Long?,
            updatedAt: Long
        ): TrackingSession {
            val existing = sessions[sessionId] ?: throw SessionNotFoundException(sessionId)
            val finalized = existing.copy(status = status, endedAt = endedAt, updatedAt = updatedAt)
            sessions[sessionId] = finalized
            return finalized
        }

        override suspend fun deleteSession(sessionId: String, allowActive: Boolean): Boolean {
            samples.removeAll { it.sessionId == sessionId }
            return sessions.remove(sessionId) != null
        }

        override suspend fun getSamplesForSessionChronological(sessionId: String): List<GpsSampleRecord> =
            samples.filter { it.sessionId == sessionId }
                .sortedWith(compareBy({ it.timestamp }, { it.ordinal ?: Int.MAX_VALUE }, { it.id }))

        override suspend fun getSamplesForSessionAfterId(sessionId: String, afterSampleId: Long): List<GpsSampleRecord> =
            getSamplesForSessionChronological(sessionId).filter { it.id > afterSampleId }

        override suspend fun getSamplesPageForSession(sessionId: String, afterSampleId: Long, limit: Int): GpsSamplePage {
            val matching = getSamplesForSessionChronological(sessionId).filter { it.id > afterSampleId }
            val page = matching.take(limit)
            return GpsSamplePage(sessionId, afterSampleId, page.maxOfOrNull { it.id } ?: afterSampleId, matching.size > limit, page)
        }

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
    }

    private class InMemoryGroupRideLocalStore : GroupRideLocalStore {
        private val records = LinkedHashMap<String, GroupRideRecordEntity>()
        private val samples = ArrayList<GroupRideSampleEntity>()
        private var nextSampleId = 1L

        fun seedLegacyRecord(rideId: String, name: String, startedAt: Long) {
            val legacyId = "legacy:$rideId"
            records[legacyId] = GroupRideRecordEntity(
                localRecordId = legacyId,
                rideId = rideId,
                participantUserId = null,
                trackingSessionId = "legacy-session:$rideId",
                name = name,
                status = GroupRideLocalStatus.RECORDING.wireValue,
                createdAt = startedAt,
                startedAt = startedAt,
                updatedAt = startedAt
            )
        }

        override suspend fun startOrResumeRecord(input: NewGroupRideRecord): GroupRideRecord {
            val existing = records.values.firstOrNull {
                it.rideId == input.rideId.trim() && it.participantUserId == input.participantUserId.trim()
            }
            if (existing != null && existing.participantUserId == null) {
                throw SessionConflictException("Legacy record cannot be claimed.")
            }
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
            records[entity.localRecordId] = entity
            return entity.toDomain()
        }

        override suspend fun getRecordByLocalId(localRecordId: String): GroupRideRecord? =
            records[localRecordId]?.toDomain()

        override suspend fun getRecord(rideId: String, participantUserId: String): GroupRideRecord? =
            records.values.firstOrNull {
                it.rideId == rideId && it.participantUserId == participantUserId
            }?.toDomain()

        override suspend fun getRecordsForParticipant(participantUserId: String): List<GroupRideRecord> =
            records.values.filter { it.participantUserId == participantUserId }.map { it.toDomain() }

        override suspend fun getUnfinishedRecordsForParticipant(participantUserId: String): List<GroupRideRecord> =
            records.values.filter {
                it.participantUserId == participantUserId && it.status == GroupRideLocalStatus.RECORDING.wireValue
            }.map { it.toDomain() }

        override suspend fun updateMetadata(
            localRecordId: String,
            update: GroupRideMetadataUpdate,
            defaultUpdatedAt: Long
        ): GroupRideRecord {
            val existing = records[localRecordId] ?: throw SessionNotFoundException(localRecordId)
            if (existing.participantUserId == null) throw SessionConflictException("Legacy record cannot be modified.")
            val updated = existing.copy(
                name = update.name ?: existing.name,
                participantCount = update.participantCount ?: existing.participantCount,
                updatedAt = update.updatedAt ?: defaultUpdatedAt
            )
            records[localRecordId] = updated
            return updated.toDomain()
        }

        override suspend fun appendSamples(
            localRecordId: String,
            samples: List<NewGpsSample>,
            updatedAt: Long
        ): GroupRideSampleAppendResult {
            val existing = records[localRecordId] ?: throw SessionNotFoundException(localRecordId)
            if (existing.participantUserId == null) throw SessionConflictException("Legacy record cannot accept samples.")
            if (existing.status != GroupRideLocalStatus.RECORDING.wireValue) {
                throw SessionConflictException("Record is '${existing.status}' and cannot accept samples.")
            }
            val insertedIds = ArrayList<Long>()
            var ord = this.samples.count { it.localRecordId == localRecordId }
            for (s in samples) {
                val id = nextSampleId++
                this.samples.add(
                    s.toGroupRideEntity(
                        localRecordId = localRecordId,
                        rideId = existing.rideId,
                        trackingSessionId = existing.trackingSessionId,
                        assignedOrdinal = s.ordinal ?: ord++,
                        assignedSampleKey = s.sampleKey ?: "k:$localRecordId:$id"
                    ).copy(id = id)
                )
                insertedIds.add(id)
            }
            val ordered = getSamplesChronological(localRecordId)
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
            records[localRecordId] = updated
            return GroupRideSampleAppendResult(insertedIds, insertedIds.size, 0, ordered.size, updated.toDomain())
        }

        override suspend fun finalizeRecord(
            localRecordId: String,
            status: GroupRideLocalStatus,
            endedAt: Long,
            updatedAt: Long
        ): GroupRideRecord {
            val existing = records[localRecordId] ?: throw SessionNotFoundException(localRecordId)
            if (existing.participantUserId == null) throw SessionConflictException("Legacy record cannot be finalized.")
            if (existing.status == GroupRideLocalStatus.COMPLETED.wireValue && existing.endedAt != null) {
                return existing.toDomain()
            }
            val resolvedEndAt = maxOf(endedAt, existing.startedAt)
            val ordered = getSamplesChronological(localRecordId)
            val stats = GroupRideRouteStatsCalculator.compute(existing.startedAt, resolvedEndAt, ordered)
            val updated = existing.copy(
                status = status.wireValue,
                endedAt = resolvedEndAt,
                updatedAt = maxOf(updatedAt, existing.updatedAt),
                durationMs = stats.durationMs,
                distanceMeters = stats.totalDistanceMeters,
                sampleCount = ordered.size
            )
            records[localRecordId] = updated
            return updated.toDomain()
        }

        override suspend fun getSamplesPage(localRecordId: String, afterSampleId: Long, limit: Int): GroupRideSamplePage {
            val existing = records[localRecordId] ?: throw SessionNotFoundException(localRecordId)
            val ordered = getSamplesChronological(localRecordId).filter { it.id > afterSampleId }
            return GroupRideSamplePage(localRecordId, existing.rideId, afterSampleId, ordered.lastOrNull()?.id ?: afterSampleId, false, ordered)
        }

        override suspend fun getSamplesChronological(localRecordId: String): List<GroupRideSampleRecord> =
            samples.filter { it.localRecordId == localRecordId }.map { it.toDomain() }

        override suspend fun deleteRecord(localRecordId: String): Boolean {
            samples.removeAll { it.localRecordId == localRecordId }
            return records.remove(localRecordId) != null
        }
    }
}
