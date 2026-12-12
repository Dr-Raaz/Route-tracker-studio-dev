package com.wayline.gps.tracking.service

import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow

data class LiveShareStatusSnapshot(
    val gpsStage: String = GPS_STAGE_IDLE,
    val gpsError: String? = null,
    val locationAvailable: Boolean = true,
    val locationServicesEnabled: Boolean = true,
    val locationPrecision: String = PRECISION_NONE,
    val chatSessionCount: Int = 0,
    val chatPublishStage: String = PUBLISH_STAGE_IDLE,
    val chatLastPublishedAt: String? = null,
    val chatError: String? = null,
    val chatStoppedByUser: Boolean = false,
    val chatStoppedSessionIds: List<String> = emptyList(),
    val familyEnabled: Boolean = false,
    val familyPublishStage: String = PUBLISH_STAGE_IDLE,
    val familyLastPublishedAt: String? = null,
    val familyError: String? = null
) {
    fun toWireMap(): Map<String, Any?> = linkedMapOf(
        "gpsStage" to gpsStage,
        "gpsError" to gpsError,
        "locationAvailable" to locationAvailable,
        "locationServicesEnabled" to locationServicesEnabled,
        "locationPrecision" to locationPrecision,
        "chatSessionCount" to chatSessionCount,
        "chatPublishStage" to chatPublishStage,
        "chatLastPublishedAt" to chatLastPublishedAt,
        "chatError" to chatError,
        "chatStoppedByUser" to chatStoppedByUser,
        "chatStoppedSessionIds" to chatStoppedSessionIds,
        "familyEnabled" to familyEnabled,
        "familyPublishStage" to familyPublishStage,
        "familyLastPublishedAt" to familyLastPublishedAt,
        "familyError" to familyError
    )

    companion object {
        const val GPS_STAGE_IDLE = "idle"
        const val GPS_STAGE_ACQUIRING = "acquiring"
        const val GPS_STAGE_ACTIVE = "active"
        const val GPS_STAGE_PERMISSION_DENIED = "permission_denied"
        const val GPS_STAGE_LOCATION_SERVICES_DISABLED = "location_services_disabled"
        const val GPS_STAGE_SIGNAL_UNAVAILABLE = "signal_unavailable"

        const val PRECISION_FINE = "fine"
        const val PRECISION_COARSE = "coarse"
        const val PRECISION_NONE = "none"

        const val PUBLISH_STAGE_IDLE = "idle"
        const val PUBLISH_STAGE_WAITING_FOR_GPS = "waiting_for_gps"
        const val PUBLISH_STAGE_PUBLISHING = "publishing"
        const val PUBLISH_STAGE_SUCCEEDED = "succeeded"
        const val PUBLISH_STAGE_FAILED = "failed"
    }
}

data class LiveShareRotatedCredentials(
    val accessToken: String,
    val refreshToken: String
) {
    fun toWireMap(): Map<String, Any?> = linkedMapOf(
        "accessToken" to accessToken,
        "refreshToken" to refreshToken
    )
}

/**
 * Shared thread-safe observable registry for native Chat and Family live-location publishing status
 * and rotated Supabase tokens so [WaylineTrackingPlugin] forwards real stages to the WebView.
 */
object NativeLiveShareStatusRegistry {
    private val lock = Any()
    private val _status = MutableStateFlow(LiveShareStatusSnapshot())
    val status: StateFlow<LiveShareStatusSnapshot> = _status.asStateFlow()

    private val _rotatedCredentials = MutableSharedFlow<LiveShareRotatedCredentials>(
        extraBufferCapacity = 8
    )
    val rotatedCredentials: SharedFlow<LiveShareRotatedCredentials> = _rotatedCredentials.asSharedFlow()

    fun current(): LiveShareStatusSnapshot = _status.value

    fun update(transform: (LiveShareStatusSnapshot) -> LiveShareStatusSnapshot) {
        synchronized(lock) {
            _status.value = transform(_status.value)
        }
    }

    fun emitRotatedCredentials(accessToken: String, refreshToken: String) {
        _rotatedCredentials.tryEmit(LiveShareRotatedCredentials(accessToken, refreshToken))
    }

    fun resetForTesting() {
        synchronized(lock) {
            _status.value = LiveShareStatusSnapshot()
        }
    }
}
