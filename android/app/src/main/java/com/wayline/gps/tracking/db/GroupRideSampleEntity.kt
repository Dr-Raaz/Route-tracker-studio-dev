package com.wayline.gps.tracking.db

import androidx.room.ColumnInfo
import androidx.room.Entity
import androidx.room.ForeignKey
import androidx.room.Index
import androidx.room.PrimaryKey

@Entity(
    tableName = "group_ride_samples",
    foreignKeys = [
        ForeignKey(
            entity = GroupRideRecordEntity::class,
            parentColumns = ["local_record_id"],
            childColumns = ["local_record_id"],
            onDelete = ForeignKey.CASCADE,
            onUpdate = ForeignKey.CASCADE
        )
    ],
    indices = [
        Index(value = ["local_record_id"]),
        Index(value = ["ride_id"]),
        Index(value = ["tracking_session_id"]),
        Index(value = ["timestamp"]),
        Index(value = ["local_record_id", "timestamp"]),
        Index(value = ["ride_id", "timestamp"]),
        Index(value = ["sample_key"], unique = true)
    ]
)
data class GroupRideSampleEntity(
    @PrimaryKey(autoGenerate = true)
    @ColumnInfo(name = "id")
    val id: Long = 0L,
    @ColumnInfo(name = "local_record_id")
    val localRecordId: String,
    @ColumnInfo(name = "ride_id")
    val rideId: String,
    @ColumnInfo(name = "tracking_session_id")
    val trackingSessionId: String,
    @ColumnInfo(name = "ordinal")
    val ordinal: Int? = null,
    @ColumnInfo(name = "sample_key")
    val sampleKey: String? = null,
    @ColumnInfo(name = "latitude")
    val latitude: Double,
    @ColumnInfo(name = "longitude")
    val longitude: Double,
    @ColumnInfo(name = "timestamp")
    val timestamp: Long,
    @ColumnInfo(name = "captured_at")
    val capturedAt: Long,
    @ColumnInfo(name = "elapsed_realtime_nanos")
    val elapsedRealtimeNanos: Long? = null,
    @ColumnInfo(name = "accuracy_meters")
    val accuracyMeters: Double,
    @ColumnInfo(name = "altitude_meters")
    val altitudeMeters: Double? = null,
    @ColumnInfo(name = "vertical_accuracy_meters")
    val verticalAccuracyMeters: Double? = null,
    @ColumnInfo(name = "speed_mps")
    val speedMps: Double? = null,
    @ColumnInfo(name = "speed_accuracy_mps")
    val speedAccuracyMps: Double? = null,
    @ColumnInfo(name = "bearing_degrees")
    val bearingDegrees: Double? = null,
    @ColumnInfo(name = "bearing_accuracy_degrees")
    val bearingAccuracyDegrees: Double? = null,
    @ColumnInfo(name = "provider")
    val provider: String? = null,
    @ColumnInfo(name = "source")
    val source: String = "gps",
    @ColumnInfo(name = "is_mock")
    val isMock: Boolean = false
)
