package com.wayline.gps.tracking.db

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query
import androidx.room.Update

@Dao
interface GroupRideRecordDao {

    @Insert(onConflict = OnConflictStrategy.ABORT)
    suspend fun insertRecord(record: GroupRideRecordEntity)

    @Update
    suspend fun updateRecord(record: GroupRideRecordEntity): Int

    @Query("SELECT * FROM group_ride_records WHERE local_record_id = :localRecordId LIMIT 1")
    suspend fun getRecordByLocalId(localRecordId: String): GroupRideRecordEntity?

    @Query(
        """
        SELECT * FROM group_ride_records
        WHERE ride_id = :rideId AND participant_user_id = :participantUserId
        ORDER BY started_at DESC, updated_at DESC
        LIMIT 1
        """
    )
    suspend fun getRecordByRideAndParticipant(
        rideId: String,
        participantUserId: String
    ): GroupRideRecordEntity?

    @Query(
        """
        SELECT * FROM group_ride_records
        WHERE participant_user_id = :participantUserId
        ORDER BY started_at DESC, updated_at DESC
        """
    )
    suspend fun getRecordsForParticipant(participantUserId: String): List<GroupRideRecordEntity>

    @Query(
        """
        SELECT * FROM group_ride_records
        WHERE status = 'recording' AND participant_user_id = :participantUserId
        ORDER BY started_at DESC
        """
    )
    suspend fun getUnfinishedRecordsForParticipant(
        participantUserId: String
    ): List<GroupRideRecordEntity>

    @Query("SELECT * FROM group_ride_records ORDER BY started_at DESC, updated_at DESC")
    suspend fun getAllRecords(): List<GroupRideRecordEntity>

    @Query("DELETE FROM group_ride_records WHERE local_record_id = :localRecordId")
    suspend fun deleteRecordByLocalId(localRecordId: String): Int

    @Query(
        """
        DELETE FROM group_ride_records
        WHERE ride_id = :rideId AND participant_user_id = :participantUserId
        """
    )
    suspend fun deleteRecordByRideAndParticipant(
        rideId: String,
        participantUserId: String
    ): Int
}

@Dao
interface GroupRideSampleDao {

    @Insert(onConflict = OnConflictStrategy.IGNORE)
    suspend fun insertSample(sample: GroupRideSampleEntity): Long

    @Insert(onConflict = OnConflictStrategy.IGNORE)
    suspend fun insertSamples(samples: List<GroupRideSampleEntity>): List<Long>

    @Query(
        """
        SELECT * FROM group_ride_samples
        WHERE local_record_id = :localRecordId
        ORDER BY timestamp ASC,
                 CASE WHEN ordinal IS NULL THEN 1 ELSE 0 END ASC,
                 ordinal ASC,
                 id ASC
        """
    )
    suspend fun getSamplesForLocalRecordChronological(localRecordId: String): List<GroupRideSampleEntity>

    @Query(
        """
        SELECT * FROM group_ride_samples
        WHERE local_record_id = :localRecordId
        ORDER BY timestamp ASC,
                 CASE WHEN ordinal IS NULL THEN 1 ELSE 0 END ASC,
                 ordinal ASC,
                 id ASC
        LIMIT 1
        """
    )
    suspend fun getEarliestSampleForLocalRecord(localRecordId: String): GroupRideSampleEntity?

    @Query(
        """
        SELECT * FROM group_ride_samples
        WHERE local_record_id = :localRecordId
        ORDER BY timestamp DESC,
                 CASE WHEN ordinal IS NULL THEN 1 ELSE 0 END DESC,
                 ordinal DESC,
                 id DESC
        LIMIT :limit
        """
    )
    suspend fun getRecentSamplesForLocalRecordDesc(
        localRecordId: String,
        limit: Int
    ): List<GroupRideSampleEntity>

    @Query(
        """
        SELECT * FROM group_ride_samples
        WHERE local_record_id = :localRecordId AND id > :afterSampleId
        ORDER BY id ASC
        LIMIT :limit
        """
    )
    suspend fun getSamplesPageForLocalRecordAfterId(
        localRecordId: String,
        afterSampleId: Long,
        limit: Int
    ): List<GroupRideSampleEntity>

    @Query("SELECT COUNT(*) FROM group_ride_samples WHERE local_record_id = :localRecordId")
    suspend fun getSampleCountForLocalRecord(localRecordId: String): Int

    @Query("SELECT MAX(ordinal) FROM group_ride_samples WHERE local_record_id = :localRecordId")
    suspend fun getMaxOrdinalForLocalRecord(localRecordId: String): Int?

    @Query("SELECT COUNT(*) FROM group_ride_samples WHERE ride_id = :rideId")
    suspend fun getSampleCountForRide(rideId: String): Int

    @Query("DELETE FROM group_ride_samples WHERE local_record_id = :localRecordId")
    suspend fun deleteSamplesForLocalRecord(localRecordId: String): Int
}
