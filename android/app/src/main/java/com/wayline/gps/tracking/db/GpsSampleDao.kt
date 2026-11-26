package com.wayline.gps.tracking.db

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query

@Dao
interface GpsSampleDao {

    @Insert(onConflict = OnConflictStrategy.IGNORE)
    suspend fun insertSample(sample: GpsSampleEntity): Long

    @Insert(onConflict = OnConflictStrategy.IGNORE)
    suspend fun insertSamples(samples: List<GpsSampleEntity>): List<Long>

    @Query(
        """
        SELECT * FROM gps_samples
        WHERE session_id = :sessionId
        ORDER BY timestamp ASC,
                 CASE WHEN ordinal IS NULL THEN 1 ELSE 0 END ASC,
                 ordinal ASC,
                 id ASC
        """
    )
    suspend fun getSamplesForSessionChronological(sessionId: String): List<GpsSampleEntity>

    @Query(
        """
        SELECT * FROM gps_samples
        WHERE session_id = :sessionId AND id > :afterSampleId
        ORDER BY timestamp ASC,
                 CASE WHEN ordinal IS NULL THEN 1 ELSE 0 END ASC,
                 ordinal ASC,
                 id ASC
        """
    )
    suspend fun getSamplesForSessionAfterId(
        sessionId: String,
        afterSampleId: Long
    ): List<GpsSampleEntity>

    @Query(
        """
        SELECT * FROM gps_samples
        WHERE session_id = :sessionId AND id > :afterSampleId
        ORDER BY id ASC
        LIMIT :limit
        """
    )
    suspend fun getSamplesForSessionPageAfterId(
        sessionId: String,
        afterSampleId: Long,
        limit: Int
    ): List<GpsSampleEntity>

    @Query(
        """
        SELECT * FROM gps_samples
        WHERE session_id = :sessionId
          AND timestamp BETWEEN :fromTimestampMs AND :toTimestampMs
        ORDER BY timestamp ASC,
                 CASE WHEN ordinal IS NULL THEN 1 ELSE 0 END ASC,
                 ordinal ASC,
                 id ASC
        """
    )
    suspend fun getSamplesForSessionInTimeRange(
        sessionId: String,
        fromTimestampMs: Long,
        toTimestampMs: Long
    ): List<GpsSampleEntity>

    @Query("SELECT COUNT(*) FROM gps_samples WHERE session_id = :sessionId")
    suspend fun getSampleCountForSession(sessionId: String): Int

    @Query("SELECT MAX(ordinal) FROM gps_samples WHERE session_id = :sessionId")
    suspend fun getMaxOrdinalForSession(sessionId: String): Int?

    @Query(
        """
        SELECT * FROM gps_samples
        WHERE session_id = :sessionId
        ORDER BY timestamp ASC,
                 CASE WHEN ordinal IS NULL THEN 1 ELSE 0 END ASC,
                 ordinal ASC,
                 id ASC
        LIMIT 1
        """
    )
    suspend fun getEarliestSampleForSession(sessionId: String): GpsSampleEntity?

    @Query(
        """
        SELECT * FROM gps_samples
        WHERE session_id = :sessionId
        ORDER BY timestamp DESC,
                 CASE WHEN ordinal IS NULL THEN 1 ELSE 0 END ASC,
                 ordinal DESC,
                 id DESC
        LIMIT 1
        """
    )
    suspend fun getLatestSampleForSession(sessionId: String): GpsSampleEntity?

    @Query("SELECT * FROM gps_samples WHERE sample_key = :sampleKey LIMIT 1")
    suspend fun getSampleByKey(sampleKey: String): GpsSampleEntity?

    @Query("DELETE FROM gps_samples WHERE session_id = :sessionId")
    suspend fun deleteSamplesForSession(sessionId: String): Int
}
