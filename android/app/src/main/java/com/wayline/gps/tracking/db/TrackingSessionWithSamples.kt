package com.wayline.gps.tracking.db

import androidx.room.Embedded
import androidx.room.Relation

data class TrackingSessionWithSamples(
    @Embedded
    val session: TrackingSessionEntity,
    @Relation(
        parentColumn = "id",
        entityColumn = "session_id"
    )
    val samples: List<GpsSampleEntity>
)
