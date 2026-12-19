package com.wayline.gps.tracking.db

import android.content.Context
import android.database.sqlite.SQLiteException
import androidx.room.withTransaction
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

internal interface GroupRideLocalStore {
    suspend fun startOrResumeRecord(input: NewGroupRideRecord): GroupRideRecord
    suspend fun getRecordByLocalId(localRecordId: String): GroupRideRecord?
    suspend fun getRecord(rideId: String, participantUserId: String): GroupRideRecord?
    suspend fun getRecordsForParticipant(participantUserId: String): List<GroupRideRecord>
    suspend fun getUnfinishedRecordsForParticipant(participantUserId: String): List<GroupRideRecord>
    suspend fun updateMetadata(
        localRecordId: String,
        update: GroupRideMetadataUpdate,
        defaultUpdatedAt: Long
    ): GroupRideRecord
    suspend fun appendSamples(
        localRecordId: String,
        samples: List<NewGpsSample>,
        updatedAt: Long
    ): GroupRideSampleAppendResult
    suspend fun finalizeRecord(
        localRecordId: String,
        status: GroupRideLocalStatus,
        endedAt: Long,
        updatedAt: Long
    ): GroupRideRecord
    suspend fun getSamplesPage(
        localRecordId: String,
        afterSampleId: Long,
        limit: Int
    ): GroupRideSamplePage
    suspend fun getSamplesChronological(localRecordId: String): List<GroupRideSampleRecord>
    suspend fun deleteRecord(localRecordId: String): Boolean
}

internal class RoomGroupRideLocalStore(
    private val database: TrackingDatabase
) : GroupRideLocalStore {

    private val recordDao = database.groupRideRecordDao()
    private val sampleDao = database.groupRideSampleDao()

    override suspend fun startOrResumeRecord(input: NewGroupRideRecord): GroupRideRecord {
        val cleanRideId = input.rideId.trim()
        val cleanUserId = input.participantUserId.trim()
        return wrapDatabaseErrors("start or resume group ride '$cleanRideId'") {
            database.withTransaction {
                val existing = recordDao.getRecordByRideAndParticipant(cleanRideId, cleanUserId)
                if (existing == null) {
                    val entity = input.toEntity()
                    recordDao.insertRecord(entity)
                    return@withTransaction entity.toDomain()
                }
                if (existing.participantUserId == null) {
                    throw SessionConflictException(
                        "Legacy Group Ride '$cleanRideId' has unknown ownership and cannot be claimed."
                    )
                }
                if (existing.status == GroupRideLocalStatus.COMPLETED.wireValue) {
                    throw SessionConflictException(
                        "Group Ride '$cleanRideId' has already completed and cannot be resumed."
                    )
                }
                // Preserve existing localRecordId & trackingSessionId on resume for continuity across restarts.
                val updated = existing.copy(
                    name = input.name.trim(),
                    groupUsername = input.groupUsername?.trim()?.takeIf { it.isNotEmpty() } ?: existing.groupUsername,
                    destination = input.destination?.trim()?.takeIf { it.isNotEmpty() } ?: existing.destination,
                    transportCategory = input.transportCategory.trim().ifEmpty { existing.transportCategory },
                    role = input.role.trim().ifEmpty { existing.role },
                    status = GroupRideLocalStatus.RECORDING.wireValue,
                    participantCount = maxOf(existing.participantCount, maxOf(1, input.participantCount)),
                    participantNamesJson = input.participantNamesJson.ifBlank { existing.participantNamesJson },
                    endedAt = null,
                    updatedAt = maxOf(existing.updatedAt, input.updatedAt)
                )
                recordDao.updateRecord(updated)
                updated.toDomain()
            }
        }
    }

    override suspend fun getRecordByLocalId(localRecordId: String): GroupRideRecord? {
        return wrapDatabaseErrors("load group ride record '$localRecordId'") {
            recordDao.getRecordByLocalId(localRecordId)?.toDomain()
        }
    }

    override suspend fun getRecord(rideId: String, participantUserId: String): GroupRideRecord? {
        return wrapDatabaseErrors("load group ride '$rideId'") {
            recordDao.getRecordByRideAndParticipant(rideId, participantUserId)?.toDomain()
        }
    }

    override suspend fun getRecordsForParticipant(participantUserId: String): List<GroupRideRecord> {
        return wrapDatabaseErrors("list group ride records for participant") {
            recordDao.getRecordsForParticipant(participantUserId).map { it.toDomain() }
        }
    }

    override suspend fun getUnfinishedRecordsForParticipant(
        participantUserId: String
    ): List<GroupRideRecord> {
        return wrapDatabaseErrors("list unfinished group ride records for participant") {
            recordDao.getUnfinishedRecordsForParticipant(participantUserId).map { it.toDomain() }
        }
    }

    override suspend fun updateMetadata(
        localRecordId: String,
        update: GroupRideMetadataUpdate,
        defaultUpdatedAt: Long
    ): GroupRideRecord {
        return wrapDatabaseErrors("update metadata for group ride '$localRecordId'") {
            database.withTransaction {
                val existing = recordDao.getRecordByLocalId(localRecordId)
                    ?: throw SessionNotFoundException(localRecordId)
                if (existing.participantUserId == null) {
                    throw SessionConflictException(
                        "Legacy Group Ride '${existing.rideId}' has unknown ownership and cannot be modified."
                    )
                }
                val updated = existing.copy(
                    name = update.name?.trim()?.takeIf { it.isNotEmpty() } ?: existing.name,
                    groupUsername = update.groupUsername?.trim()?.takeIf { it.isNotEmpty() } ?: existing.groupUsername,
                    destination = update.destination?.trim()?.takeIf { it.isNotEmpty() } ?: existing.destination,
                    transportCategory = update.transportCategory?.trim()?.takeIf { it.isNotEmpty() }
                        ?: existing.transportCategory,
                    role = update.role?.trim()?.takeIf { it.isNotEmpty() } ?: existing.role,
                    participantCount = update.participantCount?.let { maxOf(1, it) } ?: existing.participantCount,
                    participantNamesJson = update.participantNamesJson?.takeIf { it.isNotBlank() }
                        ?: existing.participantNamesJson,
                    updatedAt = update.updatedAt ?: defaultUpdatedAt
                )
                recordDao.updateRecord(updated)
                updated.toDomain()
            }
        }
    }

    override suspend fun appendSamples(
        localRecordId: String,
        samples: List<NewGpsSample>,
        updatedAt: Long
    ): GroupRideSampleAppendResult {
        return wrapDatabaseErrors("append samples for group ride '$localRecordId'") {
            database.withTransaction {
                val existing = recordDao.getRecordByLocalId(localRecordId)
                    ?: throw SessionNotFoundException(localRecordId)
                if (existing.participantUserId == null) {
                    throw SessionConflictException(
                        "Legacy Group Ride '${existing.rideId}' has unknown ownership and cannot accept new samples."
                    )
                }
                if (existing.status != GroupRideLocalStatus.RECORDING.wireValue) {
                    throw SessionConflictException(
                        "Group Ride '${existing.rideId}' is '${existing.status}' and cannot accept new samples."
                    )
                }
                val totalBefore = sampleDao.getSampleCountForLocalRecord(localRecordId)
                if (samples.isEmpty()) {
                    return@withTransaction GroupRideSampleAppendResult(
                        insertedSampleIds = emptyList(),
                        insertedCount = 0,
                        skippedCount = 0,
                        totalSampleCount = totalBefore,
                        record = existing.toDomain()
                    )
                }

                val earliestBefore = if (totalBefore > 0) {
                    sampleDao.getEarliestSampleForLocalRecord(localRecordId)?.toDomain()
                } else {
                    null
                }
                val priorTailAsc = if (totalBefore > 0) {
                    sampleDao.getRecentSamplesForLocalRecordDesc(
                        localRecordId = localRecordId,
                        limit = INCREMENTAL_TAIL_WINDOW
                    ).asReversed().map { it.toDomain() }
                } else {
                    emptyList()
                }

                var nextOrdinal = (sampleDao.getMaxOrdinalForLocalRecord(localRecordId) ?: -1) + 1
                val entitiesToInsert = samples.map { sample ->
                    val assignedOrdinal = sample.ordinal ?: nextOrdinal++
                    val assignedKey = sample.sampleKey ?: "gr:$localRecordId:$assignedOrdinal"
                    sample.toGroupRideEntity(
                        localRecordId = localRecordId,
                        rideId = existing.rideId,
                        trackingSessionId = existing.trackingSessionId,
                        assignedOrdinal = assignedOrdinal,
                        assignedSampleKey = assignedKey
                    )
                }

                val rowIds = sampleDao.insertSamples(entitiesToInsert)
                val insertedEntries = ArrayList<GroupRideSampleRecord>(rowIds.size)
                val insertedIds = ArrayList<Long>(rowIds.size)
                rowIds.forEachIndexed { index, rowId ->
                    if (rowId != -1L) {
                        insertedIds.add(rowId)
                        insertedEntries.add(entitiesToInsert[index].copy(id = rowId).toDomain())
                    }
                }

                if (insertedIds.isEmpty()) {
                    return@withTransaction GroupRideSampleAppendResult(
                        insertedSampleIds = emptyList(),
                        insertedCount = 0,
                        skippedCount = samples.size,
                        totalSampleCount = totalBefore,
                        record = existing.toDomain()
                    )
                }

                val totalAfter = totalBefore + insertedIds.size
                val insertedChronological = insertedEntries.sortedWith(
                    compareBy<GroupRideSampleRecord>(
                        { it.timestamp },
                        { it.ordinal ?: Int.MAX_VALUE },
                        { it.id }
                    )
                )
                val latestBefore = priorTailAsc.lastOrNull()
                val canComputeIncrementally = totalBefore == existing.sampleCount &&
                    (latestBefore == null || insertedChronological.first().timestamp > latestBefore.timestamp)

                val incrementalStats = if (canComputeIncrementally) {
                    GroupRideRouteStatsCalculator.computeIncremental(
                        existingRecord = existing,
                        earliestSample = earliestBefore,
                        priorTailChronological = priorTailAsc,
                        newSamplesChronological = insertedChronological
                    )
                } else {
                    null
                }

                val stats = incrementalStats ?: run {
                    val allSamples = sampleDao.getSamplesForLocalRecordChronological(localRecordId)
                        .map { it.toDomain() }
                    GroupRideRouteStatsCalculator.compute(
                        startedAtMs = existing.startedAt,
                        endedAtMs = existing.endedAt,
                        samplesChronological = allSamples
                    )
                }

                val updatedEntity = existing.copy(
                    sampleCount = totalAfter,
                    distanceMeters = stats.totalDistanceMeters,
                    averageSpeedMps = stats.averageSpeedMps,
                    maxSpeedMps = stats.maxSpeedMps,
                    durationMs = stats.durationMs,
                    startLatitude = stats.startLocation?.latitude,
                    startLongitude = stats.startLocation?.longitude,
                    endLatitude = stats.endLocation?.latitude,
                    endLongitude = stats.endLocation?.longitude,
                    previewCoordinatesJson = stats.previewCoordinatesJson,
                    checkpointCaptureAt = stats.checkpointCaptureAt ?: existing.checkpointCaptureAt,
                    updatedAt = maxOf(existing.updatedAt, updatedAt)
                )
                recordDao.updateRecord(updatedEntity)

                GroupRideSampleAppendResult(
                    insertedSampleIds = insertedIds,
                    insertedCount = insertedIds.size,
                    skippedCount = samples.size - insertedIds.size,
                    totalSampleCount = totalAfter,
                    record = updatedEntity.toDomain()
                )
            }
        }
    }

    private companion object {
        const val INCREMENTAL_TAIL_WINDOW = 16
    }

    override suspend fun finalizeRecord(
        localRecordId: String,
        status: GroupRideLocalStatus,
        endedAt: Long,
        updatedAt: Long
    ): GroupRideRecord {
        return wrapDatabaseErrors("finalize group ride '$localRecordId'") {
            database.withTransaction {
                val existing = recordDao.getRecordByLocalId(localRecordId)
                    ?: throw SessionNotFoundException(localRecordId)
                if (existing.participantUserId == null) {
                    throw SessionConflictException(
                        "Legacy Group Ride '${existing.rideId}' has unknown ownership and cannot be finalized by another account."
                    )
                }
                if (existing.status == GroupRideLocalStatus.COMPLETED.wireValue &&
                    existing.endedAt != null
                ) {
                    return@withTransaction existing.toDomain()
                }
                val resolvedEndAt = maxOf(endedAt, existing.startedAt)
                val allSamples = sampleDao.getSamplesForLocalRecordChronological(localRecordId)
                    .map { it.toDomain() }
                val stats = GroupRideRouteStatsCalculator.compute(
                    startedAtMs = existing.startedAt,
                    endedAtMs = resolvedEndAt,
                    samplesChronological = allSamples
                )
                val updatedEntity = existing.copy(
                    status = status.wireValue,
                    endedAt = resolvedEndAt,
                    updatedAt = maxOf(updatedAt, existing.updatedAt),
                    durationMs = stats.durationMs,
                    distanceMeters = stats.totalDistanceMeters,
                    averageSpeedMps = stats.averageSpeedMps,
                    maxSpeedMps = stats.maxSpeedMps,
                    sampleCount = allSamples.size,
                    startLatitude = stats.startLocation?.latitude ?: existing.startLatitude,
                    startLongitude = stats.startLocation?.longitude ?: existing.startLongitude,
                    endLatitude = stats.endLocation?.latitude ?: existing.endLatitude,
                    endLongitude = stats.endLocation?.longitude ?: existing.endLongitude,
                    previewCoordinatesJson = if (allSamples.isNotEmpty()) {
                        stats.previewCoordinatesJson
                    } else {
                        existing.previewCoordinatesJson
                    }
                )
                recordDao.updateRecord(updatedEntity)
                updatedEntity.toDomain()
            }
        }
    }

    override suspend fun getSamplesPage(
        localRecordId: String,
        afterSampleId: Long,
        limit: Int
    ): GroupRideSamplePage {
        return wrapDatabaseErrors("load samples page for group ride '$localRecordId'") {
            database.withTransaction {
                val record = recordDao.getRecordByLocalId(localRecordId)
                    ?: throw SessionNotFoundException(localRecordId)
                val fetched = sampleDao.getSamplesPageForLocalRecordAfterId(
                    localRecordId = localRecordId,
                    afterSampleId = afterSampleId,
                    limit = limit + 1
                )
                val hasMore = fetched.size > limit
                val pageEntities = if (hasMore) fetched.subList(0, limit) else fetched
                val nextCursor = pageEntities.maxOfOrNull { it.id } ?: afterSampleId
                val chronological = pageEntities
                    .map { it.toDomain() }
                    .sortedWith(
                        compareBy<GroupRideSampleRecord>(
                            { it.timestamp },
                            { it.ordinal ?: Int.MAX_VALUE },
                            { it.id }
                        )
                    )
                GroupRideSamplePage(
                    localRecordId = localRecordId,
                    rideId = record.rideId,
                    afterSampleId = afterSampleId,
                    nextAfterSampleId = nextCursor,
                    hasMore = hasMore,
                    samples = chronological
                )
            }
        }
    }

    override suspend fun getSamplesChronological(localRecordId: String): List<GroupRideSampleRecord> {
        return wrapDatabaseErrors("load samples for group ride '$localRecordId'") {
            recordDao.getRecordByLocalId(localRecordId) ?: throw SessionNotFoundException(localRecordId)
            sampleDao.getSamplesForLocalRecordChronological(localRecordId).map { it.toDomain() }
        }
    }

    override suspend fun deleteRecord(localRecordId: String): Boolean {
        return wrapDatabaseErrors("delete group ride '$localRecordId'") {
            recordDao.deleteRecordByLocalId(localRecordId) > 0
        }
    }

    private suspend fun <T> wrapDatabaseErrors(operation: String, block: suspend () -> T): T {
        return try {
            block()
        } catch (storage: TrackingStorageException) {
            throw storage
        } catch (sqlite: SQLiteException) {
            throw TrackingDatabaseException("Room database failure while trying to $operation.", sqlite)
        } catch (illegal: IllegalStateException) {
            throw TrackingDatabaseException("Room state failure while trying to $operation.", illegal)
        }
    }
}

class GroupRideRepository internal constructor(
    private val localStore: GroupRideLocalStore,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val clockMs: () -> Long = { System.currentTimeMillis() }
) {

    constructor(
        database: TrackingDatabase,
        ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
        clockMs: () -> Long = { System.currentTimeMillis() }
    ) : this(
        localStore = RoomGroupRideLocalStore(database),
        ioDispatcher = ioDispatcher,
        clockMs = clockMs
    )

    suspend fun startOrResumeRecord(input: NewGroupRideRecord): GroupRideRecord {
        if (input.rideId.isBlank()) {
            throw InvalidTrackingDataException("Group ride id must not be blank.")
        }
        if (input.participantUserId.isBlank()) {
            throw InvalidTrackingDataException("Group ride participantUserId must not be blank.")
        }
        if (input.trackingSessionId.isBlank()) {
            throw InvalidTrackingDataException("Group ride trackingSessionId must not be blank.")
        }
        if (input.localRecordId.isBlank()) {
            throw InvalidTrackingDataException("Group ride localRecordId must not be blank.")
        }
        if (input.name.isBlank()) {
            throw InvalidTrackingDataException("Group ride name must not be blank.")
        }
        if (input.createdAt <= 0L || input.startedAt <= 0L) {
            throw InvalidTrackingDataException("Group ride timestamps must be positive.")
        }
        return withContext(ioDispatcher) {
            localStore.startOrResumeRecord(input)
        }
    }

    suspend fun getRecordByLocalId(localRecordId: String): GroupRideRecord? {
        val id = localRecordId.trim()
        if (id.isEmpty()) throw InvalidTrackingDataException("Group ride localRecordId must not be blank.")
        return withContext(ioDispatcher) {
            localStore.getRecordByLocalId(id)
        }
    }

    suspend fun getRecord(rideId: String, participantUserId: String): GroupRideRecord? {
        val id = rideId.trim()
        val uid = participantUserId.trim()
        if (id.isEmpty()) throw InvalidTrackingDataException("Group ride id must not be blank.")
        if (uid.isEmpty()) throw InvalidTrackingDataException("Group ride participantUserId must not be blank.")
        return withContext(ioDispatcher) {
            localStore.getRecord(id, uid)
        }
    }

    /**
     * Returns only records owned by [participantUserId].
     * Legacy v2 records with `participant_user_id IS NULL` and records belonging to other accounts
     * are strictly excluded.
     */
    suspend fun getRecordsForParticipant(participantUserId: String): List<GroupRideRecord> {
        val uid = participantUserId.trim()
        if (uid.isEmpty()) return emptyList()
        return withContext(ioDispatcher) {
            localStore.getRecordsForParticipant(uid)
        }
    }

    /**
     * Returns only unfinished (`status = 'recording'`) records owned by [participantUserId].
     * Legacy v2 records with unknown ownership are never auto-recovered under another account.
     */
    suspend fun getUnfinishedRecordsForParticipant(participantUserId: String): List<GroupRideRecord> {
        val uid = participantUserId.trim()
        if (uid.isEmpty()) return emptyList()
        return withContext(ioDispatcher) {
            localStore.getUnfinishedRecordsForParticipant(uid)
        }
    }

    suspend fun updateMetadata(
        localRecordId: String,
        update: GroupRideMetadataUpdate,
        expectedParticipantUserId: String? = null
    ): GroupRideRecord {
        val id = localRecordId.trim()
        if (id.isEmpty()) throw InvalidTrackingDataException("Group ride localRecordId must not be blank.")
        return withContext(ioDispatcher) {
            val existing = localStore.getRecordByLocalId(id) ?: throw SessionNotFoundException(id)
            enforceOwnership(existing, expectedParticipantUserId)
            localStore.updateMetadata(id, update, clockMs())
        }
    }

    suspend fun appendSample(
        localRecordId: String,
        sample: NewGpsSample,
        expectedParticipantUserId: String? = null
    ): GroupRideSampleAppendResult {
        return appendSamples(localRecordId, listOf(sample), expectedParticipantUserId)
    }

    suspend fun appendSamples(
        localRecordId: String,
        samples: List<NewGpsSample>,
        expectedParticipantUserId: String? = null
    ): GroupRideSampleAppendResult {
        val id = localRecordId.trim()
        if (id.isEmpty()) throw InvalidTrackingDataException("Group ride localRecordId must not be blank.")
        for ((idx, sample) in samples.withIndex()) {
            if (!sample.latitude.isFinite() || sample.latitude < -90.0 || sample.latitude > 90.0) {
                throw InvalidTrackingDataException("Sample[$idx] latitude must be within [-90, 90].")
            }
            if (!sample.longitude.isFinite() || sample.longitude < -180.0 || sample.longitude > 180.0) {
                throw InvalidTrackingDataException("Sample[$idx] longitude must be within [-180, 180].")
            }
            if (sample.timestamp <= 0L) {
                throw InvalidTrackingDataException("Sample[$idx] timestamp must be positive.")
            }
        }
        return withContext(ioDispatcher) {
            if (expectedParticipantUserId != null) {
                val existing = localStore.getRecordByLocalId(id) ?: throw SessionNotFoundException(id)
                enforceOwnership(existing, expectedParticipantUserId)
            }
            localStore.appendSamples(id, samples, clockMs())
        }
    }

    suspend fun finalizeRecord(
        localRecordId: String,
        status: GroupRideLocalStatus = GroupRideLocalStatus.COMPLETED,
        endedAt: Long = clockMs(),
        updatedAt: Long = endedAt,
        expectedParticipantUserId: String? = null
    ): GroupRideRecord {
        val id = localRecordId.trim()
        if (id.isEmpty()) throw InvalidTrackingDataException("Group ride localRecordId must not be blank.")
        if (status != GroupRideLocalStatus.COMPLETED && status != GroupRideLocalStatus.INTERRUPTED) {
            throw InvalidTrackingDataException("finalizeRecord requires COMPLETED or INTERRUPTED.")
        }
        return withContext(ioDispatcher) {
            val existing = localStore.getRecordByLocalId(id) ?: throw SessionNotFoundException(id)
            enforceOwnership(existing, expectedParticipantUserId)
            localStore.finalizeRecord(id, status, endedAt, updatedAt)
        }
    }

    suspend fun finalizeRideForParticipant(
        rideId: String,
        participantUserId: String,
        status: GroupRideLocalStatus = GroupRideLocalStatus.COMPLETED,
        endedAt: Long = clockMs(),
        updatedAt: Long = endedAt
    ): GroupRideRecord? {
        val cleanRideId = rideId.trim()
        val cleanUserId = participantUserId.trim()
        if (cleanRideId.isEmpty() || cleanUserId.isEmpty()) return null
        return withContext(ioDispatcher) {
            val existing = localStore.getRecord(cleanRideId, cleanUserId) ?: return@withContext null
            localStore.finalizeRecord(existing.localRecordId, status, endedAt, updatedAt)
        }
    }

    suspend fun getSamplesPageForParticipant(
        rideId: String,
        participantUserId: String,
        localRecordId: String? = null,
        afterSampleId: Long = 0L,
        limit: Int = TrackingRepository.DEFAULT_SAMPLE_PAGE_LIMIT
    ): GroupRideSamplePage {
        val cleanRideId = rideId.trim()
        val cleanUserId = participantUserId.trim()
        if (cleanRideId.isEmpty()) throw InvalidTrackingDataException("Group ride id must not be blank.")
        if (cleanUserId.isEmpty()) throw InvalidTrackingDataException("Group ride participantUserId must not be blank.")
        if (afterSampleId < 0L) throw InvalidTrackingDataException("afterSampleId must be non-negative.")
        if (limit < 1 || limit > TrackingRepository.MAX_SAMPLE_PAGE_LIMIT) {
            throw InvalidTrackingDataException("limit must be between 1 and ${TrackingRepository.MAX_SAMPLE_PAGE_LIMIT}.")
        }
        return withContext(ioDispatcher) {
            val record = if (!localRecordId.isNullOrBlank()) {
                localStore.getRecordByLocalId(localRecordId.trim())
            } else {
                localStore.getRecord(cleanRideId, cleanUserId)
            } ?: throw SessionNotFoundException(localRecordId ?: cleanRideId)
            if (record.participantUserId != cleanUserId || record.rideId != cleanRideId) {
                throw SessionNotFoundException(record.localRecordId)
            }
            localStore.getSamplesPage(record.localRecordId, afterSampleId, limit)
        }
    }

    suspend fun getSamplesChronological(
        localRecordId: String,
        expectedParticipantUserId: String? = null
    ): List<GroupRideSampleRecord> {
        val id = localRecordId.trim()
        if (id.isEmpty()) throw InvalidTrackingDataException("Group ride localRecordId must not be blank.")
        return withContext(ioDispatcher) {
            val existing = localStore.getRecordByLocalId(id) ?: throw SessionNotFoundException(id)
            if (expectedParticipantUserId != null && existing.participantUserId != expectedParticipantUserId.trim()) {
                throw SessionNotFoundException(id)
            }
            localStore.getSamplesChronological(id)
        }
    }

    suspend fun deleteRecordForParticipant(
        rideId: String,
        participantUserId: String,
        localRecordId: String? = null
    ): Boolean {
        val cleanRideId = rideId.trim()
        val cleanUserId = participantUserId.trim()
        if (cleanRideId.isEmpty() || cleanUserId.isEmpty()) return false
        return withContext(ioDispatcher) {
            val record = if (!localRecordId.isNullOrBlank()) {
                localStore.getRecordByLocalId(localRecordId.trim())
            } else {
                localStore.getRecord(cleanRideId, cleanUserId)
            } ?: return@withContext false
            if (record.participantUserId != cleanUserId || record.rideId != cleanRideId) {
                return@withContext false
            }
            localStore.deleteRecord(record.localRecordId)
        }
    }

    private fun enforceOwnership(record: GroupRideRecord, expectedParticipantUserId: String?) {
        val owner = record.participantUserId
        if (owner.isNullOrBlank()) {
            throw SessionConflictException(
                "Legacy Group Ride '${record.rideId}' has unknown ownership and cannot be accessed."
            )
        }
        if (expectedParticipantUserId != null && owner != expectedParticipantUserId.trim()) {
            throw SessionConflictException(
                "Group Ride record '${record.localRecordId}' belongs to a different account."
            )
        }
    }

    companion object {
        fun create(context: Context): GroupRideRepository {
            return GroupRideRepository(TrackingDatabase.getInstance(context.applicationContext))
        }
    }
}
