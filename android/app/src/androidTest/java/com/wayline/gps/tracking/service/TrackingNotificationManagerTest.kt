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
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            assertEquals(TrackingNotificationManager.CHANNEL_ID, notification.channelId)
        }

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
}
