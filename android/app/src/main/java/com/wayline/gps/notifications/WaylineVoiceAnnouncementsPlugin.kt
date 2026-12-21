package com.wayline.gps.notifications

import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.util.concurrent.atomic.AtomicBoolean

@CapacitorPlugin(name = "WaylineVoiceAnnouncements")
class WaylineVoiceAnnouncementsPlugin : Plugin() {

    private val announcer: GroupRideVoiceAnnouncer
        get() = GroupRideVoiceAnnouncer.getInstance(context.applicationContext)

    @PluginMethod
    fun speak(call: PluginCall) {
        val utteranceId = call.getString("utteranceId") ?: ""
        val rideId = call.getString("rideId") ?: ""
        val eventId = call.getString("eventId") ?: ""
        val kind = call.getString("kind") ?: ""
        val text = call.getString("text") ?: ""
        val priority = call.getInt("priority") ?: 1
        val interrupt = call.getBoolean("interrupt") ?: false
        val createdAtMs = call.getLong("createdAtMs") ?: System.currentTimeMillis()

        val resolved = AtomicBoolean(false)
        announcer.speakFromBridge(
            utteranceId = utteranceId,
            rideId = rideId,
            eventId = eventId,
            kind = kind,
            text = text,
            priority = priority,
            interrupt = interrupt,
            createdAtMs = createdAtMs,
        ) { spoken, reason ->
            if (resolved.compareAndSet(false, true)) {
                val payload = JSObject().put("spoken", spoken)
                if (reason != null) {
                    payload.put("reason", reason)
                }
                call.resolve(payload)
            }
        }
    }

    @PluginMethod
    fun stop(call: PluginCall) {
        announcer.stop()
        call.resolve()
    }

    @PluginMethod
    fun updateSettings(call: PluginCall) {
        val enabled = call.getBoolean("enabled") ?: false
        val alertsEnabled = call.getBoolean("alertsEnabled") ?: true
        val statusEnabled = call.getBoolean("statusEnabled") ?: true
        announcer.updateSettings(enabled, alertsEnabled, statusEnabled)
        call.resolve()
    }

    @PluginMethod
    fun markEventAnnounced(call: PluginCall) {
        val eventId = call.getString("eventId") ?: ""
        val timestampMs = call.getLong("timestampMs") ?: System.currentTimeMillis()
        if (eventId.isNotBlank()) {
            announcer.markEventAnnounced(eventId, timestampMs)
        }
        call.resolve()
    }

    @PluginMethod
    fun clearRide(call: PluginCall) {
        val rideId = call.getString("rideId") ?: ""
        if (rideId.isNotBlank()) {
            announcer.clearRide(rideId)
        }
        call.resolve()
    }

    @PluginMethod
    fun getStatus(call: PluginCall) {
        val status = announcer.getStatus()
        call.resolve(
            JSObject()
                .put("ready", status.ready)
                .put("initializing", status.initializing)
                .put("unavailableReason", status.unavailableReason)
        )
    }
}
