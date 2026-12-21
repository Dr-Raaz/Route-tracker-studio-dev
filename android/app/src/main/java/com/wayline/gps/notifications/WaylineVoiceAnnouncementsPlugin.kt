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
        val createdAtMs = extractEpochMs(call, "createdAtMs")

        if (createdAtMs == null) {
            call.resolve(
                JSObject()
                    .put("spoken", false)
                    .put("reason", "invalid_timestamp")
            )
            return
        }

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
        val timestampMs = extractEpochMs(call, "timestampMs")
        if (eventId.isNotBlank() && timestampMs != null) {
            announcer.markEventAnnounced(eventId, timestampMs)
        }
        call.resolve()
    }

    @PluginMethod
    fun cancelRideSpeech(call: PluginCall) {
        val rideId = call.getString("rideId") ?: ""
        if (rideId.isNotBlank()) {
            announcer.cancelRideSpeech(rideId)
        }
        call.resolve()
    }

    @PluginMethod
    fun markRideEnded(call: PluginCall) {
        val rideId = call.getString("rideId") ?: ""
        if (rideId.isNotBlank()) {
            announcer.markRideEnded(rideId)
        }
        call.resolve()
    }

    @PluginMethod
    fun cancelEvent(call: PluginCall) {
        val eventId = call.getString("eventId") ?: ""
        if (eventId.isNotBlank()) {
            announcer.cancelEvent(eventId)
        }
        call.resolve()
    }

    @PluginMethod
    fun clearForSignOut(call: PluginCall) {
        announcer.clearForSignOut()
        call.resolve()
    }

    @PluginMethod
    fun clearRide(call: PluginCall) {
        val rideId = call.getString("rideId") ?: ""
        if (rideId.isNotBlank()) {
            announcer.cancelRideSpeech(rideId)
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

    /**
     * Safely parses a JS epoch-millisecond timestamp across Long, Int, and integral Double
     * values delivered by Capacitor JSON bridging. Rejects NaN, Infinity, negative, zero,
     * fractional, and overflowing values instead of silently substituting current time.
     */
    private fun extractEpochMs(call: PluginCall, key: String): Long? {
        val raw = call.data.opt(key) ?: return null
        return when (raw) {
            is Long -> if (raw > 0L) raw else null
            is Int -> if (raw > 0) raw.toLong() else null
            is Double -> {
                if (!raw.isFinite() || raw <= 0.0 || raw % 1.0 != 0.0 || raw > Long.MAX_VALUE.toDouble()) {
                    null
                } else {
                    raw.toLong()
                }
            }
            is Number -> {
                val asDouble = raw.toDouble()
                if (!asDouble.isFinite() || asDouble <= 0.0 || asDouble % 1.0 != 0.0 || asDouble > Long.MAX_VALUE.toDouble()) {
                    null
                } else {
                    asDouble.toLong()
                }
            }
            else -> null
        }
    }
}
