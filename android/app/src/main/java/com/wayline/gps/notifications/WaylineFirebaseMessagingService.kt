package com.wayline.gps.notifications

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import com.wayline.gps.MainActivity
import com.wayline.gps.R

class WaylineFirebaseMessagingService : FirebaseMessagingService() {
    override fun onNewToken(token: String) {
        // The authenticated web layer reads the current token on every app launch
        // and upserts it for the active Supabase user. Never persist user identity here.
    }

    override fun onMessageReceived(message: RemoteMessage) {
        // FCM displays notification payloads automatically while the app is backgrounded.
        // Render data-only messages while the app is in the foreground.
        // Data-only FCM lets this service enforce lock-screen privacy consistently.
        val title = message.data["title"] ?: "Wayline GPS"
        val body = message.data["body"] ?: "You have a new notification."
        val type = message.data["type"] ?: "general"
        val channelId = "wayline_messages"
        ensureChannel(channelId)

        val intent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
            putExtra("wayline_notification_type", type)
            message.data["conversationId"]?.let { putExtra("wayline_conversation_id", it) }
            message.data["sessionId"]?.let { putExtra("wayline_location_session_id", it) }
        }
        val pendingIntent = PendingIntent.getActivity(
            this,
            (message.messageId ?: System.currentTimeMillis().toString()).hashCode(),
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val notification = NotificationCompat.Builder(this, channelId)
            .setSmallIcon(R.drawable.ic_stat_wayline)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(
                NotificationCompat.Builder(this, channelId)
                    .setSmallIcon(R.drawable.ic_stat_wayline)
                    .setContentTitle("Wayline GPS")
                    .setContentText("New notification — unlock to view.")
                    .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                    .build()
            )
            .setAutoCancel(true)
            .setContentIntent(pendingIntent)
            .build()

        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
            checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) ==
            android.content.pm.PackageManager.PERMISSION_GRANTED
        ) {
            NotificationManagerCompat.from(this).notify(
                (message.messageId ?: System.currentTimeMillis().toString()).hashCode(),
                notification
            )
        }
    }

    private fun ensureChannel(channelId: String) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (manager.getNotificationChannel(channelId) == null) {
            manager.createNotificationChannel(
                NotificationChannel(
                    channelId,
                    "Messages and requests",
                    NotificationManager.IMPORTANCE_HIGH
                ).apply { description = "Chat messages, friend requests, and location requests" }
            )
        }
    }
}
