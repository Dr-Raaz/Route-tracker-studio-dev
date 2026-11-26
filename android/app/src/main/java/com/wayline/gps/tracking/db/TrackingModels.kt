package com.wayline.gps.tracking.db

enum class TrackingSessionStatus(val wireValue: String) {
    RECORDING("recording"),
    FINALIZING("finalizing"),
    COMPLETED("completed"),
    INTERRUPTED("interrupted");

    val isUnfinished: Boolean
        get() = this == RECORDING || this == FINALIZING

    companion object {
        fun fromWireValue(value: String): TrackingSessionStatus {
            return entries.firstOrNull { it.wireValue == value }
                ?: throw IllegalArgumentException("Unknown tracking session status: $value")
        }
    }
}

enum class TrackingSessionSource(val wireValue: String) {
    GPS("gps"),
    GPX("gpx"),
    DEV_TEST("dev-test");

    companion object {
        fun fromWireValue(value: String): TrackingSessionSource {
            return entries.firstOrNull { it.wireValue == value }
                ?: throw IllegalArgumentException("Unknown tracking session source: $value")
        }
    }
}

data class GeoCoordinate(
    val latitude: Double,
    val longitude: Double
)

data class TrackingSession(
    val id: String,
    val name: String,
    val status: TrackingSessionStatus,
    val source: TrackingSessionSource,
    val providerKind: String,
    val createdAt: Long,
    val startedAt: Long,
    val endedAt: Long?,
    val updatedAt: Long,
    val durationMs: Long,
    val distanceMeters: Double,
    val averageSpeedMps: Double?,
    val maxSpeedMps: Double?,
    val sampleCount: Int,
    val filteredPointCount: Int,
    val startLocation: GeoCoordinate?,
    val endLocation: GeoCoordinate?,
    val startLabel: String?,
    val endLabel: String?,
    val previewCoordinatesJson: String,
    val sampleRevision: Int,
    val statisticsVersion: Int,
    val finalizationToken: String?,
    val checkpointCaptureAt: Long?,
    val finalizationBoundary: Long?
)

data class NewTrackingSession(
    val id: String,
    val name: String,
    val status: TrackingSessionStatus = TrackingSessionStatus.RECORDING,
    val source: TrackingSessionSource = TrackingSessionSource.GPS,
    val providerKind: String = "capacitor-native",
    val createdAt: Long,
    val startedAt: Long = createdAt,
    val endedAt: Long? = null,
    val updatedAt: Long = createdAt,
    val durationMs: Long = 0L,
    val distanceMeters: Double = 0.0,
    val averageSpeedMps: Double? = null,
    val maxSpeedMps: Double? = null,
    val sampleCount: Int = 0,
    val filteredPointCount: Int = 0,
    val startLocation: GeoCoordinate? = null,
    val endLocation: GeoCoordinate? = null,
    val startLabel: String? = null,
    val endLabel: String? = null,
    val previewCoordinatesJson: String = "[]",
    val sampleRevision: Int = 0,
    val statisticsVersion: Int = 1,
    val finalizationToken: String? = null,
    val checkpointCaptureAt: Long? = null,
    val finalizationBoundary: Long? = null
)

data class TrackingSessionMetadataUpdate(
    val name: String? = null,
    val endedAt: Long? = null,
    val clearEndedAt: Boolean = false,
    val durationMs: Long? = null,
    val distanceMeters: Double? = null,
    val averageSpeedMps: Double? = null,
    val maxSpeedMps: Double? = null,
    val filteredPointCount: Int? = null,
    val startLocation: GeoCoordinate? = null,
    val endLocation: GeoCoordinate? = null,
    val startLabel: String? = null,
    val endLabel: String? = null,
    val previewCoordinatesJson: String? = null,
    val statisticsVersion: Int? = null,
    val finalizationToken: String? = null,
    val clearFinalizationToken: Boolean = false,
    val checkpointCaptureAt: Long? = null,
    val finalizationBoundary: Long? = null,
    val updatedAt: Long? = null
)

data class GpsSampleRecord(
    val id: Long,
    val sessionId: String,
    val ordinal: Int?,
    val sampleKey: String?,
    val latitude: Double,
    val longitude: Double,
    val timestamp: Long,
    val capturedAt: Long,
    val elapsedRealtimeNanos: Long?,
    val accuracyMeters: Double,
    val altitudeMeters: Double?,
    val verticalAccuracyMeters: Double?,
    val speedMps: Double?,
    val speedAccuracyMps: Double?,
    val bearingDegrees: Double?,
    val bearingAccuracyDegrees: Double?,
    val provider: String?,
    val source: String,
    val isMock: Boolean
)

data class NewGpsSample(
    val latitude: Double,
    val longitude: Double,
    val timestamp: Long,
    val capturedAt: Long = timestamp,
    val elapsedRealtimeNanos: Long? = null,
    val accuracyMeters: Double,
    val altitudeMeters: Double? = null,
    val verticalAccuracyMeters: Double? = null,
    val speedMps: Double? = null,
    val speedAccuracyMps: Double? = null,
    val bearingDegrees: Double? = null,
    val bearingAccuracyDegrees: Double? = null,
    val provider: String? = null,
    val source: String = "gps",
    val isMock: Boolean = false,
    val ordinal: Int? = null,
    val sampleKey: String? = null
)

data class TrackingSessionSnapshot(
    val session: TrackingSession,
    val samples: List<GpsSampleRecord>
)

data class BatchSampleInsertResult(
    val insertedSampleIds: List<Long>,
    val insertedCount: Int,
    val skippedCount: Int,
    val totalSessionSampleCount: Int
)

data class GpsSamplePage(
    val sessionId: String,
    val afterSampleId: Long,
    val nextAfterSampleId: Long,
    val hasMore: Boolean,
    val samples: List<GpsSampleRecord>
)

sealed class TrackingStorageException(
    message: String,
    cause: Throwable? = null
) : RuntimeException(message, cause)

class SessionNotFoundException(
    val sessionId: String
) : TrackingStorageException("Tracking session '$sessionId' does not exist.")

class SessionConflictException(
    message: String,
    cause: Throwable? = null
) : TrackingStorageException(message, cause)

class InvalidTrackingDataException(
    message: String
) : TrackingStorageException(message)

class TrackingDatabaseException(
    message: String,
    cause: Throwable? = null
) : TrackingStorageException(message, cause)
