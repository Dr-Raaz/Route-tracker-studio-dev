package com.wayline.gps.tracking.service

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.wayline.gps.MainActivity
import com.wayline.gps.R

/**
 * Manages the Android notification channel and ongoing foreground service notification
 * for active native GPS tracking, while handling Android 13+ notification permission denial
 * without assuming foreground-service execution is impossible.
 */
class TrackingNotificationManager(
    context: Context
) {
    private val appContext = context.applicationContext

    fun ensureChannelCreated() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = appContext.getSystemService(NotificationManager::class.java) ?: return
        val existing = manager.getNotificationChannel(CHANNEL_ID)
        if (existing != null) return

        val channel = NotificationChannel(
            CHANNEL_ID,
            appContext.getString(R.string.wayline_tracking_channel_name),
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            description = appContext.getString(R.string.wayline_tracking_channel_description)
            lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            setShowBadge(false)
            enableLights(false)
            enableVibration(false)
        }
        manager.createNotificationChannel(channel)
    }

    fun buildTrackingNotification(
        sessionName: String? = null,
        sampleCount: Int = 0,
        isLocationAvailable: Boolean = true,
        locationServicesDisabled: Boolean = !isLocationAvailable
    ): Notification {
        ensureChannelCreated()

        val title = sessionName?.trim()?.takeIf { it.isNotEmpty() }
            ?: appContext.getString(R.string.wayline_tracking_notification_title)
        val contentText = when {
            !isLocationAvailable && locationServicesDisabled ->
                appContext.getString(R.string.wayline_tracking_notification_text_paused)
            sampleCount > 0 -> appContext.getString(
                R.string.wayline_tracking_notification_text_recording,
                sampleCount
            )
            else -> appContext.getString(R.string.wayline_tracking_notification_text_waiting)
        }

        val launchIntent = Intent(appContext, MainActivity::class.java).apply {
            action = Intent.ACTION_MAIN
            addCategory(Intent.CATEGORY_LAUNCHER)
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val contentPendingIntent = PendingIntent.getActivity(
            appContext,
            REQUEST_CODE_OPEN_APP,
            launchIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val stopIntent = Intent(appContext, WaylineLocationForegroundService::class.java).apply {
            action = WaylineLocationForegroundService.ACTION_STOP_TRACKING
        }
        val stopPendingIntent = PendingIntent.getService(
            appContext,
            REQUEST_CODE_STOP_TRACKING,
            stopIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        return NotificationCompat.Builder(appContext, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_wayline_gps)
            .setColor(NOTIFICATION_ACCENT_COLOR)
            .setContentTitle(title)
            .setContentText(contentText)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .setContentIntent(contentPendingIntent)
            .addAction(
                0,
                appContext.getString(R.string.wayline_tracking_notification_action_stop),
                stopPendingIntent
            )
            .build()
    }

    fun hasNotificationPermission(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            return NotificationManagerCompat.from(appContext).areNotificationsEnabled()
        }
        return ContextCompat.checkSelfPermission(
            appContext,
            Manifest.permission.POST_NOTIFICATIONS
        ) == PackageManager.PERMISSION_GRANTED
    }

    fun updateNotificationIfPermitted(
        sessionName: String? = null,
        sampleCount: Int = 0,
        isLocationAvailable: Boolean = true,
        locationServicesDisabled: Boolean = !isLocationAvailable
    ): Boolean {
        if (!hasNotificationPermission()) {
            // Android allows foreground service execution even if POST_NOTIFICATIONS is denied;
            // skip secondary notify() updates cleanly without interrupting location collection.
            return false
        }
        return try {
            val notification = buildTrackingNotification(
                sessionName = sessionName,
                sampleCount = sampleCount,
                isLocationAvailable = isLocationAvailable,
                locationServicesDisabled = locationServicesDisabled
            )
            NotificationManagerCompat.from(appContext).notify(NOTIFICATION_ID, notification)
            true
        } catch (_: SecurityException) {
            false
        }
    }

    companion object {
        const val CHANNEL_ID = "wayline_tracking_active"
        const val NOTIFICATION_ID = 2401
        private const val REQUEST_CODE_OPEN_APP = 24010
        private const val REQUEST_CODE_STOP_TRACKING = 24011
        private val NOTIFICATION_ACCENT_COLOR = Color.parseColor("#2563EB")
    }
}
