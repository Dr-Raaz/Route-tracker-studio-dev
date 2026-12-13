package com.wayline.gps.tracking.service

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LiveShareCredentialAndNotificationTest {

    @Test
    fun credentialCodecRoundtripsChatAndFamilyCombinationsAndLegacyFormat() {
        val both = NativeLiveShareCredentialStore.Credentials(
            supabaseUrl = "https://example.supabase.co",
            publishableKey = "pk_live_123",
            accessToken = "jwt.access.token",
            refreshToken = "refresh_\"escaped\"\\token",
            sessionIds = setOf("sess-1", "sess-2"),
            familyEnabled = true
        )
        val decodedBoth = LiveShareCredentialCodec.decode(LiveShareCredentialCodec.encode(both))
        assertEquals(both, decodedBoth)

        val familyOnly = both.copy(sessionIds = emptySet(), familyEnabled = true)
        val decodedFamily = LiveShareCredentialCodec.decode(LiveShareCredentialCodec.encode(familyOnly))
        assertEquals(familyOnly, decodedFamily)
        assertTrue(decodedFamily!!.hasAnyTarget)

        // Legacy payload without `familyEnabled` field must still decode cleanly for Chat-only upgrades
        val legacyJson = """{"url":"https://example.supabase.co","key":"pk","access":"a","refresh":"r","sessions":["s1"]}"""
        val decodedLegacy = LiveShareCredentialCodec.decode(legacyJson)
        assertNotNull(decodedLegacy)
        assertEquals(setOf("s1"), decodedLegacy!!.sessionIds)
        assertFalse(decodedLegacy.familyEnabled)

        // Payload with neither Chat sessions nor Family enabled is rejected cleanly
        val emptyTargetsJson = """{"url":"https://example.supabase.co","key":"pk","access":"a","refresh":"r","sessions":[],"familyEnabled":false}"""
        assertNull(LiveShareCredentialCodec.decode(emptyTargetsJson))
    }

    @Test
    fun notificationFormatterReflectsTruthfulTitleBodyAndSafeActionsForAllConsumerModes() {
        val routeOnly = TrackingNotificationStateFormatter.format(
            TrackingNotificationState(
                isRouteRecording = true,
                routeSessionName = "Morning Loop",
                routeSampleCount = 12
            )
        )
        assertEquals("Morning Loop", routeOnly.title)
        assertEquals("Recording active route (12 samples)", routeOnly.body)
        assertEquals(TrackingNotificationStopTarget.STOP_ROUTE_TRACKING, routeOnly.stopTarget)

        val chatOnly = TrackingNotificationStateFormatter.format(
            TrackingNotificationState(
                isRouteRecording = false,
                isChatLiveSharing = true,
                chatSessionCount = 2
            )
        )
        assertEquals("ChaTrack Live Location", chatOnly.title)
        assertEquals("Sharing live location in 2 chats", chatOnly.body)
        assertEquals(TrackingNotificationStopTarget.STOP_CHAT_LIVE_SHARING, chatOnly.stopTarget)

        val familyOnly = TrackingNotificationStateFormatter.format(
            TrackingNotificationState(
                isRouteRecording = false,
                isChatLiveSharing = false,
                isFamilyLiveSharing = true
            )
        )
        assertEquals("ChaTrack Family Location", familyOnly.title)
        assertEquals("Sharing live location with Family organizer", familyOnly.body)
        // Family safety mode intentionally omits quick-stop action in notification
        assertEquals(TrackingNotificationStopTarget.NONE, familyOnly.stopTarget)

        val allThree = TrackingNotificationStateFormatter.format(
            TrackingNotificationState(
                isRouteRecording = true,
                routeSessionName = "Trail Hike",
                routeSampleCount = 45,
                isChatLiveSharing = true,
                chatSessionCount = 1,
                isFamilyLiveSharing = true
            )
        )
        assertEquals("Trail Hike", allThree.title)
        assertEquals("Recording active route (45 samples) • Chat & Family live active", allThree.body)
        assertEquals(TrackingNotificationStopTarget.STOP_ROUTE_TRACKING, allThree.stopTarget)
    }

    @Test
    fun commandCoordinatorPreventsOlderStopOrFailureFromDetachingNewerStart() {
        val coordinator = ForegroundServiceCommandCoordinator()
        val s1 = coordinator.registerStartCommand()
        val stop1 = coordinator.registerStopCommand()
        val s2 = coordinator.registerStartCommand()

        // Older stop finishing after s2 arrived must never detach
        assertFalse(coordinator.shouldDetachAfterStop(stop1, isControllerActive = false))
        // Even s1 failure must not detach because s2 is still newer/in-flight
        assertFalse(coordinator.shouldDetachAfterStartFailure(s1, isControllerActive = false))
        // Once s2 finishes and isControllerActive becomes false after a subsequent stop, detach is allowed
        coordinator.markStartCommandFinished(s2)
        val stop2 = coordinator.registerStopCommand()
        assertTrue(coordinator.shouldDetachAfterStop(stop2, isControllerActive = false))
        assertFalse(coordinator.shouldDetachAfterStop(stop2, isControllerActive = true))
    }

    @Test
    fun stickyRestartLiveShareNotificationNeverExposesStopRecordingWhenRouteInactive() {
        val chatAndFamilyOnly = TrackingNotificationStateFormatter.format(
            TrackingNotificationState(
                isRouteRecording = false,
                isChatLiveSharing = true,
                chatSessionCount = 2,
                isFamilyLiveSharing = true
            )
        )
        assertEquals("ChaTrack is sharing location", chatAndFamilyOnly.title)
        assertEquals("Sharing live location (2 chats & Family)", chatAndFamilyOnly.body)
        assertEquals(TrackingNotificationStopTarget.STOP_CHAT_LIVE_SHARING, chatAndFamilyOnly.stopTarget)

        val singleChatOnly = TrackingNotificationStateFormatter.format(
            TrackingNotificationState(
                isRouteRecording = false,
                isChatLiveSharing = true,
                chatSessionCount = 1,
                isFamilyLiveSharing = false
            )
        )
        assertEquals("ChaTrack Live Location", singleChatOnly.title)
        assertEquals("Sharing live location in active chat", singleChatOnly.body)
        assertEquals(TrackingNotificationStopTarget.STOP_CHAT_LIVE_SHARING, singleChatOnly.stopTarget)
    }

    @Test
    fun credentialStateMachinePreservesSameUserRefreshAndIsolatesIdentityChangesAndSignOut() {
        val userAOlder = fakeJwt(sub = "user-a", expSec = 1_500L, iatSec = 900L)
        val userAMid = fakeJwt(sub = "user-a", expSec = 2_000L, iatSec = 1_000L)
        val userANewer = fakeJwt(sub = "user-a", expSec = 3_000L, iatSec = 1_500L)
        val userB = fakeJwt(sub = "user-b", expSec = 4_000L, iatSec = 2_000L)

        val userAActive = NativeLiveShareCredentialStore.Credentials(
            supabaseUrl = "https://example.supabase.co",
            publishableKey = "pk_live_123",
            accessToken = userAMid,
            refreshToken = "ref-a-mid",
            sessionIds = setOf("chat-a1"),
            familyEnabled = true
        )

        // 1. Same-user newer token accepted and preserves both Chat and Family targets.
        val sameUserUpdated = LiveShareCredentialStateMachine.applyAuthEnvelopeUpdate(
            current = userAActive,
            supabaseUrl = null,
            publishableKey = null,
            accessToken = userANewer,
            refreshToken = "ref-a-new"
        )
        assertEquals(
            LiveShareCredentialStateMachine.AuthEnvelopeUpdateStatus.UPDATED,
            sameUserUpdated.status
        )
        assertEquals(setOf("chat-a1"), sameUserUpdated.nextCredentials?.sessionIds)
        assertTrue(sameUserUpdated.nextCredentials?.familyEnabled == true)
        assertEquals(userANewer, sameUserUpdated.nextCredentials?.accessToken)

        // 2. Same-user older token rejected without mutating stored token or targets.
        val sameUserStale = LiveShareCredentialStateMachine.applyAuthEnvelopeUpdate(
            current = sameUserUpdated.nextCredentials,
            supabaseUrl = null,
            publishableKey = null,
            accessToken = userAOlder,
            refreshToken = "ref-a-old"
        )
        assertEquals(
            LiveShareCredentialStateMachine.AuthEnvelopeUpdateStatus.IGNORED_STALE_TOKEN,
            sameUserStale.status
        )
        assertEquals(userANewer, sameUserStale.nextCredentials?.accessToken)
        assertEquals(
            sameUserUpdated.nextCredentials,
            LiveShareCredentialStateMachine.applyTokenRotation(
                current = sameUserUpdated.nextCredentials,
                accessToken = userAOlder,
                refreshToken = "ref-a-old"
            )
        )

        // 3. Different-user token never carries over User A's Chat sessions or Family flag.
        val switchedEnvelope = LiveShareCredentialStateMachine.applyAuthEnvelopeUpdate(
            current = sameUserUpdated.nextCredentials,
            supabaseUrl = null,
            publishableKey = null,
            accessToken = userB,
            refreshToken = "ref-b"
        )
        assertEquals(
            LiveShareCredentialStateMachine.AuthEnvelopeUpdateStatus.CLEARED_IDENTITY_CHANGED,
            switchedEnvelope.status
        )
        assertNull(switchedEnvelope.nextCredentials)

        // Cross-account applyFamilySharing clears previous user's Chat sessions.
        val switchedToFamilyB = LiveShareCredentialStateMachine.applyFamilySharing(
            current = sameUserUpdated.nextCredentials,
            supabaseUrl = "https://example.supabase.co",
            publishableKey = "pk_live_123",
            accessToken = userB,
            refreshToken = "ref-b"
        )
        assertEquals(emptySet<String>(), switchedToFamilyB.sessionIds)
        assertTrue(switchedToFamilyB.familyEnabled)

        // Cross-account applyChatSharing clears previous user's Family flag.
        val switchedToChatB = LiveShareCredentialStateMachine.applyChatSharing(
            current = sameUserUpdated.nextCredentials,
            supabaseUrl = "https://example.supabase.co",
            publishableKey = "pk_live_123",
            accessToken = userB,
            refreshToken = "ref-b",
            sessionIds = setOf("chat-b1")
        )
        assertEquals(setOf("chat-b1"), switchedToChatB.sessionIds)
        assertFalse(switchedToChatB.familyEnabled)

        // Cross-account applyTokenRotation never replaces stored user token.
        assertEquals(
            sameUserUpdated.nextCredentials,
            LiveShareCredentialStateMachine.applyTokenRotation(
                current = sameUserUpdated.nextCredentials,
                accessToken = userB,
                refreshToken = "ref-b"
            )
        )

        // 4. Delayed previous-user token update after sign-out (current == null) cannot restore targets.
        val delayedAfterSignOut = LiveShareCredentialStateMachine.applyAuthEnvelopeUpdate(
            current = null,
            supabaseUrl = "https://example.supabase.co",
            publishableKey = "pk_live_123",
            accessToken = userANewer,
            refreshToken = "ref-a-new"
        )
        assertEquals(
            LiveShareCredentialStateMachine.AuthEnvelopeUpdateStatus.IGNORED_NO_TARGETS,
            delayedAfterSignOut.status
        )
        assertNull(delayedAfterSignOut.nextCredentials)
        assertNull(
            LiveShareCredentialStateMachine.applyTokenRotation(
                current = null,
                accessToken = userANewer,
                refreshToken = "ref-a-new"
            )
        )

        // 5. Sign-out followed by User B sign-in leaves targets empty until User B explicitly shares.
        val userBAfterSignOut = LiveShareCredentialStateMachine.applyAuthEnvelopeUpdate(
            current = null,
            supabaseUrl = "https://example.supabase.co",
            publishableKey = "pk_live_123",
            accessToken = userB,
            refreshToken = "ref-b"
        )
        assertEquals(
            LiveShareCredentialStateMachine.AuthEnvelopeUpdateStatus.IGNORED_NO_TARGETS,
            userBAfterSignOut.status
        )
        assertNull(userBAfterSignOut.nextCredentials)
    }

    @Test
    fun statusRegistryServiceInactiveHelpersCleanRequestedTargetsAndPreserveRouteState() {
        NativeLiveShareStatusRegistry.resetForTesting()
        TrackingServiceStateRegistry.resetForTesting()
        val activeRouteSnapshot = TrackingServiceSnapshotState(
            phase = TrackingServicePhase.RECORDING,
            activeSessionId = "route-123",
            sampleCount = 7
        )
        TrackingServiceStateRegistry.update { activeRouteSnapshot }

        // 1. Both Chat & Family active -> stop Chat while service inactive preserves Family and active gpsStage
        NativeLiveShareStatusRegistry.update {
            LiveShareStatusSnapshot(
                gpsStage = LiveShareStatusSnapshot.GPS_STAGE_ACTIVE,
                gpsError = null,
                locationAvailable = true,
                locationServicesEnabled = true,
                locationPrecision = LiveShareStatusSnapshot.PRECISION_FINE,
                chatSessionCount = 2,
                chatPublishStage = LiveShareStatusSnapshot.PUBLISH_STAGE_SUCCEEDED,
                chatLastPublishedAt = "2026-12-10T10:00:00Z",
                chatError = "temporary error",
                familyEnabled = true,
                familyPublishStage = LiveShareStatusSnapshot.PUBLISH_STAGE_SUCCEEDED,
                familyLastPublishedAt = "2026-12-10T10:00:00Z"
            )
        }
        NativeLiveShareStatusRegistry.clearChatWhenServiceInactive(
            hasPermission = true,
            locationServicesEnabled = true,
            locationPrecision = LiveShareStatusSnapshot.PRECISION_FINE,
            chatStoppedByUser = true,
            chatStoppedSessionIds = listOf("chat-a", "chat-b")
        )
        val afterChatStop = NativeLiveShareStatusRegistry.current()
        assertEquals(0, afterChatStop.chatSessionCount)
        assertEquals(LiveShareStatusSnapshot.PUBLISH_STAGE_IDLE, afterChatStop.chatPublishStage)
        assertNull(afterChatStop.chatLastPublishedAt)
        assertNull(afterChatStop.chatError)
        assertTrue(afterChatStop.chatStoppedByUser)
        assertEquals(listOf("chat-a", "chat-b"), afterChatStop.chatStoppedSessionIds)
        assertTrue(afterChatStop.familyEnabled)
        assertEquals(LiveShareStatusSnapshot.GPS_STAGE_ACTIVE, afterChatStop.gpsStage)

        // 2. Stop Family while Chat is already stopped -> resets gpsStage to IDLE and clears Family cleanly
        NativeLiveShareStatusRegistry.clearFamilyWhenServiceInactive(
            hasPermission = true,
            locationServicesEnabled = true,
            locationPrecision = LiveShareStatusSnapshot.PRECISION_FINE
        )
        val afterFamilyStop = NativeLiveShareStatusRegistry.current()
        assertFalse(afterFamilyStop.familyEnabled)
        assertEquals(LiveShareStatusSnapshot.PUBLISH_STAGE_IDLE, afterFamilyStop.familyPublishStage)
        assertNull(afterFamilyStop.familyLastPublishedAt)
        assertNull(afterFamilyStop.familyError)
        assertEquals(LiveShareStatusSnapshot.GPS_STAGE_IDLE, afterFamilyStop.gpsStage)
        assertTrue(afterFamilyStop.chatStoppedByUser)

        // 3. Family stop while Chat remains active preserves Chat state
        NativeLiveShareStatusRegistry.update {
            it.copy(
                gpsStage = LiveShareStatusSnapshot.GPS_STAGE_ACTIVE,
                chatSessionCount = 1,
                chatPublishStage = LiveShareStatusSnapshot.PUBLISH_STAGE_SUCCEEDED,
                familyEnabled = true,
                familyPublishStage = LiveShareStatusSnapshot.PUBLISH_STAGE_SUCCEEDED
            )
        }
        NativeLiveShareStatusRegistry.clearFamilyWhenServiceInactive(
            hasPermission = true,
            locationServicesEnabled = true,
            locationPrecision = LiveShareStatusSnapshot.PRECISION_FINE
        )
        val chatPreserved = NativeLiveShareStatusRegistry.current()
        assertFalse(chatPreserved.familyEnabled)
        assertEquals(1, chatPreserved.chatSessionCount)
        assertEquals(LiveShareStatusSnapshot.GPS_STAGE_ACTIVE, chatPreserved.gpsStage)

        // 4. clearAllWhenServiceInactive resets everything to idle (e.g. account switch / sign-out)
        NativeLiveShareStatusRegistry.clearAllWhenServiceInactive(
            hasPermission = true,
            locationServicesEnabled = false,
            locationPrecision = LiveShareStatusSnapshot.PRECISION_COARSE
        )
        val cleared = NativeLiveShareStatusRegistry.current()
        assertEquals(LiveShareStatusSnapshot.GPS_STAGE_IDLE, cleared.gpsStage)
        assertEquals(0, cleared.chatSessionCount)
        assertFalse(cleared.familyEnabled)
        assertFalse(cleared.chatStoppedByUser)
        assertTrue(cleared.chatStoppedSessionIds.isEmpty())
        assertFalse(cleared.locationServicesEnabled)
        assertEquals(LiveShareStatusSnapshot.PRECISION_COARSE, cleared.locationPrecision)

        // 5. Route TrackingServiceStateRegistry must remain completely untouched
        assertEquals(activeRouteSnapshot, TrackingServiceStateRegistry.current())

        NativeLiveShareStatusRegistry.resetForTesting()
        TrackingServiceStateRegistry.resetForTesting()
    }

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
