package com.wayline.gps.tracking.service

import android.app.Notification
import android.app.NotificationManager
import android.content.Context
import android.os.Build
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.wayline.gps.tracking.location.LocationEngineConfig
import com.wayline.gps.tracking.location.LocationPermissionChecker
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class TrackingNotificationManagerTest {

    @Test
    fun buildsOngoingForegroundNotificationAndCreatesChannelSafely() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val manager = TrackingNotificationManager(context)
        manager.ensureChannelCreated()

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val sysManager = context.getSystemService(NotificationManager::class.java)
            val channel = sysManager.getNotificationChannel(TrackingNotificationManager.CHANNEL_ID)
            assertNotNull(channel)
            assertEquals(NotificationManager.IMPORTANCE_LOW, channel.importance)
        }

        val notification = manager.buildTrackingNotification(
            sessionName = "Coastal Trail",
            sampleCount = 4,
            isLocationAvailable = true
        )
        assertTrue((notification.flags and Notification.FLAG_ONGOING_EVENT) != 0)
        assertEquals(
            "Recording active route (4 samples)",
            notification.extras.getCharSequence(Notification.EXTRA_TEXT)?.toString()
        )
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            assertEquals(TrackingNotificationManager.CHANNEL_ID, notification.channelId)
        }

        // Transient onLocationAvailability(false) while OS location services remain enabled keeps sample count
        val transientDipNotification = manager.buildTrackingNotification(
            sessionName = "Coastal Trail",
            sampleCount = 16,
            isLocationAvailable = false,
            locationServicesDisabled = false
        )
        assertEquals(
            "Recording active route (16 samples)",
            transientDipNotification.extras.getCharSequence(Notification.EXTRA_TEXT)?.toString()
        )

        // Genuine OS LocationServicesDisabled shows Location services unavailable
        val disabledNotification = manager.buildTrackingNotification(
            sessionName = "Coastal Trail",
            sampleCount = 16,
            isLocationAvailable = false,
            locationServicesDisabled = true
        )
        assertEquals(
            "Location services unavailable",
            disabledNotification.extras.getCharSequence(Notification.EXTRA_TEXT)?.toString()
        )

        // Secondary updates must never throw even if POST_NOTIFICATIONS is not granted
        manager.updateNotificationIfPermitted(
            sessionName = "Coastal Trail",
            sampleCount = 5,
            isLocationAvailable = false
        )
    }

    @Test
    fun launcherRejectsMissingLocationPermissionWithoutCrashing() {
        TrackingServiceStateRegistry.resetForTesting()
        val context = ApplicationProvider.getApplicationContext<Context>()
        val outcome = TrackingServiceLauncher.startTracking(
            context = context,
            request = TrackingStartRequest(
                sessionId = "jrn-perm-check",
                sessionName = "Permission Guard",
                locationConfig = LocationEngineConfig()
            ),
            permissionChecker = object : LocationPermissionChecker {
                override fun hasLocationPermission(): Boolean = false
            }
        )

        assertTrue(outcome is ServiceStartOutcome.PermissionMissing)
        assertTrue(TrackingServiceStateRegistry.current().lastError is TrackingServiceError.PermissionMissing)
    }

    @Test
    fun startIntentRoundTripsAllLocationConfigFieldsAndLauncherValidatesRequests() {
        TrackingServiceStateRegistry.resetForTesting()
        val context = ApplicationProvider.getApplicationContext<Context>()
        val request = TrackingStartRequest(
            sessionId = "jrn-intent-rt",
            sessionName = "Intent RoundTrip",
            source = com.wayline.gps.tracking.db.TrackingSessionSource.GPS,
            locationConfig = LocationEngineConfig(
                intervalMillis = 4_000L,
                minUpdateIntervalMillis = 1_500L,
                maxUpdateDelayMillis = 12_000L,
                minUpdateDistanceMeters = 8.0f,
                priority = com.google.android.gms.location.Priority.PRIORITY_BALANCED_POWER_ACCURACY,
                waitForAccurateLocation = true
            ),
            createdAtMs = 1_760_000_000_999L
        )

        val intent = TrackingServiceLauncher.buildStartIntent(context, request)
        val parsed = WaylineLocationForegroundService.parseStartRequestFromIntent(intent)
        assertNotNull(parsed)
        assertEquals(request, parsed)

        val invalidOutcome = TrackingServiceLauncher.startTracking(
            context = context,
            request = TrackingStartRequest(sessionId = "   ", sessionName = "Invalid"),
            permissionChecker = object : LocationPermissionChecker {
                override fun hasLocationPermission(): Boolean = true
            }
        )
        assertTrue(invalidOutcome is ServiceStartOutcome.InvalidRequest)
        assertTrue(TrackingServiceStateRegistry.current().lastError is TrackingServiceError.InvalidStartRequest)

        val stopOutcome = TrackingServiceLauncher.dispatchStop(context)
        assertTrue(stopOutcome is ServiceStopOutcome.Dispatched || stopOutcome is ServiceStopOutcome.ServiceNotRunning || stopOutcome is ServiceStopOutcome.Failed)
    }
}
