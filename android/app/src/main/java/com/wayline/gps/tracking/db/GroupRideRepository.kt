package com.wayline.gps.tracking.db

import android.content.Context
import android.database.sqlite.SQLiteException
import androidx.room.withTransaction
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

internal interface GroupRideLocalStore {
    suspend fun startOrResumeRecord(input: NewGroupRideRecord): GroupRideRecord
    suspend fun getRecord(rideId: String): GroupRideRecord?
    suspend fun getAllRecords(): List<GroupRideRecord>
    suspend fun getUnfinishedRecords(): List<GroupRideRecord>
    suspend fun updateMetadata(
        rideId: String,
        update: GroupRideMetadataUpdate,
        defaultUpdatedAt: Long
    ): GroupRideRecord
    suspend fun appendSamples(
        rideId: String,
        samples: List<NewGpsSample>,
        updatedAt: Long
    ): GroupRideSampleAppendResult
    suspend fun finalizeRecord(
        rideId: String,
        status: GroupRideLocalStatus,
        endedAt: Long,
        updatedAt: Long
    ): GroupRideRecord
    suspend fun getSamplesPage(
        rideId: String,
        afterSampleId: Long,
        limit: Int
    ): GroupRideSamplePage
    suspend fun getSamplesChronological(rideId: String): List<GroupRideSampleRecord>
    suspend fun deleteRecord(rideId: String): Boolean
}

internal class RoomGroupRideLocalStore(
    private val database: TrackingDatabase
) : GroupRideLocalStore {

    private val recordDao = database.groupRideRecordDao()
    private val sampleDao = database.groupRideSampleDao()

    override suspend fun startOrResumeRecord(input: NewGroupRideRecord): GroupRideRecord {
        return wrapDatabaseErrors("start or resume group ride '${input.rideId}'") {
            database.withTransaction {
                val existing = recordDao.getRecordById(input.rideId.trim())
                if (existing == null) {
                    val entity = input.toEntity()
                    recordDao.insertRecord(entity)
                    return@withTransaction entity.toDomain()
                }
                if (existing.status == GroupRideLocalStatus.COMPLETED.wireValue) {
                    throw SessionConflictException(
                        "Group Ride '${input.rideId.trim()}' has already completed and cannot be resumed."
                    )
                }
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

    override suspend fun getRecord(rideId: String): GroupRideRecord? {
        return wrapDatabaseErrors("load group ride '$rideId'") {
            recordDao.getRecordById(rideId)?.toDomain()
        }
    }

    override suspend fun getAllRecords(): List<GroupRideRecord> {
        return wrapDatabaseErrors("list group ride records") {
            recordDao.getAllRecords().map { it.toDomain() }
        }
    }

    override suspend fun getUnfinishedRecords(): List<GroupRideRecord> {
        return wrapDatabaseErrors("list unfinished group ride records") {
            recordDao.getUnfinishedRecords().map { it.toDomain() }
        }
    }

    override suspend fun updateMetadata(
        rideId: String,
        update: GroupRideMetadataUpdate,
        defaultUpdatedAt: Long
    ): GroupRideRecord {
        return wrapDatabaseErrors("update metadata for group ride '$rideId'") {
            database.withTransaction {
                val existing = recordDao.getRecordById(rideId) ?: throw SessionNotFoundException(rideId)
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
        rideId: String,
        samples: List<NewGpsSample>,
        updatedAt: Long
    ): GroupRideSampleAppendResult {
        return wrapDatabaseErrors("append samples for group ride '$rideId'") {
            database.withTransaction {
                val existing = recordDao.getRecordById(rideId) ?: throw SessionNotFoundException(rideId)
                if (samples.isEmpty()) {
                    return@withTransaction GroupRideSampleAppendResult(
                        insertedSampleIds = emptyList(),
                        insertedCount = 0,
                        skippedCount = 0,
                        totalSampleCount = sampleDao.getSampleCountForRide(rideId),
                        record = existing.toDomain()
                    )
                }

                var nextOrdinal = (sampleDao.getMaxOrdinalForRide(rideId) ?: -1) + 1
                val entitiesToInsert = samples.map { sample ->
                    val assignedOrdinal = sample.ordinal ?: nextOrdinal++
                    val assignedKey = sample.sampleKey ?: "group-ride:$rideId:$assignedOrdinal"
                    sample.toGroupRideEntity(rideId, assignedOrdinal, assignedKey)
                }

                val rowIds = sampleDao.insertSamples(entitiesToInsert)
                val insertedIds = rowIds.filter { it != -1L }
                val allSamples = sampleDao.getSamplesForRideChronological(rideId).map { it.toDomain() }
                val stats = GroupRideRouteStatsCalculator.compute(
                    startedAtMs = existing.startedAt,
                    endedAtMs = existing.endedAt,
                    samplesChronological = allSamples
                )
                val updatedEntity = existing.copy(
                    sampleCount = allSamples.size,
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
                    totalSampleCount = allSamples.size,
                    record = updatedEntity.toDomain()
                )
            }
        }
    }

    override suspend fun finalizeRecord(
        rideId: String,
        status: GroupRideLocalStatus,
        endedAt: Long,
        updatedAt: Long
    ): GroupRideRecord {
        return wrapDatabaseErrors("finalize group ride '$rideId'") {
            database.withTransaction {
                val existing = recordDao.getRecordById(rideId) ?: throw SessionNotFoundException(rideId)
                if (existing.status == GroupRideLocalStatus.COMPLETED.wireValue &&
                    existing.endedAt != null
                ) {
                    return@withTransaction existing.toDomain()
                }
                val resolvedEndAt = maxOf(endedAt, existing.startedAt)
                val allSamples = sampleDao.getSamplesForRideChronological(rideId).map { it.toDomain() }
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
        rideId: String,
        afterSampleId: Long,
        limit: Int
    ): GroupRideSamplePage {
        return wrapDatabaseErrors("load samples page for group ride '$rideId'") {
            database.withTransaction {
                recordDao.getRecordById(rideId) ?: throw SessionNotFoundException(rideId)
                val fetched = sampleDao.getSamplesPageAfterId(
                    rideId = rideId,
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
                    rideId = rideId,
                    afterSampleId = afterSampleId,
                    nextAfterSampleId = nextCursor,
                    hasMore = hasMore,
                    samples = chronological
                )
            }
        }
    }

    override suspend fun getSamplesChronological(rideId: String): List<GroupRideSampleRecord> {
        return wrapDatabaseErrors("load samples for group ride '$rideId'") {
            recordDao.getRecordById(rideId) ?: throw SessionNotFoundException(rideId)
            sampleDao.getSamplesForRideChronological(rideId).map { it.toDomain() }
        }
    }

    override suspend fun deleteRecord(rideId: String): Boolean {
        return wrapDatabaseErrors("delete group ride '$rideId'") {
            recordDao.deleteRecordById(rideId) > 0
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

    suspend fun getRecord(rideId: String): GroupRideRecord? {
        val id = rideId.trim()
        if (id.isEmpty()) throw InvalidTrackingDataException("Group ride id must not be blank.")
        return withContext(ioDispatcher) {
            localStore.getRecord(id)
        }
    }

    suspend fun getAllRecords(): List<GroupRideRecord> {
        return withContext(ioDispatcher) {
            localStore.getAllRecords()
        }
    }

    suspend fun getUnfinishedRecords(): List<GroupRideRecord> {
        return withContext(ioDispatcher) {
            localStore.getUnfinishedRecords()
        }
    }

    suspend fun updateMetadata(rideId: String, update: GroupRideMetadataUpdate): GroupRideRecord {
        val id = rideId.trim()
        if (id.isEmpty()) throw InvalidTrackingDataException("Group ride id must not be blank.")
        return withContext(ioDispatcher) {
            localStore.updateMetadata(id, update, clockMs())
        }
    }

    suspend fun appendSample(rideId: String, sample: NewGpsSample): GroupRideSampleAppendResult {
        return appendSamples(rideId, listOf(sample))
    }

    suspend fun appendSamples(rideId: String, samples: List<NewGpsSample>): GroupRideSampleAppendResult {
        val id = rideId.trim()
        if (id.isEmpty()) throw InvalidTrackingDataException("Group ride id must not be blank.")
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
            localStore.appendSamples(id, samples, clockMs())
        }
    }

    suspend fun finalizeRecord(
        rideId: String,
        status: GroupRideLocalStatus = GroupRideLocalStatus.COMPLETED,
        endedAt: Long = clockMs(),
        updatedAt: Long = endedAt
    ): GroupRideRecord {
        val id = rideId.trim()
        if (id.isEmpty()) throw InvalidTrackingDataException("Group ride id must not be blank.")
        if (status != GroupRideLocalStatus.COMPLETED && status != GroupRideLocalStatus.INTERRUPTED) {
            throw InvalidTrackingDataException("finalizeRecord requires COMPLETED or INTERRUPTED.")
        }
        return withContext(ioDispatcher) {
            localStore.finalizeRecord(id, status, endedAt, updatedAt)
        }
    }

    suspend fun reconcileUnfinishedRecords(activeRideId: String? = null): Int {
        return withContext(ioDispatcher) {
            val unfinished = localStore.getUnfinishedRecords()
            var count = 0
            for (record in unfinished) {
                if (activeRideId != null && record.rideId == activeRideId) continue
                val endedAt = record.checkpointCaptureAt?.takeIf { it > record.startedAt } ?: record.startedAt
                val now = maxOf(clockMs(), endedAt)
                localStore.finalizeRecord(
                    rideId = record.rideId,
                    status = GroupRideLocalStatus.INTERRUPTED,
                    endedAt = endedAt,
                    updatedAt = now
                )
                count++
            }
            count
        }
    }

    suspend fun getSamplesPage(
        rideId: String,
        afterSampleId: Long = 0L,
        limit: Int = TrackingRepository.DEFAULT_SAMPLE_PAGE_LIMIT
    ): GroupRideSamplePage {
        val id = rideId.trim()
        if (id.isEmpty()) throw InvalidTrackingDataException("Group ride id must not be blank.")
        if (afterSampleId < 0L) throw InvalidTrackingDataException("afterSampleId must be non-negative.")
        if (limit < 1 || limit > TrackingRepository.MAX_SAMPLE_PAGE_LIMIT) {
            throw InvalidTrackingDataException("limit must be between 1 and ${TrackingRepository.MAX_SAMPLE_PAGE_LIMIT}.")
        }
        return withContext(ioDispatcher) {
            localStore.getSamplesPage(id, afterSampleId, limit)
        }
    }

    suspend fun getSamplesChronological(rideId: String): List<GroupRideSampleRecord> {
        val id = rideId.trim()
        if (id.isEmpty()) throw InvalidTrackingDataException("Group ride id must not be blank.")
        return withContext(ioDispatcher) {
            localStore.getSamplesChronological(id)
        }
    }

    suspend fun deleteRecord(rideId: String): Boolean {
        val id = rideId.trim()
        if (id.isEmpty()) throw InvalidTrackingDataException("Group ride id must not be blank.")
        return withContext(ioDispatcher) {
            localStore.deleteRecord(id)
        }
    }

    companion object {
        fun create(context: Context): GroupRideRepository {
            return GroupRideRepository(TrackingDatabase.getInstance(context.applicationContext))
        }
    }
}
