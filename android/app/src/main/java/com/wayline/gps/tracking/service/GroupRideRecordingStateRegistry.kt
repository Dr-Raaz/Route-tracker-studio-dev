package com.wayline.gps.tracking.service

import java.util.concurrent.atomic.AtomicReference

/**
 * Lightweight, pure-JVM snapshot of the active Group Ride local GPS recording state.
 * Completely isolated from solo [TrackingServiceStateRegistry] and chat/family live-share state.
 */
data class GroupRideRecordingStatusSnapshot(
    val activeRideId: String? = null,
    val activeLocalRecordId: String? = null,
    val activeParticipantUserId: String? = null,
    val activeTrackingSessionId: String? = null,
    val phase: String = PHASE_IDLE,
    val sampleCount: Int = 0,
    val lastSampleTimestampMs: Long? = null,
    val isLocationAvailable: Boolean = true,
    val locationServicesEnabled: Boolean = true,
    val lastError: String? = null
) {
    fun toWireMap(): Map<String, Any?> = linkedMapOf(
        "activeRideId" to activeRideId,
        "activeLocalRecordId" to activeLocalRecordId,
        "activeParticipantUserId" to activeParticipantUserId,
        "activeTrackingSessionId" to activeTrackingSessionId,
        "phase" to phase,
        "sampleCount" to sampleCount,
        "lastSampleTimestampMs" to lastSampleTimestampMs,
        "isLocationAvailable" to isLocationAvailable,
        "locationServicesEnabled" to locationServicesEnabled,
        "lastError" to lastError
    )

    companion object {
        const val PHASE_IDLE = "idle"
        const val PHASE_ACQUIRING = "acquiring"
        const val PHASE_ACTIVE = "active"
        const val PHASE_SIGNAL_UNAVAILABLE = "signal_unavailable"
        const val PHASE_PERMISSION_MISSING = "permission_missing"
        const val PHASE_LOCATION_DISABLED = "location_disabled"
        const val PHASE_STOPPED = "stopped"
        const val PHASE_ERROR = "error"
    }
}

class GroupRideRecordingStateRegistry {
    private val snapshotRef = AtomicReference(GroupRideRecordingStatusSnapshot())

    fun current(): GroupRideRecordingStatusSnapshot = snapshotRef.get()

    fun update(
        transform: (GroupRideRecordingStatusSnapshot) -> GroupRideRecordingStatusSnapshot
    ): GroupRideRecordingStatusSnapshot {
        return snapshotRef.updateAndGet(transform)
    }

    fun resetForTesting() {
        snapshotRef.set(GroupRideRecordingStatusSnapshot())
    }

    companion object {
        val shared: GroupRideRecordingStateRegistry = GroupRideRecordingStateRegistry()
    }
}
