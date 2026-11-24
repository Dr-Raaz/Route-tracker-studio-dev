package com.wayline.gps.tracking.db

import androidx.room.ColumnInfo
import androidx.room.Entity
import androidx.room.Index
import androidx.room.PrimaryKey

@Entity(
    tableName = "tracking_sessions",
    indices = [
        Index(value = ["status"]),
        Index(value = ["started_at"])
    ]
)
data class TrackingSessionEntity(
    @PrimaryKey
    @ColumnInfo(name = "id")
    val id: String,
    @ColumnInfo(name = "name")
    val name: String,
    @ColumnInfo(name = "status")
    val status: TrackingSessionStatus,
    @ColumnInfo(name = "source")
    val source: TrackingSessionSource,
    @ColumnInfo(name = "provider_kind")
    val providerKind: String,
    @ColumnInfo(name = "created_at")
    val createdAt: Long,
    @ColumnInfo(name = "started_at")
    val startedAt: Long,
    @ColumnInfo(name = "ended_at")
    val endedAt: Long? = null,
    @ColumnInfo(name = "updated_at")
    val updatedAt: Long = createdAt,
    @ColumnInfo(name = "duration_ms")
    val durationMs: Long = 0L,
    @ColumnInfo(name = "distance_meters")
    val distanceMeters: Double = 0.0,
    @ColumnInfo(name = "average_speed_mps")
    val averageSpeedMps: Double? = null,
    @ColumnInfo(name = "max_speed_mps")
    val maxSpeedMps: Double? = null,
    @ColumnInfo(name = "sample_count")
    val sampleCount: Int = 0,
    @ColumnInfo(name = "filtered_point_count")
    val filteredPointCount: Int = 0,
    @ColumnInfo(name = "start_latitude")
    val startLatitude: Double? = null,
    @ColumnInfo(name = "start_longitude")
    val startLongitude: Double? = null,
    @ColumnInfo(name = "end_latitude")
    val endLatitude: Double? = null,
    @ColumnInfo(name = "end_longitude")
    val endLongitude: Double? = null,
    @ColumnInfo(name = "start_label")
    val startLabel: String? = null,
    @ColumnInfo(name = "end_label")
    val endLabel: String? = null,
    @ColumnInfo(name = "preview_coordinates_json")
    val previewCoordinatesJson: String = "[]",
    @ColumnInfo(name = "sample_revision")
    val sampleRevision: Int = 0,
    @ColumnInfo(name = "statistics_version")
    val statisticsVersion: Int = 1,
    @ColumnInfo(name = "finalization_token")
    val finalizationToken: String? = null,
    @ColumnInfo(name = "checkpoint_capture_at")
    val checkpointCaptureAt: Long? = null,
    @ColumnInfo(name = "finalization_boundary")
    val finalizationBoundary: Long? = null
)
