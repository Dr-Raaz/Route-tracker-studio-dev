package com.wayline.gps.tracking.db

import androidx.room.TypeConverter

class TrackingTypeConverters {

    @TypeConverter
    fun fromSessionStatus(status: TrackingSessionStatus): String = status.wireValue

    @TypeConverter
    fun toSessionStatus(value: String): TrackingSessionStatus =
        TrackingSessionStatus.fromWireValue(value)

    @TypeConverter
    fun fromSessionSource(source: TrackingSessionSource): String = source.wireValue

    @TypeConverter
    fun toSessionSource(value: String): TrackingSessionSource =
        TrackingSessionSource.fromWireValue(value)
}
