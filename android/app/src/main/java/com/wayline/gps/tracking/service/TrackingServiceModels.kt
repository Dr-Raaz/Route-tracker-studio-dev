package com.wayline.gps.tracking.service

import com.wayline.gps.tracking.db.TrackingSession
import com.wayline.gps.tracking.db.TrackingSessionSource
import com.wayline.gps.tracking.location.LocationEngineConfig

data class TrackingStartRequest(
    val sessionId: String,
    val sessionName: String = DEFAULT_SESSION_NAME,
    val source: TrackingSessionSource = TrackingSessionSource.GPS,
    val locationConfig: LocationEngineConfig = LocationEngineConfig(),
    val createdAtMs: Long? = null
) {
    fun validate(): TrackingStartRequest {
        val trimmedId = sessionId.trim()
        require(trimmedId.isNotEmpty()) {
            "Tracking sessionId must not be blank."
        }
        val trimmedName = sessionName.trim()
        require(trimmedName.isNotEmpty()) {
            "Tracking sessionName must not be blank."
        }
        locationConfig.validate()
        return copy(sessionId = trimmedId, sessionName = trimmedName)
    }

    companion object {
        const val DEFAULT_SESSION_NAME = "Wayline Track"
    }
}

enum class TrackingServicePhase {
    IDLE,
    STARTING,
    RECORDING,
    STOPPING,
    ERROR
}

sealed class TrackingServiceError {
    abstract val message: String
    open val cause: Throwable? = null

    data class PermissionMissing(
        override val message: String,
        override val cause: Throwable? = null
    ) : TrackingServiceError()

    data class ForegroundStartNotAllowed(
        override val message: String,
        override val cause: Throwable? = null
    ) : TrackingServiceError()

    data class InvalidStartRequest(
        override val message: String,
        override val cause: Throwable? = null
    ) : TrackingServiceError()

    data class SessionConflict(
        override val message: String,
        override val cause: Throwable? = null
    ) : TrackingServiceError()

    data class LocationEngineFailure(
        override val message: String,
        override val cause: Throwable? = null
    ) : TrackingServiceError()

    data class PersistenceFailure(
        override val message: String,
        override val cause: Throwable? = null
    ) : TrackingServiceError()
}

data class TrackingServiceSnapshotState(
    val phase: TrackingServicePhase = TrackingServicePhase.IDLE,
    val activeSessionId: String? = null,
    val sampleCount: Int = 0,
    val lastSampleTimestampMs: Long? = null,
    val isLocationAvailable: Boolean = true,
    val lastError: TrackingServiceError? = null
)

sealed class SessionStartOutcome {
    data class Started(
        val session: TrackingSession,
        val resumedExisting: Boolean
    ) : SessionStartOutcome()

    data class AlreadyActiveSameSession(
        val sessionId: String
    ) : SessionStartOutcome()

    data class AlreadyActiveDifferentSession(
        val activeSessionId: String
    ) : SessionStartOutcome()

    data class InvalidRequest(
        val error: TrackingServiceError.InvalidStartRequest
    ) : SessionStartOutcome()

    data class Cancelled(
        val reason: String
    ) : SessionStartOutcome()

    data class Failed(
        val error: TrackingServiceError
    ) : SessionStartOutcome()
}

sealed class SessionStopOutcome {
    data class Stopped(
        val session: TrackingSession?
    ) : SessionStopOutcome()

    data object NotRunning : SessionStopOutcome()
}

sealed class ServiceStartOutcome {
    data class Dispatched(
        val request: TrackingStartRequest
    ) : ServiceStartOutcome()

    data class PermissionMissing(
        val error: TrackingServiceError.PermissionMissing
    ) : ServiceStartOutcome()

    data class BackgroundStartRestricted(
        val error: TrackingServiceError.ForegroundStartNotAllowed
    ) : ServiceStartOutcome()

    data class InvalidRequest(
        val error: TrackingServiceError.InvalidStartRequest
    ) : ServiceStartOutcome()

    data class AlreadyActive(
        val activeSessionId: String
    ) : ServiceStartOutcome()

    data class Failed(
        val error: TrackingServiceError
    ) : ServiceStartOutcome()
}

sealed class ServiceStopOutcome {
    data object Dispatched : ServiceStopOutcome()
    data object ServiceNotRunning : ServiceStopOutcome()
    data class Failed(
        val error: TrackingServiceError
    ) : ServiceStopOutcome()
}
