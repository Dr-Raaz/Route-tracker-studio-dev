package com.wayline.gps.notifications

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.content.ContextCompat
import com.getcapacitor.JSObject
import com.getcapacitor.annotation.PermissionCallback
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.google.firebase.messaging.FirebaseMessaging
import android.content.Intent

@CapacitorPlugin(
    name = "WaylinePush",
    permissions = [
        Permission(strings = [Manifest.permission.POST_NOTIFICATIONS], alias = "notifications")
    ]
)
class WaylinePushPlugin : Plugin() {
    override fun load() {
        super.load()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            if (manager.getNotificationChannel(WaylineFirebaseMessagingService.CHANNEL_MESSAGES) == null) {
                manager.createNotificationChannel(
                    NotificationChannel(
                        WaylineFirebaseMessagingService.CHANNEL_MESSAGES,
                        "Messages and requests",
                        NotificationManager.IMPORTANCE_HIGH
                    ).apply {
                        description = "Chat messages, friend requests, and location requests"
                    }
                )
            }
            if (manager.getNotificationChannel(WaylineFirebaseMessagingService.CHANNEL_GROUP_RIDE_ALERTS) == null) {
                manager.createNotificationChannel(
                    NotificationChannel(
                        WaylineFirebaseMessagingService.CHANNEL_GROUP_RIDE_ALERTS,
                        "Group Ride Alerts",
                        NotificationManager.IMPORTANCE_HIGH
                    ).apply {
                        description = "Fuel stop, break, and help alerts from active Group Ride participants"
                        enableVibration(true)
                        lockscreenVisibility = android.app.Notification.VISIBILITY_PUBLIC
                    }
                )
            }
            if (manager.getNotificationChannel(WaylineFirebaseMessagingService.CHANNEL_GROUP_RIDE_SOS) == null) {
                manager.createNotificationChannel(
                    NotificationChannel(
                        WaylineFirebaseMessagingService.CHANNEL_GROUP_RIDE_SOS,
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
            }
        }
    }

    @PluginMethod
    fun requestPermission(call: PluginCall) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            call.resolve(JSObject().put("granted", true))
            return
        }
        if (ContextCompat.checkSelfPermission(
                context,
                Manifest.permission.POST_NOTIFICATIONS
            ) == PackageManager.PERMISSION_GRANTED
        ) {
            call.resolve(JSObject().put("granted", true))
            return
        }
        requestPermissionForAlias("notifications", call, "permissionCallback")
    }

    @PermissionCallback
    private fun permissionCallback(call: PluginCall) {
        val granted = Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
            getPermissionState("notifications") == com.getcapacitor.PermissionState.GRANTED
        call.resolve(JSObject().put("granted", granted))
    }

    @PluginMethod
    fun setActiveConversation(call: PluginCall) {
        val conversationId = call.getString("conversationId")?.trim()?.takeIf { it.isNotEmpty() }
        val preferences = context.getSharedPreferences(
            WaylineFirebaseMessagingService.PUSH_STATE_PREFS,
            Context.MODE_PRIVATE
        )
        preferences.edit().apply {
            if (conversationId == null) {
                remove(WaylineFirebaseMessagingService.ACTIVE_CONVERSATION_KEY)
            } else {
                putString(WaylineFirebaseMessagingService.ACTIVE_CONVERSATION_KEY, conversationId)
                // A notification opened by the user has now been consumed; the next
                // message should start a fresh preview rather than repeat old content.
                remove("messages_" + conversationId)
            }
        }.apply()

        if (conversationId != null) {
            androidx.core.app.NotificationManagerCompat.from(context)
                .cancel(conversationId.hashCode() and 0x7fffffff)
        }
        call.resolve()
    }

    override fun handleOnNewIntent(intent: Intent) {
        super.handleOnNewIntent(intent)
        val payload = notificationPayload(intent) ?: return
        notifyListeners("notificationTap", payload, true)
    }

    @PluginMethod
    fun getLaunchNotification(call: PluginCall) {
        val intent = activity.intent
        val payload = intent?.let { notificationPayload(it) } ?: JSObject()
        call.resolve(payload)
    }

    private fun notificationPayload(intent: Intent): JSObject? {
        val extras = intent.extras ?: return null
        val result = JSObject()
        extras.getString("wayline_notification_type")?.let { result.put("type", it) }
        extras.getString("wayline_conversation_id")?.let { result.put("conversationId", it) }
        extras.getString("wayline_location_session_id")?.let { result.put("sessionId", it) }
        extras.getString("wayline_group_ride_id")?.let { result.put("groupRideId", it) }
        extras.getString("wayline_group_ride_alert_id")?.let { result.put("groupRideAlertId", it) }
        extras.getString("wayline_group_ride_alert_kind")?.let { result.put("groupRideAlertKind", it) }
        if (!result.has("type")) return null

        intent.removeExtra("wayline_notification_type")
        intent.removeExtra("wayline_conversation_id")
        intent.removeExtra("wayline_location_session_id")
        intent.removeExtra("wayline_group_ride_id")
        intent.removeExtra("wayline_group_ride_alert_id")
        intent.removeExtra("wayline_group_ride_alert_kind")
        return result
    }

    @PluginMethod
    fun getToken(call: PluginCall) {
        FirebaseMessaging.getInstance().token
            .addOnSuccessListener { token ->
                call.resolve(JSObject().put("token", token))
            }
            .addOnFailureListener { error ->
                call.reject("Unable to retrieve Firebase messaging token", error)
            }
    }
}
