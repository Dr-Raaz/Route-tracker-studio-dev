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
}
