package com.wayline.gps.tracking.service

import com.wayline.gps.tracking.db.BatchSampleInsertResult
import com.wayline.gps.tracking.db.GpsSamplePage
import com.wayline.gps.tracking.db.GpsSampleRecord
import com.wayline.gps.tracking.db.NewGpsSample
import com.wayline.gps.tracking.db.NewTrackingSession
import com.wayline.gps.tracking.db.TrackingLocalStore
import com.wayline.gps.tracking.db.TrackingRepository
import com.wayline.gps.tracking.db.TrackingSession
import com.wayline.gps.tracking.db.TrackingSessionMetadataUpdate
import com.wayline.gps.tracking.db.TrackingSessionSnapshot
import com.wayline.gps.tracking.db.TrackingSessionStatus
import com.wayline.gps.tracking.location.FusedLocationEngine
import com.wayline.gps.tracking.location.LocationClientGateway
import com.wayline.gps.tracking.location.LocationClientSubscription
import com.wayline.gps.tracking.location.LocationEngineConfig
import com.wayline.gps.tracking.location.LocationEngineError
import com.wayline.gps.tracking.location.LocationEngineStartResult
import com.wayline.gps.tracking.location.LocationPermissionChecker
import com.wayline.gps.tracking.location.LocationSampleMapper
import com.wayline.gps.tracking.location.LocationSettingsInspector
import com.wayline.gps.tracking.location.NativeLocationMeasurement
import com.wayline.gps.tracking.location.TrackingConsumerId
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class PhaseBHardeningTest {

    @Test
    fun liveShareOnlyFatalPermissionDeniedAndProviderFailureCleanConsumersAndPreserveSignalUnavailable() = runTest {
        TrackingServiceStateRegistry.resetForTesting()
        NativeLiveShareStatusRegistry.resetForTesting()

        // 1. Live-share-only PermissionDenied mid-stream
        run {
            val dispatcher = StandardTestDispatcher(testScheduler)
            val serviceScope = CoroutineScope(SupervisorJob() + dispatcher)
            val gateway = FakeLocationGateway()
            val perms = FakePermissionChecker(granted = true, fine = true)
            val settings = FakeSettingsInspector(enabled = true)
            val engine = FusedLocationEngine(gateway, perms, settings)
            val terminatedErrors = mutableListOf<LocationEngineError>()
            val controller = TrackingServiceController(
                repository = TrackingRepository(NoOpTrackingLocalStore(), UnconfinedTestDispatcher(testScheduler)),
                locationEngine = engine,
                permissionChecker = perms,
                serviceScope = serviceScope,
                onLiveShareEngineTerminated = { terminatedErrors.add(it) }
            )
            val publisher = NativeLiveLocationPublisher(
                supabaseUrl = "https://example.supabase.co",
                publishableKey = "pk_test",
                accessToken = fakeJwt("user-a", 4_000L, 1_000L),
                refreshToken = "ref-a",
                initialChatSessionIds = setOf("chat-1"),
                initialFamilyEnabled = true,
                scope = serviceScope,
                ioDispatcher = dispatcher,
                clockMs = { 1_760_000_100_000L + testScheduler.currentTime },
                elapsedNanosClock = { 500_000_000_000L + testScheduler.currentTime * 1_000_000L },
                transport = FakeLiveTransport(),
                logger = { _, _ -> },
                onStatusChanged = { NativeLiveShareStatusRegistry.update { _ -> it } },
                settingsInspector = { settings.enabled },
                permissionChecker = { perms.granted }
            )

            assertTrue(
                controller.startLiveShareConsumer(TrackingConsumerId.CHAT_LIVE_SHARE, publisher)
                    is LocationEngineStartResult.Started
            )
            assertTrue(
                controller.startLiveShareConsumer(TrackingConsumerId.FAMILY_LIVE_SHARE, publisher)
                    is LocationEngineStartResult.Started
            )
            assertTrue(controller.hasAnyLocationOwner())

            perms.granted = false
            gateway.emitFailure(SecurityException("Permission revoked in settings"))
            advanceUntilIdle()

            assertFalse(controller.hasAnyLocationOwner())
            assertFalse(engine.isActive())
            assertEquals(1, terminatedErrors.size)
            assertTrue(terminatedErrors.single() is LocationEngineError.PermissionDenied)
            assertEquals(LiveShareStatusSnapshot.GPS_STAGE_PERMISSION_DENIED, publisher.currentStatus().gpsStage)

            publisher.close(preservePermissionDenied = true, preserveSignalUnavailable = true)
            assertEquals(
                LiveShareStatusSnapshot.GPS_STAGE_PERMISSION_DENIED,
                NativeLiveShareStatusRegistry.current().gpsStage
            )
            serviceScope.cancel()
        }

        // 2. Live-share-only ProviderFailure mid-stream preserves signal_unavailable across teardown close
        NativeLiveShareStatusRegistry.resetForTesting()
        run {
            val dispatcher = StandardTestDispatcher(testScheduler)
            val serviceScope = CoroutineScope(SupervisorJob() + dispatcher)
            val gateway = FakeLocationGateway()
            val perms = FakePermissionChecker(granted = true, fine = true)
            val settings = FakeSettingsInspector(enabled = true)
            val engine = FusedLocationEngine(gateway, perms, settings)
            val terminatedErrors = mutableListOf<LocationEngineError>()
            val controller = TrackingServiceController(
                repository = TrackingRepository(NoOpTrackingLocalStore(), UnconfinedTestDispatcher(testScheduler)),
                locationEngine = engine,
                permissionChecker = perms,
                serviceScope = serviceScope,
                onLiveShareEngineTerminated = { terminatedErrors.add(it) }
            )
            val publisher = NativeLiveLocationPublisher(
                supabaseUrl = "https://example.supabase.co",
                publishableKey = "pk_test",
                accessToken = fakeJwt("user-a", 4_000L, 1_000L),
                refreshToken = "ref-a",
                initialChatSessionIds = setOf("chat-1"),
                initialFamilyEnabled = false,
                scope = serviceScope,
                ioDispatcher = dispatcher,
                clockMs = { 1_760_000_100_000L + testScheduler.currentTime },
                elapsedNanosClock = { 500_000_000_000L + testScheduler.currentTime * 1_000_000L },
                transport = FakeLiveTransport(),
                logger = { _, _ -> },
                onStatusChanged = { NativeLiveShareStatusRegistry.update { _ -> it } },
                settingsInspector = { settings.enabled },
                permissionChecker = { perms.granted }
            )

            assertTrue(
                controller.startLiveShareConsumer(TrackingConsumerId.CHAT_LIVE_SHARE, publisher)
                    is LocationEngineStartResult.Started
            )
            assertTrue(controller.hasAnyLocationOwner())

            gateway.emitFailure(IllegalStateException("Fused provider crashed"))
            advanceUntilIdle()

            assertFalse(controller.hasAnyLocationOwner())
            assertFalse(engine.isActive())
            assertEquals(1, terminatedErrors.size)
            assertTrue(terminatedErrors.single() is LocationEngineError.ProviderFailure)
            assertEquals(LiveShareStatusSnapshot.GPS_STAGE_SIGNAL_UNAVAILABLE, publisher.currentStatus().gpsStage)
            assertFalse(publisher.currentStatus().locationAvailable)

            publisher.close(preservePermissionDenied = true, preserveSignalUnavailable = true)
            val afterClose = NativeLiveShareStatusRegistry.current()
            assertEquals(LiveShareStatusSnapshot.GPS_STAGE_SIGNAL_UNAVAILABLE, afterClose.gpsStage)
            assertFalse(afterClose.locationAvailable)
            assertEquals(0, afterClose.chatSessionCount)
            assertFalse(afterClose.familyEnabled)
            assertEquals(LiveShareStatusSnapshot.PUBLISH_STAGE_IDLE, afterClose.chatPublishStage)
            serviceScope.cancel()
        }

        TrackingServiceStateRegistry.resetForTesting()
        NativeLiveShareStatusRegistry.resetForTesting()
    }

    @Test
    fun notificationFormatterResolvesNotificationTypePriorityAndFormattingInvariants() {
        assertEquals(
            TrackingNotificationManager.NOTIFICATION_TYPE_TRACKING_ROUTE,
            TrackingNotificationStateFormatter.resolveNotificationType(
                TrackingNotificationState(
                    isRouteRecording = true,
                    isChatLiveSharing = true,
                    chatSessionCount = 2,
                    isFamilyLiveSharing = true
                )
            )
        )
        assertEquals(
            TrackingNotificationManager.NOTIFICATION_TYPE_LIVE_SHARE_CHAT,
            TrackingNotificationStateFormatter.resolveNotificationType(
                TrackingNotificationState(
                    isRouteRecording = false,
                    isChatLiveSharing = true,
                    chatSessionCount = 1,
                    isFamilyLiveSharing = true
                )
            )
        )
        assertEquals(
            TrackingNotificationManager.NOTIFICATION_TYPE_LIVE_SHARE_FAMILY,
            TrackingNotificationStateFormatter.resolveNotificationType(
                TrackingNotificationState(
                    isRouteRecording = false,
                    isChatLiveSharing = false,
                    isFamilyLiveSharing = true
                )
            )
        )
        assertNull(
            TrackingNotificationStateFormatter.resolveNotificationType(TrackingNotificationState())
        )
    }

    @Test
    fun multiSessionChatReplacementEmitsActiveSessionIdsAndClearsRemovedSessionRetry() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val scope = CoroutineScope(SupervisorJob() + dispatcher)
        val baseWallMs = 1_760_000_100_000L
        val baseElapsedNanos = 500_000_000_000L
        val clockMs: () -> Long = { baseWallMs + testScheduler.currentTime }
        val elapsedNanosClock: () -> Long = { baseElapsedNanos + testScheduler.currentTime * 1_000_000L }
        val transport = FakeLiveTransport()
        transport.chatResponsesBySession["s1"] = ArrayDeque(
            listOf(LiveLocationPublishOutcome(httpStatus = 500, errorMessage = "Transient 500"))
        )

        val publisher = NativeLiveLocationPublisher(
            supabaseUrl = "https://example.supabase.co",
            publishableKey = "pk_test",
            accessToken = fakeJwt("user-a", 5_000L, 1_000L),
            refreshToken = "ref-a",
            initialChatSessionIds = setOf("s2", "s1"),
            initialFamilyEnabled = false,
            scope = scope,
            ioDispatcher = dispatcher,
            clockMs = clockMs,
            elapsedNanosClock = elapsedNanosClock,
            transport = transport,
            logger = { _, _ -> },
            onStatusChanged = {}
        )

        val initial = publisher.currentStatus()
        assertEquals(listOf("s1", "s2"), initial.activeChatSessionIds)
        assertEquals(listOf("s1", "s2"), initial.toWireMap()["activeChatSessionIds"])

        publisher.onLocationMeasurement(sampleMeasurement(clockMs(), elapsedNanosClock()))
        testScheduler.runCurrent()

        // s1 failed transiently while s2 succeeded -> chatRetrying is true
        val afterFirstPass = publisher.currentStatus()
        assertTrue(afterFirstPass.chatRetrying)
        assertEquals(LiveShareStatusSnapshot.PUBLISH_STAGE_FAILED, afterFirstPass.chatPublishStage)
        assertEquals(listOf("s1", "s2"), afterFirstPass.activeChatSessionIds)

        // Replace targets from {s1, s2} to {s2, s3} (same count = 2, different IDs)
        publisher.updateTargets(chatSessionIds = setOf("s3", "s2"), familyEnabled = false)
        testScheduler.runCurrent()

        val afterReplace = publisher.currentStatus()
        assertEquals(listOf("s2", "s3"), afterReplace.activeChatSessionIds)
        assertFalse(afterReplace.chatRetrying)

        advanceUntilIdle()
        val afterSettled = publisher.currentStatus()
        assertEquals(listOf("s2", "s3"), afterSettled.activeChatSessionIds)
        assertFalse(afterSettled.chatRetrying)
        assertEquals(LiveShareStatusSnapshot.PUBLISH_STAGE_SUCCEEDED, afterSettled.chatPublishStage)
        assertTrue(transport.chatCalls.any { it.sessionId == "s3" })

        publisher.close()
        scope.cancel()
    }

    @Test
    fun retryFlagsClearOnRecoveryExpirationInvalidGrantAndClose() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)

        // 1. Transient failure sets chatRetrying & familyRetrying, then clears on 200 recovery
        run {
            val scope = CoroutineScope(SupervisorJob() + dispatcher)
            val baseWallMs = 1_760_000_200_000L
            val baseElapsedNanos = 600_000_000_000L
            val clockMs: () -> Long = { baseWallMs + testScheduler.currentTime }
            val elapsedNanosClock: () -> Long = { baseElapsedNanos + testScheduler.currentTime * 1_000_000L }
            val transport = FakeLiveTransport()
            transport.chatResponsesBySession["s1"] = ArrayDeque(
                listOf(LiveLocationPublishOutcome(httpStatus = 0, failureKind = "UnknownHostException"))
            )
            transport.familyResponses.add(
                LiveLocationPublishOutcome(httpStatus = 503, errorMessage = "Service Unavailable")
            )

            val publisher = NativeLiveLocationPublisher(
                supabaseUrl = "https://example.supabase.co",
                publishableKey = "pk_test",
                accessToken = fakeJwt("user-a", 5_000L, 1_000L),
                refreshToken = "ref-a",
                initialChatSessionIds = setOf("s1"),
                initialFamilyEnabled = true,
                scope = scope,
                ioDispatcher = dispatcher,
                clockMs = clockMs,
                elapsedNanosClock = elapsedNanosClock,
                transport = transport,
                logger = { _, _ -> },
                onStatusChanged = {}
            )

            publisher.onLocationMeasurement(sampleMeasurement(clockMs(), elapsedNanosClock()))
            testScheduler.runCurrent()

            val retrying = publisher.currentStatus()
            assertTrue(retrying.chatRetrying)
            assertTrue(retrying.familyRetrying)
            assertEquals(true, retrying.toWireMap()["chatRetrying"])
            assertEquals(true, retrying.toWireMap()["familyRetrying"])

            advanceUntilIdle()
            val recovered = publisher.currentStatus()
            assertFalse(recovered.chatRetrying)
            assertFalse(recovered.familyRetrying)
            assertEquals(LiveShareStatusSnapshot.PUBLISH_STAGE_SUCCEEDED, recovered.chatPublishStage)
            assertEquals(LiveShareStatusSnapshot.PUBLISH_STAGE_SUCCEEDED, recovered.familyPublishStage)

            publisher.close()
            scope.cancel()
        }

        // 2. Sample expiration clears retrying flags and sets locationAvailable = false
        run {
            val scope = CoroutineScope(SupervisorJob() + dispatcher)
            var nowWallMs = 1_760_000_300_000L
            var nowElapsedNanos = 700_000_000_000L
            val transport = FakeLiveTransport()
            transport.chatResponsesBySession["s1"] = ArrayDeque(
                listOf(LiveLocationPublishOutcome(httpStatus = 0, failureKind = "SocketTimeoutException"))
            )

            val publisher = NativeLiveLocationPublisher(
                supabaseUrl = "https://example.supabase.co",
                publishableKey = "pk_test",
                accessToken = fakeJwt("user-a", 5_000L, 1_000L),
                refreshToken = "ref-a",
                initialChatSessionIds = setOf("s1"),
                initialFamilyEnabled = false,
                scope = scope,
                ioDispatcher = dispatcher,
                clockMs = { nowWallMs },
                elapsedNanosClock = { nowElapsedNanos },
                transport = transport,
                logger = { _, _ -> },
                onStatusChanged = {}
            )

            publisher.onLocationMeasurement(sampleMeasurement(nowWallMs, nowElapsedNanos))
            testScheduler.runCurrent()
            assertTrue(publisher.currentStatus().chatRetrying)

            nowWallMs += 130_000L
            nowElapsedNanos += 130_000L * 1_000_000L
            advanceTimeBy(2_000L)
            advanceUntilIdle()

            val expired = publisher.currentStatus()
            assertFalse(expired.chatRetrying)
            assertFalse(expired.locationAvailable)
            assertEquals(LiveShareStatusSnapshot.GPS_STAGE_SIGNAL_UNAVAILABLE, expired.gpsStage)
            assertEquals(LiveShareStatusSnapshot.PUBLISH_STAGE_WAITING_FOR_GPS, expired.chatPublishStage)

            publisher.close()
            scope.cancel()
        }

        // 3. InvalidGrant stops retrying and clears chatRetrying & familyRetrying
        run {
            val scope = CoroutineScope(SupervisorJob() + dispatcher)
            val nowWallMs = 1_760_000_400_000L
            val nowElapsedNanos = 800_000_000_000L
            val transport = FakeLiveTransport()
            transport.chatResponsesBySession["s1"] = ArrayDeque(
                listOf(LiveLocationPublishOutcome(httpStatus = 401, errorMessage = "JWT expired"))
            )
            transport.familyResponses.add(LiveLocationPublishOutcome(httpStatus = 401, errorMessage = "JWT expired"))
            transport.refreshOutcome = TokenRefreshOutcome.InvalidGrant(400, "invalid_grant")

            val publisher = NativeLiveLocationPublisher(
                supabaseUrl = "https://example.supabase.co",
                publishableKey = "pk_test",
                accessToken = fakeJwt("user-a", 5_000L, 1_000L),
                refreshToken = "ref-a",
                initialChatSessionIds = setOf("s1"),
                initialFamilyEnabled = true,
                scope = scope,
                ioDispatcher = dispatcher,
                clockMs = { nowWallMs },
                elapsedNanosClock = { nowElapsedNanos },
                transport = transport,
                logger = { _, _ -> },
                onStatusChanged = {}
            )

            publisher.onLocationMeasurement(sampleMeasurement(nowWallMs, nowElapsedNanos))
            advanceUntilIdle()

            val afterInvalidGrant = publisher.currentStatus()
            assertFalse(afterInvalidGrant.chatRetrying)
            assertFalse(afterInvalidGrant.familyRetrying)
            assertEquals(LiveShareStatusSnapshot.PUBLISH_STAGE_FAILED, afterInvalidGrant.chatPublishStage)
            assertEquals(LiveShareStatusSnapshot.PUBLISH_STAGE_FAILED, afterInvalidGrant.familyPublishStage)

            publisher.close()
            scope.cancel()
        }

        // 4. Explicit close clears active retrying flags
        run {
            val scope = CoroutineScope(SupervisorJob() + dispatcher)
            val nowWallMs = 1_760_000_500_000L
            val nowElapsedNanos = 900_000_000_000L
            val transport = FakeLiveTransport()
            transport.chatResponsesBySession["s1"] = ArrayDeque(
                listOf(LiveLocationPublishOutcome(httpStatus = 500, errorMessage = "Retry me"))
            )

            val publisher = NativeLiveLocationPublisher(
                supabaseUrl = "https://example.supabase.co",
                publishableKey = "pk_test",
                accessToken = fakeJwt("user-a", 5_000L, 1_000L),
                refreshToken = "ref-a",
                initialChatSessionIds = setOf("s1"),
                initialFamilyEnabled = false,
                scope = scope,
                ioDispatcher = dispatcher,
                clockMs = { nowWallMs },
                elapsedNanosClock = { nowElapsedNanos },
                transport = transport,
                logger = { _, _ -> },
                onStatusChanged = {}
            )

            publisher.onLocationMeasurement(sampleMeasurement(nowWallMs, nowElapsedNanos))
            testScheduler.runCurrent()
            assertTrue(publisher.currentStatus().chatRetrying)

            publisher.close()
            assertFalse(publisher.currentStatus().chatRetrying)
            assertEquals(emptyList<String>(), publisher.currentStatus().activeChatSessionIds)
            scope.cancel()
        }
    }

    @Test
    fun invalidMeasurementSetsLocationAvailableFalseAndRecoversOnValidFix() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val scope = CoroutineScope(SupervisorJob() + dispatcher)
        var nowWallMs = 1_760_000_600_000L
        var nowElapsedNanos = 1_000_000_000_000L
        val transport = FakeLiveTransport()

        val publisher = NativeLiveLocationPublisher(
            supabaseUrl = "https://example.supabase.co",
            publishableKey = "pk_test",
            accessToken = fakeJwt("user-a", 5_000L, 1_000L),
            refreshToken = "ref-a",
            initialChatSessionIds = setOf("s1"),
            initialFamilyEnabled = false,
            scope = scope,
            ioDispatcher = dispatcher,
            clockMs = { nowWallMs },
            elapsedNanosClock = { nowElapsedNanos },
            transport = transport,
            logger = { _, _ -> },
            onStatusChanged = {}
        )

        publisher.onLocationMeasurement(
            sampleMeasurement(nowWallMs, nowElapsedNanos).copy(
                accuracyMeters = LocationSampleMapper.UNKNOWN_ACCURACY_METERS
            )
        )
        testScheduler.runCurrent()

        val invalidStatus = publisher.currentStatus()
        assertFalse(invalidStatus.locationAvailable)
        assertEquals(LiveShareStatusSnapshot.GPS_STAGE_SIGNAL_UNAVAILABLE, invalidStatus.gpsStage)
        assertEquals(0, transport.chatCalls.size)

        nowWallMs += 1_000L
        nowElapsedNanos += 1_000L * 1_000_000L
        publisher.onLocationMeasurement(sampleMeasurement(nowWallMs, nowElapsedNanos))
        advanceUntilIdle()

        val recovered = publisher.currentStatus()
        assertTrue(recovered.locationAvailable)
        assertEquals(LiveShareStatusSnapshot.GPS_STAGE_ACTIVE, recovered.gpsStage)
        assertEquals(LiveShareStatusSnapshot.PUBLISH_STAGE_SUCCEEDED, recovered.chatPublishStage)
        assertEquals(1, transport.chatCalls.size)

        publisher.close()
        scope.cancel()
    }

    @Test
    fun accountSwitchViaUpdateAuthPurgesTargetsRetriesAndActiveSessionIds() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val scope = CoroutineScope(SupervisorJob() + dispatcher)
        val nowWallMs = 1_760_000_700_000L
        val nowElapsedNanos = 1_100_000_000_000L
        val transport = FakeLiveTransport()
        transport.chatResponsesBySession["s1"] = ArrayDeque(
            listOf(LiveLocationPublishOutcome(httpStatus = 500, errorMessage = "Server error"))
        )

        val publisher = NativeLiveLocationPublisher(
            supabaseUrl = "https://example.supabase.co",
            publishableKey = "pk_test",
            accessToken = fakeJwt("user-a", 3_000L, 1_000L),
            refreshToken = "ref-a",
            initialChatSessionIds = setOf("s1"),
            initialFamilyEnabled = true,
            scope = scope,
            ioDispatcher = dispatcher,
            clockMs = { nowWallMs },
            elapsedNanosClock = { nowElapsedNanos },
            transport = transport,
            logger = { _, _ -> },
            onStatusChanged = {}
        )

        publisher.onLocationMeasurement(sampleMeasurement(nowWallMs, nowElapsedNanos))
        testScheduler.runCurrent()
        assertTrue(publisher.currentStatus().chatRetrying)
        assertEquals(listOf("s1"), publisher.currentStatus().activeChatSessionIds)

        publisher.updateAuth(
            accessToken = fakeJwt("user-b", 4_000L, 2_000L),
            refreshToken = "ref-b"
        )

        val afterSwitch = publisher.currentStatus()
        assertEquals(0, afterSwitch.chatSessionCount)
        assertEquals(emptyList<String>(), afterSwitch.activeChatSessionIds)
        assertFalse(afterSwitch.familyEnabled)
        assertFalse(afterSwitch.chatRetrying)
        assertFalse(afterSwitch.familyRetrying)
        assertEquals(LiveShareStatusSnapshot.GPS_STAGE_IDLE, afterSwitch.gpsStage)

        publisher.close()
        scope.cancel()
    }

    private class FakePermissionChecker(
        var granted: Boolean,
        var fine: Boolean
    ) : LocationPermissionChecker {
        override fun hasLocationPermission(): Boolean = granted
        override fun hasFineLocationPermission(): Boolean = fine
    }

    private class FakeSettingsInspector(
        var enabled: Boolean
    ) : LocationSettingsInspector {
        override fun isLocationEnabled(): Boolean = enabled
    }

    private class FakeLocationGateway : LocationClientGateway {
        private var onFailureCb: ((Throwable) -> Unit)? = null

        override suspend fun registerUpdates(
            config: LocationEngineConfig,
            onLocations: (List<NativeLocationMeasurement>) -> Unit,
            onAvailability: (Boolean) -> Unit,
            onFailure: (Throwable) -> Unit
        ): Result<LocationClientSubscription> {
            onFailureCb = onFailure
            return Result.success(
                object : LocationClientSubscription {
                    override fun unregister() {}
                }
            )
        }

        fun emitFailure(failure: Throwable) {
            onFailureCb?.invoke(failure)
        }
    }

    private class NoOpTrackingLocalStore : TrackingLocalStore {
        override suspend fun createSession(input: NewTrackingSession): TrackingSession =
            throw UnsupportedOperationException()
        override suspend fun getSession(sessionId: String): TrackingSession? = null
        override suspend fun getSessionsByStatuses(statuses: List<TrackingSessionStatus>): List<TrackingSession> = emptyList()
        override suspend fun getAllSessions(): List<TrackingSession> = emptyList()
        override suspend fun getSessionSnapshot(sessionId: String): TrackingSessionSnapshot? = null
        override suspend fun updateSessionStatus(
            sessionId: String,
            status: TrackingSessionStatus,
            endedAt: Long?,
            clearEndedAt: Boolean,
            finalizationToken: String?,
            clearFinalizationToken: Boolean,
            finalizationBoundary: Long?,
            updatedAt: Long
        ): TrackingSession = throw UnsupportedOperationException()
        override suspend fun finalizeSession(
            sessionId: String,
            status: TrackingSessionStatus,
            endedAt: Long,
            startedAtHintMs: Long?,
            updatedAt: Long
        ): TrackingSession = throw UnsupportedOperationException()
        override suspend fun updateSessionMetadata(
            sessionId: String,
            update: TrackingSessionMetadataUpdate,
            defaultUpdatedAt: Long
        ): TrackingSession = throw UnsupportedOperationException()
        override suspend fun appendSamples(
            sessionId: String,
            samples: List<NewGpsSample>,
            updatedAt: Long
        ): BatchSampleInsertResult = BatchSampleInsertResult(emptyList(), 0, 0, 0)
        override suspend fun getSamplesForSessionChronological(sessionId: String): List<GpsSampleRecord> = emptyList()
        override suspend fun getSamplesForSessionAfterId(sessionId: String, afterSampleId: Long): List<GpsSampleRecord> = emptyList()
        override suspend fun getSamplesPageForSession(sessionId: String, afterSampleId: Long, limit: Int): GpsSamplePage =
            GpsSamplePage(sessionId, afterSampleId, afterSampleId, false, emptyList())
        override suspend fun getSamplesForSessionInTimeRange(
            sessionId: String,
            fromTimestampMs: Long,
            toTimestampMs: Long
        ): List<GpsSampleRecord> = emptyList()
        override suspend fun getSampleCountForSession(sessionId: String): Int = 0
        override suspend fun getLatestSampleForSession(sessionId: String): GpsSampleRecord? = null
        override suspend fun deleteSession(sessionId: String, allowActive: Boolean): Boolean = false
    }

    private data class ChatCall(val sessionId: String, val accessToken: String)

    private class FakeLiveTransport : LiveLocationTransport {
        val chatCalls = mutableListOf<ChatCall>()
        val chatResponsesBySession = HashMap<String, ArrayDeque<LiveLocationPublishOutcome>>()
        val familyResponses = ArrayDeque<LiveLocationPublishOutcome>()
        var refreshOutcome: TokenRefreshOutcome = TokenRefreshOutcome.TransientError(0)

        override fun publishChatLocation(
            supabaseUrl: String,
            publishableKey: String,
            accessToken: String,
            sessionId: String,
            payload: LiveSharePayload
        ): LiveLocationPublishOutcome {
            chatCalls.add(ChatCall(sessionId, accessToken))
            return chatResponsesBySession[sessionId]?.removeFirstOrNull()
                ?: LiveLocationPublishOutcome(httpStatus = 200)
        }

        override fun publishFamilyLocation(
            supabaseUrl: String,
            publishableKey: String,
            accessToken: String,
            payload: LiveSharePayload
        ): LiveLocationPublishOutcome {
            return familyResponses.removeFirstOrNull()
                ?: LiveLocationPublishOutcome(httpStatus = 200)
        }

        override fun refreshSessionTokens(
            supabaseUrl: String,
            publishableKey: String,
            refreshToken: String
        ): TokenRefreshOutcome = refreshOutcome
    }

    private fun sampleMeasurement(wallMs: Long, elapsedNanos: Long) = NativeLocationMeasurement(
        latitude = 37.8049,
        longitude = -122.4440,
        timestampMs = wallMs,
        capturedAtMs = wallMs,
        elapsedRealtimeNanos = elapsedNanos,
        accuracyMeters = 8.0,
        altitudeMeters = null,
        verticalAccuracyMeters = null,
        speedMps = 1.5,
        speedAccuracyMps = null,
        bearingDegrees = 90.0,
        bearingAccuracyDegrees = null,
        provider = "fused",
        isMock = false
    )

    private fun fakeJwt(sub: String, expSec: Long, iatSec: Long): String {
        val header = encodeBase64Url("""{"alg":"HS256","typ":"JWT"}""")
        val payload = encodeBase64Url("""{"sub":"$sub","exp":$expSec,"iat":$iatSec}""")
        return "$header.$payload.sig"
    }

    private fun encodeBase64Url(text: String): String {
        val alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
        val bytes = text.toByteArray(Charsets.UTF_8)
        val out = StringBuilder(((bytes.size + 2) / 3) * 4)
        var i = 0
        while (i < bytes.size) {
            val b0 = bytes[i].toInt() and 0xFF
            val b1 = if (i + 1 < bytes.size) bytes[i + 1].toInt() and 0xFF else 0
            val b2 = if (i + 2 < bytes.size) bytes[i + 2].toInt() and 0xFF else 0
            out.append(alphabet[(b0 ushr 2) and 0x3F])
            out.append(alphabet[((b0 shl 4) or (b1 ushr 4)) and 0x3F])
            if (i + 1 < bytes.size) out.append(alphabet[((b1 shl 2) or (b2 ushr 6)) and 0x3F])
            if (i + 2 < bytes.size) out.append(alphabet[b2 and 0x3F])
            i += 3
        }
        return out.toString()
    }
}
