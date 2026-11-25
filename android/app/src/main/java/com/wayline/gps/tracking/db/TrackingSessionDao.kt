package com.wayline.gps.tracking.db

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query
import androidx.room.Transaction
import androidx.room.Update

@Dao
interface TrackingSessionDao {

    @Insert(onConflict = OnConflictStrategy.ABORT)
    suspend fun insertSession(session: TrackingSessionEntity)

    @Update
    suspend fun updateSession(session: TrackingSessionEntity): Int

    @Query(
        """
        UPDATE tracking_sessions
        SET status = :status,
            ended_at = :endedAt,
            finalization_token = :finalizationToken,
            finalization_boundary = :finalizationBoundary,
            updated_at = :updatedAt
        WHERE id = :sessionId
        """
    )
    suspend fun updateSessionStatus(
        sessionId: String,
        status: TrackingSessionStatus,
        endedAt: Long?,
        finalizationToken: String?,
        finalizationBoundary: Long?,
        updatedAt: Long
    ): Int

    @Query(
        """
        UPDATE tracking_sessions
        SET status = :status,
            ended_at = :endedAt,
            duration_ms = :durationMs,
            updated_at = :updatedAt
        WHERE id = :sessionId
        """
    )
    suspend fun finalizeSession(
        sessionId: String,
        status: TrackingSessionStatus,
        endedAt: Long,
        durationMs: Long,
        updatedAt: Long
    ): Int

    @Query(
        """
        UPDATE tracking_sessions
        SET name = :name,
            updated_at = :updatedAt
        WHERE id = :sessionId
        """
    )
    suspend fun updateSessionName(
        sessionId: String,
        name: String,
        updatedAt: Long
    ): Int

    @Query(
        """
        UPDATE tracking_sessions
        SET sample_count = :sampleCount,
            sample_revision = :sampleRevision,
            checkpoint_capture_at = :checkpointCaptureAt,
            updated_at = :updatedAt,
            start_latitude = COALESCE(:startLatitude, start_latitude),
            start_longitude = COALESCE(:startLongitude, start_longitude),
            end_latitude = COALESCE(:endLatitude, end_latitude),
            end_longitude = COALESCE(:endLongitude, end_longitude)
        WHERE id = :sessionId
        """
    )
    suspend fun updateSampleCheckpoint(
        sessionId: String,
        sampleCount: Int,
        sampleRevision: Int,
        checkpointCaptureAt: Long?,
        updatedAt: Long,
        startLatitude: Double?,
        startLongitude: Double?,
        endLatitude: Double?,
        endLongitude: Double?
    ): Int

    @Query("SELECT * FROM tracking_sessions WHERE id = :sessionId LIMIT 1")
    suspend fun getSessionById(sessionId: String): TrackingSessionEntity?

    @Query("SELECT * FROM tracking_sessions WHERE status IN (:statuses) ORDER BY started_at DESC")
    suspend fun getSessionsByStatuses(statuses: List<TrackingSessionStatus>): List<TrackingSessionEntity>

    @Query("SELECT * FROM tracking_sessions ORDER BY started_at DESC")
    suspend fun getAllSessions(): List<TrackingSessionEntity>

    @Transaction
    @Query("SELECT * FROM tracking_sessions WHERE id = :sessionId LIMIT 1")
    suspend fun getSessionWithSamples(sessionId: String): TrackingSessionWithSamples?

    @Query("DELETE FROM tracking_sessions WHERE id = :sessionId")
    suspend fun deleteSessionById(sessionId: String): Int
}
