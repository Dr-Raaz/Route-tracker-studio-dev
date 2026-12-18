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

data class TrackingNotificationState(
    val isRouteRecording: Boolean = false,
    val routeSessionName: String? = null,
    val routeSampleCount: Int = 0,
    val isGroupRideRecording: Boolean = false,
    val groupRideName: String? = null,
    val groupRideSampleCount: Int = 0,
    val isChatLiveSharing: Boolean = false,
    val chatSessionCount: Int = 0,
    val isFamilyLiveSharing: Boolean = false,
    val isLocationAvailable: Boolean = true,
    val locationServicesDisabled: Boolean = !isLocationAvailable
)

enum class TrackingNotificationStopTarget {
    STOP_ROUTE_TRACKING,
    STOP_CHAT_LIVE_SHARING,
    NONE
}

data class TrackingNotificationSpec(
    val title: String,
    val body: String,
    val stopTarget: TrackingNotificationStopTarget
)

/**
 * Pure JVM formatter producing truthful notification title, body, and safe notification
 * action across all Route + Group Ride + Chat + Family foreground-service combinations.
 */
object TrackingNotificationStateFormatter {
    fun format(state: TrackingNotificationState): TrackingNotificationSpec {
        val title = when {
            state.isRouteRecording -> {
                state.routeSessionName?.trim()?.takeIf { it.isNotEmpty() }
                    ?: "ChaTrack is recording"
            }
            state.isGroupRideRecording -> {
                state.groupRideName?.trim()?.takeIf { it.isNotEmpty() }
                    ?: "ChaTrack Group Ride"
            }
            state.isChatLiveSharing && state.isFamilyLiveSharing -> "ChaTrack is sharing location"
            state.isChatLiveSharing -> "ChaTrack Live Location"
            state.isFamilyLiveSharing -> "ChaTrack Family Location"
            else -> "ChaTrack GPS Active"
        }

        val shareSuffix = when {
            state.isChatLiveSharing && state.isFamilyLiveSharing -> " • Chat & Family live active"
            state.isChatLiveSharing -> " • Live sharing active"
            state.isFamilyLiveSharing -> " • Family sharing active"
            else -> ""
        }

        val groupSuffix = if (state.isRouteRecording && state.isGroupRideRecording) {
            " • Group Ride active"
        } else {
            ""
        }

        val body = when {
            !state.isLocationAvailable && state.locationServicesDisabled -> {
                "Location services unavailable"
            }
            state.isRouteRecording -> {
                val base = if (state.routeSampleCount > 0) {
                    "Recording active route (${state.routeSampleCount} samples)"
                } else {
                    "Acquiring GPS location…"
                }
                base + groupSuffix + shareSuffix
            }
            state.isGroupRideRecording -> {
                val base = if (state.groupRideSampleCount > 0) {
                    "Recording group ride (${state.groupRideSampleCount} samples)"
                } else {
                    "Acquiring GPS location…"
                }
                base + shareSuffix
            }
            !state.isLocationAvailable -> {
                "Waiting for GPS signal…"
            }
            state.isChatLiveSharing && state.isFamilyLiveSharing -> {
                val chatLabel = if (state.chatSessionCount == 1) {
                    "1 chat"
                } else {
                    "${state.chatSessionCount} chats"
                }
                "Sharing live location ($chatLabel & Family)"
            }
            state.isChatLiveSharing -> {
                if (state.chatSessionCount <= 1) {
                    "Sharing live location in active chat"
                } else {
                    "Sharing live location in ${state.chatSessionCount} chats"
                }
            }
            state.isFamilyLiveSharing -> {
                "Sharing live location with Family organizer"
            }
            else -> "Acquiring GPS location…"
        }

        val stopTarget = when {
            state.isRouteRecording -> TrackingNotificationStopTarget.STOP_ROUTE_TRACKING
            state.isGroupRideRecording && !state.isChatLiveSharing -> TrackingNotificationStopTarget.NONE
            state.isChatLiveSharing -> TrackingNotificationStopTarget.STOP_CHAT_LIVE_SHARING
            else -> TrackingNotificationStopTarget.NONE
        }

        return TrackingNotificationSpec(
            title = title,
            body = body,
            stopTarget = stopTarget
        )
    }

    fun resolveNotificationType(state: TrackingNotificationState): String? {
        return when {
            state.isRouteRecording -> TrackingNotificationManager.NOTIFICATION_TYPE_TRACKING_ROUTE
            state.isGroupRideRecording -> TrackingNotificationManager.NOTIFICATION_TYPE_GROUP_RIDE
            state.isChatLiveSharing -> TrackingNotificationManager.NOTIFICATION_TYPE_LIVE_SHARE_CHAT
            state.isFamilyLiveSharing -> TrackingNotificationManager.NOTIFICATION_TYPE_LIVE_SHARE_FAMILY
            else -> null
        }
    }
}

/**
 * Manages the Android notification channel and ongoing foreground service notification
 * for active native GPS tracking, chat live sharing, and Family location sharing, while
 * handling Android 13+ notification permission denial without interrupting service execution.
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
        return buildTrackingNotification(
            TrackingNotificationState(
                isRouteRecording = true,
                routeSessionName = sessionName,
                routeSampleCount = sampleCount,
                isLocationAvailable = isLocationAvailable,
                locationServicesDisabled = locationServicesDisabled
            )
        )
    }

    fun buildTrackingNotification(state: TrackingNotificationState): Notification {
        ensureChannelCreated()

        val spec = TrackingNotificationStateFormatter.format(state)

        val notificationType = TrackingNotificationStateFormatter.resolveNotificationType(state)
        val openRequestCode = when (notificationType) {
            NOTIFICATION_TYPE_LIVE_SHARE_CHAT -> REQUEST_CODE_OPEN_CHAT
            NOTIFICATION_TYPE_LIVE_SHARE_FAMILY -> REQUEST_CODE_OPEN_FAMILY
            NOTIFICATION_TYPE_GROUP_RIDE -> REQUEST_CODE_OPEN_GROUP_RIDE
            else -> REQUEST_CODE_OPEN_APP
        }

        val launchIntent = Intent(appContext, MainActivity::class.java).apply {
            action = Intent.ACTION_MAIN
            addCategory(Intent.CATEGORY_LAUNCHER)
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            if (notificationType != null) {
                putExtra(EXTRA_NOTIFICATION_TYPE, notificationType)
            }
        }
        val contentPendingIntent = PendingIntent.getActivity(
            appContext,
            openRequestCode,
            launchIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val deleteIntent = Intent(appContext, WaylineLocationForegroundService::class.java).apply {
            action = WaylineLocationForegroundService.ACTION_NOTIFICATION_DISMISSED
        }
        val deletePendingIntent = PendingIntent.getService(
            appContext,
            REQUEST_CODE_NOTIFICATION_DISMISSED,
            deleteIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val builder = NotificationCompat.Builder(appContext, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_wayline_gps)
            .setColor(NOTIFICATION_ACCENT_COLOR)
            .setContentTitle(spec.title)
            .setContentText(spec.body)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .setContentIntent(contentPendingIntent)
            .setDeleteIntent(deletePendingIntent)

        when (spec.stopTarget) {
            TrackingNotificationStopTarget.STOP_ROUTE_TRACKING -> {
                val stopIntent = Intent(appContext, WaylineLocationForegroundService::class.java).apply {
                    action = WaylineLocationForegroundService.ACTION_STOP_TRACKING
                }
                val stopPendingIntent = PendingIntent.getService(
                    appContext,
                    REQUEST_CODE_STOP_TRACKING,
                    stopIntent,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
                )
                builder.addAction(
                    0,
                    appContext.getString(R.string.wayline_tracking_notification_action_stop),
                    stopPendingIntent
                )
            }
            TrackingNotificationStopTarget.STOP_CHAT_LIVE_SHARING -> {
                val stopIntent = Intent(appContext, WaylineLocationForegroundService::class.java).apply {
                    action = WaylineLocationForegroundService.ACTION_STOP_LIVE_SHARING
                }
                val stopPendingIntent = PendingIntent.getService(
                    appContext,
                    REQUEST_CODE_STOP_CHAT_LIVE_SHARING,
                    stopIntent,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
                )
                builder.addAction(
                    0,
                    appContext.getString(R.string.wayline_tracking_notification_action_stop_sharing),
                    stopPendingIntent
                )
            }
            TrackingNotificationStopTarget.NONE -> Unit
        }

        return builder.build()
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
        return updateNotificationIfPermitted(
            TrackingNotificationState(
                isRouteRecording = true,
                routeSessionName = sessionName,
                routeSampleCount = sampleCount,
                isLocationAvailable = isLocationAvailable,
                locationServicesDisabled = locationServicesDisabled
            )
        )
    }

    fun updateNotificationIfPermitted(state: TrackingNotificationState): Boolean {
        if (!hasNotificationPermission()) {
            return false
        }
        return try {
            val notification = buildTrackingNotification(state)
            NotificationManagerCompat.from(appContext).notify(NOTIFICATION_ID, notification)
            true
        } catch (_: SecurityException) {
            false
        }
    }

    companion object {
        const val CHANNEL_ID = "wayline_tracking_active"
        const val NOTIFICATION_ID = 2401
        const val EXTRA_NOTIFICATION_TYPE = "wayline_notification_type"
        const val NOTIFICATION_TYPE_TRACKING_ROUTE = "tracking_route"
        const val NOTIFICATION_TYPE_LIVE_SHARE_CHAT = "live_share_chat"
        const val NOTIFICATION_TYPE_LIVE_SHARE_FAMILY = "live_share_family"
        const val NOTIFICATION_TYPE_GROUP_RIDE = "group_ride"
        private const val REQUEST_CODE_OPEN_APP = 24010
        private const val REQUEST_CODE_STOP_TRACKING = 24011
        private const val REQUEST_CODE_STOP_CHAT_LIVE_SHARING = 24012
        private const val REQUEST_CODE_OPEN_CHAT = 24013
        private const val REQUEST_CODE_OPEN_FAMILY = 24014
        private const val REQUEST_CODE_NOTIFICATION_DISMISSED = 24015
        private const val REQUEST_CODE_OPEN_GROUP_RIDE = 24016
        private val NOTIFICATION_ACCENT_COLOR = Color.parseColor("#2563EB")
    }
}
