package com.wayline.gps.tracking.db

import androidx.room.ColumnInfo
import androidx.room.Entity
import androidx.room.Index
import androidx.room.PrimaryKey

@Entity(
    tableName = "group_ride_records",
    indices = [
        Index(value = ["status"]),
        Index(value = ["started_at"]),
        Index(value = ["updated_at"]),
        Index(value = ["ride_id"]),
        Index(value = ["participant_user_id"]),
        Index(value = ["ride_id", "participant_user_id"]),
        Index(value = ["tracking_session_id"], unique = true)
    ]
)
data class GroupRideRecordEntity(
    @PrimaryKey
    @ColumnInfo(name = "local_record_id")
    val localRecordId: String,
    @ColumnInfo(name = "ride_id")
    val rideId: String,
    @ColumnInfo(name = "participant_user_id")
    val participantUserId: String? = null,
    @ColumnInfo(name = "tracking_session_id")
    val trackingSessionId: String,
    @ColumnInfo(name = "name")
    val name: String,
    @ColumnInfo(name = "group_username")
    val groupUsername: String? = null,
    @ColumnInfo(name = "destination")
    val destination: String? = null,
    @ColumnInfo(name = "transport_category")
    val transportCategory: String = "car",
    @ColumnInfo(name = "role")
    val role: String = "rider",
    @ColumnInfo(name = "status")
    val status: String = GroupRideLocalStatus.RECORDING.wireValue,
    @ColumnInfo(name = "participant_count")
    val participantCount: Int = 1,
    @ColumnInfo(name = "participant_names_json")
    val participantNamesJson: String = "[]",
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
    @ColumnInfo(name = "start_latitude")
    val startLatitude: Double? = null,
    @ColumnInfo(name = "start_longitude")
    val startLongitude: Double? = null,
    @ColumnInfo(name = "end_latitude")
    val endLatitude: Double? = null,
    @ColumnInfo(name = "end_longitude")
    val endLongitude: Double? = null,
    @ColumnInfo(name = "preview_coordinates_json")
    val previewCoordinatesJson: String = "[]",
    @ColumnInfo(name = "checkpoint_capture_at")
    val checkpointCaptureAt: Long? = null
)
