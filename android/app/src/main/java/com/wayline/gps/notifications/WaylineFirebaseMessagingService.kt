package com.wayline.gps.notifications

import android.app.ActivityManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.Person
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import com.wayline.gps.MainActivity
import com.wayline.gps.R
import org.json.JSONArray
import org.json.JSONObject

class WaylineFirebaseMessagingService : FirebaseMessagingService() {
    override fun onNewToken(token: String) {
        // The authenticated web layer reads the current token on every app launch
        // and upserts it for the active Supabase user. Never persist user identity here.
    }

    override fun onMessageReceived(message: RemoteMessage) {
        val data = message.data
        val type = data["type"] ?: "general"
        val conversationId = data["conversationId"]?.takeIf { it.isNotBlank() }
        val state = getSharedPreferences(PUSH_STATE_PREFS, Context.MODE_PRIVATE)

        // Suppress only while the app is actually foregrounded in this exact chat.
        // A stale active-chat value cannot suppress notifications after the app backgrounds.
        if (type == "chat_message" && conversationId != null &&
            isAppForeground() &&
            state.getString(ACTIVE_CONVERSATION_KEY, null) == conversationId
        ) {
            NotificationManagerCompat.from(this).cancel(notificationId(conversationId))
            return
        }

        val senderName = data["senderName"]?.trim()?.takeIf { it.isNotEmpty() }
            ?: data["title"]?.trim()?.takeIf { it.isNotEmpty() }
            ?: "Wayline GPS"
        val title = if (type == "group_ride_alert" || type == "group_ride_update") {
            data["title"]?.trim()?.takeIf { it.isNotEmpty() } ?: senderName
        } else {
            senderName
        }
        val body = data["body"]?.takeIf { it.isNotBlank() }
            ?: "You have a new notification."
        val groupRideAlertId = data["groupRideAlertId"]?.takeIf { it.isNotBlank() }
        val groupRideAlertKind = data["groupRideAlertKind"]?.takeIf { it.isNotBlank() }
        val isSosAlert = type == "group_ride_alert" && groupRideAlertKind == "sos"

        val channelId = when {
            isSosAlert -> CHANNEL_GROUP_RIDE_SOS
            type == "group_ride_alert" -> CHANNEL_GROUP_RIDE_ALERTS
            else -> CHANNEL_MESSAGES
        }
        ensureChannel(channelId)

        val intent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
            putExtra("wayline_notification_type", type)
            conversationId?.let { putExtra("wayline_conversation_id", it) }
            data["sessionId"]?.let { putExtra("wayline_location_session_id", it) }
            data["groupRideId"]?.let { putExtra("wayline_group_ride_id", it) }
            groupRideAlertId?.let { putExtra("wayline_group_ride_alert_id", it) }
            groupRideAlertKind?.let { putExtra("wayline_group_ride_alert_kind", it) }
        }
        val notificationKey = when {
            type == "group_ride_alert" && groupRideAlertId != null -> "group_ride_alert:$groupRideAlertId"
            conversationId != null -> conversationId
            else -> message.messageId ?: System.currentTimeMillis().toString()
        }
        val pendingIntent = PendingIntent.getActivity(
            this,
            notificationKey.hashCode(),
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val builder = NotificationCompat.Builder(this, channelId)
            .setSmallIcon(R.drawable.ic_stat_wayline)
            .setContentTitle(title)
            .setContentText(body)
            .setPriority(if (isSosAlert) NotificationCompat.PRIORITY_MAX else NotificationCompat.PRIORITY_HIGH)
            .setCategory(
                if (isSosAlert) NotificationCompat.CATEGORY_ALARM
                else if (type == "group_ride_alert") NotificationCompat.CATEGORY_STATUS
                else NotificationCompat.CATEGORY_MESSAGE
            )
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setAutoCancel(true)
            .setContentIntent(pendingIntent)

        if (isSosAlert) {
            builder.setVibrate(longArrayOf(0, 500, 200, 500, 200, 700))
        }

        if (type == "chat_message" && conversationId != null) {
            // If the user dismissed the prior notification, start a new visible batch.
            val notificationManager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            val existingNotification = notificationManager.activeNotifications
                .any { it.id == notificationId(conversationId) }
            if (!existingNotification) {
                getSharedPreferences(PUSH_STATE_PREFS, Context.MODE_PRIVATE)
                    .edit().remove("messages_" + conversationId).apply()
            }
            val messages = appendConversationMessage(conversationId, body)
            val self = Person.Builder().setName("You").build()
            val sender = Person.Builder().setName(senderName).build()
            val style = NotificationCompat.MessagingStyle(self)
                .setConversationTitle(senderName)
                .setGroupConversation(false)
            messages.forEach { item ->
                style.addMessage(item.first, item.second, sender)
            }
            builder.setStyle(style)
        } else {
            builder.setStyle(NotificationCompat.BigTextStyle().bigText(body))
        }

        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
            checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED
        ) {
            NotificationManagerCompat.from(this).notify(notificationId(notificationKey), builder.build())
        }

        // Best-effort native TTS announcement for Group Ride alerts and ride starts.
        // Strictly isolated so TTS failures never affect notification delivery or app behavior.
        try {
            val groupRideId = data["groupRideId"]?.takeIf { it.isNotBlank() }
            val sentAtMs = if (message.sentTime > 0L) message.sentTime else System.currentTimeMillis()
            val announcer = GroupRideVoiceAnnouncer.getInstance(applicationContext)
            if (type == "group_ride_alert" && groupRideId != null && groupRideAlertId != null && groupRideAlertKind != null) {
                announcer.announceFromPush(
                    rideId = groupRideId,
                    eventId = "alert:$groupRideId:$groupRideAlertId",
                    kind = groupRideAlertKind,
                    riderName = data["senderName"],
                    riderCount = null,
                    createdAtMs = sentAtMs,
                )
            } else if (type == "group_ride_update" && groupRideId != null) {
                val rideEventType = data["groupRideEventType"]?.trim()
                if (rideEventType == "ride_started") {
                    val participantCount = data["participantCount"]?.toIntOrNull()
                    if (participantCount != null && participantCount >= 1) {
                        announcer.announceFromPush(
                            rideId = groupRideId,
                            eventId = "ride_started:$groupRideId",
                            kind = "ride_started",
                            riderName = null,
                            riderCount = participantCount,
                            createdAtMs = sentAtMs,
                        )
                    }
                } else if (
                    rideEventType == "ride_ended" ||
                    rideEventType == "ride_cancelled" ||
                    rideEventType == "participant_removed"
                ) {
                    announcer.markRideEnded(groupRideId)
                }
            }
        } catch (_: Exception) {
            // Never let voice announcement errors interrupt FCM handling.
        }
    }

    private fun appendConversationMessage(
        conversationId: String,
        body: String
    ): List<Pair<String, Long>> {
        val prefs = getSharedPreferences(PUSH_STATE_PREFS, Context.MODE_PRIVATE)
        val key = "messages_" + conversationId
        val items = mutableListOf<Pair<String, Long>>()
        try {
            val stored = JSONArray(prefs.getString(key, "[]") ?: "[]")
            for (index in 0 until stored.length()) {
                val item = stored.optJSONObject(index) ?: continue
                val text = item.optString("body")
                val timestamp = item.optLong("time")
                if (text.isNotBlank() && timestamp > System.currentTimeMillis() - NOTIFICATION_HISTORY_TTL_MS) items.add(text to timestamp)
            }
        } catch (_: Exception) {
            // Recover from malformed local notification history by starting a fresh thread.
        }
        items.add(body to System.currentTimeMillis())
        val recent = items.takeLast(MAX_NOTIFICATION_MESSAGES)
        val json = JSONArray()
        recent.forEach { (text, timestamp) ->
            json.put(JSONObject().put("body", text).put("time", timestamp))
        }
        prefs.edit().putString(key, json.toString()).apply()
        return recent
    }

    private fun isAppForeground(): Boolean {
        val manager = getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
        val process = manager.runningAppProcesses?.firstOrNull { it.processName == packageName }
        return process?.importance == ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND
    }

    private fun notificationId(key: String): Int = key.hashCode() and 0x7fffffff

    private fun ensureChannel(channelId: String) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (manager.getNotificationChannel(channelId) != null) return
        when (channelId) {
            CHANNEL_GROUP_RIDE_SOS -> manager.createNotificationChannel(
                NotificationChannel(
                    CHANNEL_GROUP_RIDE_SOS,
                    "Group Ride SOS Emergencies",
                    NotificationManager.IMPORTANCE_HIGH
                ).apply {
                    description = "Urgent SOS emergency alerts from active Group Ride participants"
                    enableVibration(true)
                    vibrationPattern = longArrayOf(0, 500, 200, 500, 200, 700)
                    setBypassDnd(true)
                    lockscreenVisibility = android.app.Notification.VISIBILITY_PUBLIC
                }
            )
            CHANNEL_GROUP_RIDE_ALERTS -> manager.createNotificationChannel(
                NotificationChannel(
                    CHANNEL_GROUP_RIDE_ALERTS,
                    "Group Ride Alerts",
                    NotificationManager.IMPORTANCE_HIGH
                ).apply {
                    description = "Fuel stop, break, and help alerts from active Group Ride participants"
                    enableVibration(true)
                    lockscreenVisibility = android.app.Notification.VISIBILITY_PUBLIC
                }
            )
            else -> manager.createNotificationChannel(
                NotificationChannel(
                    CHANNEL_MESSAGES,
                    "Messages and requests",
                    NotificationManager.IMPORTANCE_HIGH
                ).apply {
                    description = "Chat messages, friend requests, and location requests"
                    lockscreenVisibility = android.app.Notification.VISIBILITY_PUBLIC
                }
            )
        }
    }

    companion object {
        const val PUSH_STATE_PREFS = "wayline_push_state"
        const val ACTIVE_CONVERSATION_KEY = "active_conversation_id"
        const val CHANNEL_MESSAGES = "wayline_messages"
        const val CHANNEL_GROUP_RIDE_ALERTS = "wayline_group_ride_alerts"
        const val CHANNEL_GROUP_RIDE_SOS = "wayline_group_ride_sos"
        private const val MAX_NOTIFICATION_MESSAGES = 8
        private const val NOTIFICATION_HISTORY_TTL_MS = 24 * 60 * 60 * 1000L
    }
}
