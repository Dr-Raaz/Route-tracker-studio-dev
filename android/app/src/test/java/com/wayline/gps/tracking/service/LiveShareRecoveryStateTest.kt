package com.wayline.gps.tracking.service

import com.google.android.gms.location.Granularity
import com.google.android.gms.location.Priority
import com.wayline.gps.tracking.location.FusedLocationEngine
import com.wayline.gps.tracking.location.LocationAvailabilityStatus
import com.wayline.gps.tracking.location.LocationClientGateway
import com.wayline.gps.tracking.location.LocationClientSubscription
import com.wayline.gps.tracking.location.LocationEngineConfig
import com.wayline.gps.tracking.location.LocationEngineError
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
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class LiveShareRecoveryStateTest {

    @Test
    fun sameUserTokenRefreshPreservesRevokedChatAndFamilyWhileUnblockingAuth() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val scope = CoroutineScope(SupervisorJob() + dispatcher)
        var nowWallMs = 1_760_000_100_000L
        var nowElapsedNanos = 500_000_000_000L
        val transport = FakeRecoveryTransport()
        // Chat session 1 revoked (404), chat session 2 healthy (200), family revoked (403)
        transport.chatResponsesBySession["chat-revoked"] = ArrayDeque(
            listOf(LiveLocationPublishOutcome(httpStatus = 404, errorCode = "P0002"))
        )
        transport.familyResponses.add(LiveLocationPublishOutcome(httpStatus = 403, errorCode = "42501"))

        val tokenOld = fakeJwt(sub = "user-a", expSec = 2_000L, iatSec = 1_000L)
        val tokenRefreshed = fakeJwt(sub = "user-a", expSec = 4_000L, iatSec = 2_000L)

        val publisher = NativeLiveLocationPublisher(
            supabaseUrl = "https://example.supabase.co",
            publishableKey = "pk_test",
            accessToken = tokenOld,
            refreshToken = "ref-old",
            initialChatSessionIds = setOf("chat-revoked", "chat-active"),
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

        assertEquals(1, transport.chatCalls.count { it.sessionId == "chat-revoked" })
        assertEquals(1, transport.chatCalls.count { it.sessionId == "chat-active" })
        assertEquals(1, transport.familyCalls.size)

        // Same-user token refresh occurs (without changing target membership)
        publisher.updateAuth(
            accessToken = tokenRefreshed,
            refreshToken = "ref-new"
        )
        nowWallMs += 6_000L
        nowElapsedNanos += 6_000_000_000L
        publisher.onLocationMeasurement(sampleMeasurement(nowWallMs, nowElapsedNanos))
        advanceUntilIdle()

        // Revoked Chat session & revoked Family MUST NOT be resurrected by token refresh
        assertEquals(1, transport.chatCalls.count { it.sessionId == "chat-revoked" })
        assertEquals(1, transport.familyCalls.size)
        // Active Chat session continues with rotated token
        assertEquals(2, transport.chatCalls.count { it.sessionId == "chat-active" })
        assertEquals(tokenRefreshed, transport.chatCalls.last { it.sessionId == "chat-active" }.accessToken)

        publisher.close()
        scope.cancel()
    }

    @Test
    fun authRevocationUnblocksOnSameUserRefreshWithoutClearingTargetRevocations() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val scope = CoroutineScope(SupervisorJob() + dispatcher)
        var nowWallMs = 1_760_000_100_000L
        var nowElapsedNanos = 500_000_000_000L
        val transport = FakeRecoveryTransport()
        val tokenOld = fakeJwt(sub = "user-a", expSec = 2_000L, iatSec = 1_000L)
        val tokenNew = fakeJwt(sub = "user-a", expSec = 5_000L, iatSec = 2_500L)

        // First chat session succeeds; family gets 401 followed by invalid_grant refresh failure -> authRevoked = true
        transport.chatResponsesBySession["chat-1"] = ArrayDeque(
            listOf(LiveLocationPublishOutcome(httpStatus = 200))
        )
        transport.familyResponses.add(LiveLocationPublishOutcome(httpStatus = 403, errorCode = "42501"))

        val publisher = NativeLiveLocationPublisher(
            supabaseUrl = "https://example.supabase.co",
            publishableKey = "pk_test",
            accessToken = tokenOld,
            refreshToken = "ref-old",
            initialChatSessionIds = setOf("chat-1"),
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
        // Family is now revoked (403); next chat call triggers 401 -> invalid_grant authRevoked = true
        nowWallMs += 6_000L
        nowElapsedNanos += 6_000_000_000L
        transport.chatResponsesBySession["chat-1"] = ArrayDeque(
            listOf(LiveLocationPublishOutcome(httpStatus = 401))
        )
        transport.refreshOutcome = TokenRefreshOutcome.InvalidGrant(400, "invalid_grant")
        publisher.onLocationMeasurement(sampleMeasurement(nowWallMs, nowElapsedNanos))
        advanceUntilIdle()

        assertEquals(2, transport.chatCalls.size)
        assertEquals(1, transport.familyCalls.size)

        // New same-user token arrives: authRevoked clears so chat-1 resumes, but familyRevoked stays true!
        nowWallMs += 6_000L
        nowElapsedNanos += 6_000_000_000L
        publisher.updateAuth(accessToken = tokenNew, refreshToken = "ref-new")
        publisher.onLocationMeasurement(sampleMeasurement(nowWallMs, nowElapsedNanos))
        advanceUntilIdle()

        assertEquals(3, transport.chatCalls.size)
        assertEquals(tokenNew, transport.chatCalls.last().accessToken)
        assertEquals(1, transport.familyCalls.size)

        publisher.close()
        scope.cancel()
    }

    @Test
    fun stoppedChatCodecAndStateMachineIsolateUserDismissalsAndAccountSwitches() {
        val userAToken = fakeJwt(sub = "user-a", expSec = 3_000L, iatSec = 1_000L)
        val userBToken = fakeJwt(sub = "user-b", expSec = 4_000L, iatSec = 1_500L)

        val credsA = NativeLiveShareCredentialStore.Credentials(
            supabaseUrl = "https://example.supabase.co",
            publishableKey = "pk_test",
            accessToken = userAToken,
            refreshToken = "ref-a",
            sessionIds = setOf("sess-1", "sess-2"),
            familyEnabled = true
        )

        val stopped = LiveShareCredentialStateMachine.markChatStoppedByNotification(
            currentStopped = null,
            currentCredentials = credsA
        )
        assertNotNull(stopped)
        assertEquals("user-a", stopped!!.userSub)
        assertTrue(stopped.stoppedByUser)
        assertEquals(setOf("sess-1", "sess-2"), stopped.sessionIds)

        val roundtripped = LiveShareCredentialCodec.decodeStoppedChatState(
            LiveShareCredentialCodec.encodeStoppedChatState(stopped)
        )
        assertEquals(stopped, roundtripped)

        // Starting only sess-1 removes sess-1 and keeps stoppedByUser = true for remaining sess-2
        val partialStart = LiveShareCredentialStateMachine.clearStoppedSessionsOnExplicitStart(
            currentStopped = stopped,
            incomingAccessToken = userAToken,
            startedSessionIds = setOf("sess-1")
        )
        assertNotNull(partialStart)
        assertTrue(partialStart!!.stoppedByUser)
        assertEquals(setOf("sess-2"), partialStart.sessionIds)

        // Same-user token refresh preserves remaining notification-stopped session sess-2
        val afterRefresh = LiveShareCredentialStateMachine.applyAuthEnvelopeUpdate(
            current = credsA.copy(sessionIds = setOf("sess-1")),
            supabaseUrl = null,
            publishableKey = null,
            accessToken = fakeJwt(sub = "user-a", expSec = 5_000L, iatSec = 2_000L),
            refreshToken = "ref-a-new"
        )
        assertEquals(LiveShareCredentialStateMachine.AuthEnvelopeUpdateStatus.UPDATED, afterRefresh.status)
        assertTrue(partialStart.stoppedByUser)
        assertEquals(setOf("sess-2"), partialStart.sessionIds)

        // Explicitly starting sess-2 removes the last stopped session -> returns null
        val fullClear = LiveShareCredentialStateMachine.clearStoppedSessionsOnExplicitStart(
            currentStopped = partialStart,
            incomingAccessToken = userAToken,
            startedSessionIds = setOf("sess-2")
        )
        assertNull(fullClear)

        // Switching to user-b clears user-a's stopped state cleanly
        val switchedClear = LiveShareCredentialStateMachine.clearStoppedSessionsOnExplicitStart(
            currentStopped = stopped,
            incomingAccessToken = userBToken,
            startedSessionIds = setOf("sess-99")
        )
        assertNull(switchedClear)
    }

    @Test
    fun publisherSeparatesLocationServicesDisabledSignalUnavailableAndPublishFailureAndRecovers() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val scope = CoroutineScope(SupervisorJob() + dispatcher)
        val baseWallMs = 1_760_000_100_000L
        val baseElapsedNanos = 500_000_000_000L
        var manualOffsetMs = 0L
        val clockMs: () -> Long = { baseWallMs + manualOffsetMs + testScheduler.currentTime }
        val elapsedNanosClock: () -> Long = {
            baseElapsedNanos + (manualOffsetMs + testScheduler.currentTime) * 1_000_000L
        }
        var settingsEnabled = false
        var permGranted = true
        var precision = LiveShareStatusSnapshot.PRECISION_COARSE
        val transport = FakeRecoveryTransport()

        val publisher = NativeLiveLocationPublisher(
            supabaseUrl = "https://example.supabase.co",
            publishableKey = "pk_test",
            accessToken = fakeJwt("user-a", 3_000L, 1_000L),
            refreshToken = "ref-1",
            initialChatSessionIds = setOf("chat-1"),
            initialFamilyEnabled = true,
            scope = scope,
            ioDispatcher = dispatcher,
            clockMs = clockMs,
            elapsedNanosClock = elapsedNanosClock,
            transport = transport,
            logger = { _, _ -> },
            onStatusChanged = {},
            settingsInspector = { settingsEnabled },
            permissionChecker = { permGranted },
            precisionProvider = { precision }
        )

        // 1. OS Location services disabled -> explicit location_services_disabled (not permission_denied)
        val initial = publisher.currentStatus()
        assertEquals(LiveShareStatusSnapshot.GPS_STAGE_LOCATION_SERVICES_DISABLED, initial.gpsStage)
        assertFalse(initial.locationServicesEnabled)
        assertEquals(LiveShareStatusSnapshot.PRECISION_COARSE, initial.locationPrecision)

        // 2. Settings turned ON in Android Settings -> syncEnvironmentState clears stale disabled state
        settingsEnabled = true
        precision = LiveShareStatusSnapshot.PRECISION_FINE
        publisher.syncEnvironmentState(
            locationServicesEnabled = true,
            locationPrecision = LiveShareStatusSnapshot.PRECISION_FINE,
            chatStoppedByUser = false,
            chatStoppedSessionIds = emptySet()
        )
        val recovered = publisher.currentStatus()
        assertEquals(LiveShareStatusSnapshot.GPS_STAGE_ACQUIRING, recovered.gpsStage)
        assertTrue(recovered.locationServicesEnabled)
        assertEquals(LiveShareStatusSnapshot.PRECISION_FINE, recovered.locationPrecision)
        assertNull(recovered.gpsError)

        // 3. Temporary weak GPS while settings remain ON -> signal_unavailable with locationServicesEnabled = true
        publisher.onLocationMeasurement(
            sampleMeasurement(clockMs(), elapsedNanosClock()).copy(accuracyMeters = 9_500.0)
        )
        val weak = publisher.currentStatus()
        assertEquals(LiveShareStatusSnapshot.GPS_STAGE_SIGNAL_UNAVAILABLE, weak.gpsStage)
        assertTrue(weak.locationServicesEnabled)

        // 4. Valid GPS fix + transient server 500 publish failure -> gpsStage is active while publishStage is failed,
        //    then virtual-time backoff retry executes and recovers to succeeded.
        transport.chatResponsesBySession["chat-1"] = ArrayDeque(
            listOf(LiveLocationPublishOutcome(httpStatus = 500, errorMessage = "Server unavailable"))
        )
        publisher.onLocationMeasurement(sampleMeasurement(clockMs(), elapsedNanosClock()))
        testScheduler.runCurrent()
        val uploadFailed = publisher.currentStatus()
        assertEquals(LiveShareStatusSnapshot.GPS_STAGE_ACTIVE, uploadFailed.gpsStage)
        assertNull(uploadFailed.gpsError)
        assertEquals(LiveShareStatusSnapshot.PUBLISH_STAGE_FAILED, uploadFailed.chatPublishStage)
        assertEquals("Server unavailable", uploadFailed.chatError)
        assertEquals(1, transport.chatCalls.size)

        // Virtual time advances across backoff retry -> subsequent 200 clears failed publish state
        advanceUntilIdle()
        val uploadRecovered = publisher.currentStatus()
        assertEquals(LiveShareStatusSnapshot.GPS_STAGE_ACTIVE, uploadRecovered.gpsStage)
        assertEquals(LiveShareStatusSnapshot.PUBLISH_STAGE_SUCCEEDED, uploadRecovered.chatPublishStage)
        assertNull(uploadRecovered.chatError)
        assertEquals(2, transport.chatCalls.size)

        // 5. Permission revoked -> permission_denied
        permGranted = false
        publisher.onError(LocationEngineError.PermissionDenied("Permission revoked"))
        assertEquals(LiveShareStatusSnapshot.GPS_STAGE_PERMISSION_DENIED, publisher.currentStatus().gpsStage)

        publisher.close()
        scope.cancel()
    }

    @Test
    fun publisherRetryWorkerTerminatesCleanlyWhenSampleExpiresUnderPersistentFailures() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val scope = CoroutineScope(SupervisorJob() + dispatcher)
        val baseWallMs = 1_760_000_100_000L
        val baseElapsedNanos = 500_000_000_000L
        val clockMs: () -> Long = { baseWallMs + testScheduler.currentTime }
        val elapsedNanosClock: () -> Long = { baseElapsedNanos + testScheduler.currentTime * 1_000_000L }
        val transport = FakeRecoveryTransport()
        transport.chatResponsesBySession["chat-1"] = ArrayDeque(
            List(20) { LiveLocationPublishOutcome(httpStatus = 500, errorMessage = "Persistent 500") }
        )

        val publisher = NativeLiveLocationPublisher(
            supabaseUrl = "https://example.supabase.co",
            publishableKey = "pk_test",
            accessToken = fakeJwt("user-a", 3_000L, 1_000L),
            refreshToken = "ref-1",
            initialChatSessionIds = setOf("chat-1"),
            initialFamilyEnabled = false,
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

        assertEquals(1, transport.chatCalls.size)
        assertEquals(LiveShareStatusSnapshot.PUBLISH_STAGE_FAILED, publisher.currentStatus().chatPublishStage)
        assertEquals("Persistent 500", publisher.currentStatus().chatError)

        advanceUntilIdle()

        assertTrue(transport.chatCalls.size in 2..10)
        assertEquals(LiveShareStatusSnapshot.GPS_STAGE_SIGNAL_UNAVAILABLE, publisher.currentStatus().gpsStage)
        assertEquals(LiveShareStatusSnapshot.PUBLISH_STAGE_WAITING_FOR_GPS, publisher.currentStatus().chatPublishStage)
        assertEquals("Persistent 500", publisher.currentStatus().chatError)

        publisher.close()
        scope.cancel()
    }

    @Test
    fun publisherClosePreservesPermissionDeniedAcrossTeardownAndResetsWhenExplicitlyCleared() = runTest {
        NativeLiveShareStatusRegistry.resetForTesting()
        val dispatcher = StandardTestDispatcher(testScheduler)
        val scope = CoroutineScope(SupervisorJob() + dispatcher)
        val emitted = mutableListOf<LiveShareStatusSnapshot>()

        val publisher = NativeLiveLocationPublisher(
            supabaseUrl = "https://example.supabase.co",
            publishableKey = "pk_test",
            accessToken = fakeJwt("user-a", 3_000L, 1_000L),
            refreshToken = "ref-1",
            initialChatSessionIds = setOf("chat-1"),
            initialFamilyEnabled = true,
            scope = scope,
            ioDispatcher = dispatcher,
            clockMs = { 1_760_000_100_000L + testScheduler.currentTime },
            elapsedNanosClock = { 500_000_000_000L + testScheduler.currentTime * 1_000_000L },
            transport = FakeRecoveryTransport(),
            logger = { _, _ -> },
            onStatusChanged = { snapshot ->
                emitted.add(snapshot)
                NativeLiveShareStatusRegistry.update { snapshot }
            }
        )

        publisher.onError(LocationEngineError.PermissionDenied("Location permission revoked during tracking."))
        assertEquals(
            LiveShareStatusSnapshot.GPS_STAGE_PERMISSION_DENIED,
            NativeLiveShareStatusRegistry.current().gpsStage
        )

        // Default teardown close() preserves permission_denied while clearing targets & publish stages
        publisher.close()
        val afterDestroyClose = NativeLiveShareStatusRegistry.current()
        assertEquals(LiveShareStatusSnapshot.GPS_STAGE_PERMISSION_DENIED, afterDestroyClose.gpsStage)
        assertFalse(afterDestroyClose.locationAvailable)
        assertEquals(0, afterDestroyClose.chatSessionCount)
        assertFalse(afterDestroyClose.familyEnabled)
        assertEquals(LiveShareStatusSnapshot.PUBLISH_STAGE_IDLE, afterDestroyClose.chatPublishStage)
        assertEquals(LiveShareStatusSnapshot.PUBLISH_STAGE_IDLE, afterDestroyClose.familyPublishStage)

        // Explicit clearAll resets permission_denied back to idle
        NativeLiveShareStatusRegistry.clearAllWhenServiceInactive(
            hasPermission = true,
            locationServicesEnabled = true,
            locationPrecision = LiveShareStatusSnapshot.PRECISION_FINE
        )
        assertEquals(LiveShareStatusSnapshot.GPS_STAGE_IDLE, NativeLiveShareStatusRegistry.current().gpsStage)

        // Explicit close(preservePermissionDenied = false) resets immediately instead of emitting permission_denied
        val publisher2 = NativeLiveLocationPublisher(
            supabaseUrl = "https://example.supabase.co",
            publishableKey = "pk_test",
            accessToken = fakeJwt("user-a", 3_000L, 1_000L),
            refreshToken = "ref-1",
            initialChatSessionIds = setOf("chat-1"),
            initialFamilyEnabled = false,
            scope = scope,
            ioDispatcher = dispatcher,
            clockMs = { 1_760_000_100_000L + testScheduler.currentTime },
            elapsedNanosClock = { 500_000_000_000L + testScheduler.currentTime * 1_000_000L },
            transport = FakeRecoveryTransport(),
            logger = { _, _ -> },
            onStatusChanged = { NativeLiveShareStatusRegistry.update { it -> it } }
        )
        publisher2.onError(LocationEngineError.PermissionDenied("Denied"))
        publisher2.close(preservePermissionDenied = false)
        assertEquals(LiveShareStatusSnapshot.GPS_STAGE_IDLE, publisher2.currentStatus().gpsStage)

        scope.cancel()
        NativeLiveShareStatusRegistry.resetForTesting()
    }

    @Test
    fun fusedLocationEngineAllowsCoarsePermissionAndClampsFineOnlyFields() = runTest {
        val gateway = FakeGateway()
        val perms = FakePermissionChecker(locationGranted = true, fineGranted = false)
        val engine = FusedLocationEngine(
            clientGateway = gateway,
            permissionChecker = perms,
            settingsInspector = object : LocationSettingsInspector {
                override fun isLocationEnabled(): Boolean = true
            }
        )

        assertEquals("coarse", engine.currentLocationPrecision())
        assertFalse(engine.hasFineLocationPermission())

        val result = engine.acquireConsumer(
            TrackingConsumerId.CHAT_LIVE_SHARE,
            LocationEngineConfig(
                priority = Priority.PRIORITY_HIGH_ACCURACY,
                waitForAccurateLocation = true,
                granularity = Granularity.GRANULARITY_FINE
            )
        )
        assertTrue(result is LocationEngineStartResult.Started)
        assertEquals(Granularity.GRANULARITY_PERMISSION_LEVEL, gateway.lastConfig?.granularity)
        assertFalse(gateway.lastConfig?.waitForAccurateLocation ?: true)

        // Granting precise permission restores fine granularity on next acquire
        perms.fineGranted = true
        assertEquals("fine", engine.currentLocationPrecision())
        engine.acquireConsumer(
            TrackingConsumerId.FAMILY_LIVE_SHARE,
            LocationEngineConfig(
                priority = Priority.PRIORITY_HIGH_ACCURACY,
                waitForAccurateLocation = true,
                granularity = Granularity.GRANULARITY_FINE
            )
        )
        assertEquals(Granularity.GRANULARITY_FINE, gateway.lastConfig?.granularity)
        assertTrue(gateway.lastConfig?.waitForAccurateLocation == true)
    }

    @Test
    fun notificationFormatterDistinguishesDisabledServicesFromWeakSignal() {
        val disabled = TrackingNotificationStateFormatter.format(
            TrackingNotificationState(
                isChatLiveSharing = true,
                chatSessionCount = 1,
                isLocationAvailable = false,
                locationServicesDisabled = true
            )
        )
        assertEquals("Location services unavailable", disabled.body)

        val weakSignal = TrackingNotificationStateFormatter.format(
            TrackingNotificationState(
                isChatLiveSharing = true,
                chatSessionCount = 1,
                isLocationAvailable = false,
                locationServicesDisabled = false
            )
        )
        assertEquals("Waiting for GPS signal…", weakSignal.body)
        assertEquals(TrackingNotificationStopTarget.STOP_CHAT_LIVE_SHARING, weakSignal.stopTarget)
    }

    private class FakePermissionChecker(
        var locationGranted: Boolean,
        var fineGranted: Boolean
    ) : LocationPermissionChecker {
        override fun hasLocationPermission(): Boolean = locationGranted
        override fun hasFineLocationPermission(): Boolean = fineGranted
    }

    private class FakeGateway : LocationClientGateway {
        var lastConfig: LocationEngineConfig? = null

        override suspend fun registerUpdates(
            config: LocationEngineConfig,
            onLocations: (List<NativeLocationMeasurement>) -> Unit,
            onAvailability: (Boolean) -> Unit,
            onFailure: (Throwable) -> Unit
        ): Result<LocationClientSubscription> {
            lastConfig = config
            return Result.success(
                object : LocationClientSubscription {
                    override suspend fun updateConfig(config: LocationEngineConfig): Result<Unit> {
                        lastConfig = config
                        return Result.success(Unit)
                    }

                    override fun unregister() {}
                }
            )
        }
    }

    private data class RecordedChatCall(
        val sessionId: String,
        val accessToken: String,
        val payload: LiveSharePayload
    )

    private class FakeRecoveryTransport : LiveLocationTransport {
        val chatCalls = mutableListOf<RecordedChatCall>()
        val familyCalls = mutableListOf<String>()
        val chatResponsesBySession = HashMap<String, ArrayDeque<LiveLocationPublishOutcome>>()
        val familyResponses = ArrayDeque<LiveLocationPublishOutcome>()
        var refreshOutcome: TokenRefreshOutcome = TokenRefreshOutcome.Success("acc-ref", "ref-ref")

        override fun publishChatLocation(
            supabaseUrl: String,
            publishableKey: String,
            accessToken: String,
            sessionId: String,
            payload: LiveSharePayload
        ): LiveLocationPublishOutcome {
            chatCalls.add(RecordedChatCall(sessionId, accessToken, payload))
            return chatResponsesBySession[sessionId]?.removeFirstOrNull()
                ?: LiveLocationPublishOutcome(httpStatus = 200)
        }

        override fun publishFamilyLocation(
            supabaseUrl: String,
            publishableKey: String,
            accessToken: String,
            payload: LiveSharePayload
        ): LiveLocationPublishOutcome {
            familyCalls.add(accessToken)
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
        speedMps = 1.2,
        speedAccuracyMps = null,
        bearingDegrees = 45.0,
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
