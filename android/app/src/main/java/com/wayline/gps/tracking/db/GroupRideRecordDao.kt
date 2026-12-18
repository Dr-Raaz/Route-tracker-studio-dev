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

    @Query("SELECT * FROM group_ride_records WHERE ride_id = :rideId LIMIT 1")
    suspend fun getRecordById(rideId: String): GroupRideRecordEntity?

    @Query("SELECT * FROM group_ride_records ORDER BY started_at DESC, updated_at DESC")
    suspend fun getAllRecords(): List<GroupRideRecordEntity>

    @Query("SELECT * FROM group_ride_records WHERE status = 'recording' ORDER BY started_at DESC")
    suspend fun getUnfinishedRecords(): List<GroupRideRecordEntity>

    @Query("DELETE FROM group_ride_records WHERE ride_id = :rideId")
    suspend fun deleteRecordById(rideId: String): Int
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
        WHERE ride_id = :rideId
        ORDER BY timestamp ASC,
                 CASE WHEN ordinal IS NULL THEN 1 ELSE 0 END ASC,
                 ordinal ASC,
                 id ASC
        """
    )
    suspend fun getSamplesForRideChronological(rideId: String): List<GroupRideSampleEntity>

    @Query(
        """
        SELECT * FROM group_ride_samples
        WHERE ride_id = :rideId AND id > :afterSampleId
        ORDER BY id ASC
        LIMIT :limit
        """
    )
    suspend fun getSamplesPageAfterId(
        rideId: String,
        afterSampleId: Long,
        limit: Int
    ): List<GroupRideSampleEntity>

    @Query("SELECT COUNT(*) FROM group_ride_samples WHERE ride_id = :rideId")
    suspend fun getSampleCountForRide(rideId: String): Int

    @Query("SELECT MAX(ordinal) FROM group_ride_samples WHERE ride_id = :rideId")
    suspend fun getMaxOrdinalForRide(rideId: String): Int?

    @Query(
        """
        SELECT * FROM group_ride_samples
        WHERE ride_id = :rideId
        ORDER BY timestamp ASC,
                 CASE WHEN ordinal IS NULL THEN 1 ELSE 0 END ASC,
                 ordinal ASC,
                 id ASC
        LIMIT 1
        """
    )
    suspend fun getEarliestSampleForRide(rideId: String): GroupRideSampleEntity?

    @Query(
        """
        SELECT * FROM group_ride_samples
        WHERE ride_id = :rideId
        ORDER BY timestamp DESC,
                 CASE WHEN ordinal IS NULL THEN 1 ELSE 0 END ASC,
                 ordinal DESC,
                 id DESC
        LIMIT 1
        """
    )
    suspend fun getLatestSampleForRide(rideId: String): GroupRideSampleEntity?

    @Query("DELETE FROM group_ride_samples WHERE ride_id = :rideId")
    suspend fun deleteSamplesForRide(rideId: String): Int
}
