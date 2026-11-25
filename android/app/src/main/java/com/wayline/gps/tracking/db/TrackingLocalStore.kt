package com.wayline.gps.tracking.db

import android.database.sqlite.SQLiteConstraintException
import android.database.sqlite.SQLiteException
import androidx.room.withTransaction

/**
 * Internal persistence abstraction isolating Room/DAO implementation details
 * from [TrackingRepository] while keeping multi-step mutations transactional.
 */
internal interface TrackingLocalStore {
    suspend fun createSession(input: NewTrackingSession): TrackingSession
    suspend fun getSession(sessionId: String): TrackingSession?
    suspend fun getSessionsByStatuses(statuses: List<TrackingSessionStatus>): List<TrackingSession>
    suspend fun getAllSessions(): List<TrackingSession>
    suspend fun getSessionSnapshot(sessionId: String): TrackingSessionSnapshot?
    suspend fun updateSessionStatus(
        sessionId: String,
        status: TrackingSessionStatus,
        endedAt: Long?,
        clearEndedAt: Boolean,
        finalizationToken: String?,
        clearFinalizationToken: Boolean,
        finalizationBoundary: Long?,
        updatedAt: Long
    ): TrackingSession
    suspend fun finalizeSession(
        sessionId: String,
        status: TrackingSessionStatus,
        endedAt: Long,
        startedAtHintMs: Long?,
        updatedAt: Long
    ): TrackingSession
    suspend fun updateSessionMetadata(
        sessionId: String,
        update: TrackingSessionMetadataUpdate,
        defaultUpdatedAt: Long
    ): TrackingSession
    suspend fun appendSamples(
        sessionId: String,
        samples: List<NewGpsSample>,
        updatedAt: Long
    ): BatchSampleInsertResult
    suspend fun getSamplesForSessionChronological(sessionId: String): List<GpsSampleRecord>
    suspend fun getSamplesForSessionAfterId(sessionId: String, afterSampleId: Long): List<GpsSampleRecord>
    suspend fun getSamplesPageForSession(sessionId: String, afterSampleId: Long, limit: Int): GpsSamplePage
    suspend fun getSamplesForSessionInTimeRange(
        sessionId: String,
        fromTimestampMs: Long,
        toTimestampMs: Long
    ): List<GpsSampleRecord>
    suspend fun getSampleCountForSession(sessionId: String): Int
    suspend fun getLatestSampleForSession(sessionId: String): GpsSampleRecord?
    suspend fun deleteSession(sessionId: String, allowActive: Boolean): Boolean
}

internal class RoomTrackingLocalStore(
    private val database: TrackingDatabase
) : TrackingLocalStore {

    private val sessionDao = database.trackingSessionDao()
    private val sampleDao = database.gpsSampleDao()

    override suspend fun createSession(input: NewTrackingSession): TrackingSession {
        return wrapDatabaseErrors("create tracking session '${input.id}'") {
            val entity = input.toEntity()
            try {
                sessionDao.insertSession(entity)
            } catch (conflict: SQLiteConstraintException) {
                throw SessionConflictException(
                    "Tracking session '${input.id}' already exists.",
                    conflict
                )
            }
            entity.toDomain()
        }
    }

    override suspend fun getSession(sessionId: String): TrackingSession? {
        return wrapDatabaseErrors("load tracking session '$sessionId'") {
            sessionDao.getSessionById(sessionId)?.toDomain()
        }
    }

    override suspend fun getSessionsByStatuses(statuses: List<TrackingSessionStatus>): List<TrackingSession> {
        if (statuses.isEmpty()) return emptyList()
        return wrapDatabaseErrors("query tracking sessions by status") {
            sessionDao.getSessionsByStatuses(statuses).map { it.toDomain() }
        }
    }

    override suspend fun getAllSessions(): List<TrackingSession> {
        return wrapDatabaseErrors("list tracking sessions") {
            sessionDao.getAllSessions().map { it.toDomain() }
        }
    }

    override suspend fun getSessionSnapshot(sessionId: String): TrackingSessionSnapshot? {
        return wrapDatabaseErrors("load snapshot for session '$sessionId'") {
            database.withTransaction {
                val session = sessionDao.getSessionById(sessionId) ?: return@withTransaction null
                val samples = sampleDao.getSamplesForSessionChronological(sessionId)
                TrackingSessionSnapshot(
                    session = session.toDomain(),
                    samples = samples.map { it.toDomain() }
                )
            }
        }
    }

    override suspend fun updateSessionStatus(
        sessionId: String,
        status: TrackingSessionStatus,
        endedAt: Long?,
        clearEndedAt: Boolean,
        finalizationToken: String?,
        clearFinalizationToken: Boolean,
        finalizationBoundary: Long?,
        updatedAt: Long
    ): TrackingSession {
        return wrapDatabaseErrors("update status for session '$sessionId'") {
            database.withTransaction {
                val existing = sessionDao.getSessionById(sessionId)
                    ?: throw SessionNotFoundException(sessionId)
                if (existing.status == TrackingSessionStatus.COMPLETED && status == TrackingSessionStatus.INTERRUPTED) {
                    return@withTransaction existing.toDomain()
                }
                val resolvedEndedAt = if (clearEndedAt) null else (endedAt ?: existing.endedAt)
                val resolvedToken = if (clearFinalizationToken) null else (finalizationToken ?: existing.finalizationToken)
                val resolvedBoundary = finalizationBoundary ?: existing.finalizationBoundary
                if (
                    existing.status == status &&
                    existing.endedAt == resolvedEndedAt &&
                    existing.finalizationToken == resolvedToken &&
                    existing.finalizationBoundary == resolvedBoundary
                ) {
                    return@withTransaction existing.toDomain()
                }
                val rowsUpdated = sessionDao.updateSessionStatus(
                    sessionId = sessionId,
                    status = status,
                    endedAt = resolvedEndedAt,
                    finalizationToken = resolvedToken,
                    finalizationBoundary = resolvedBoundary,
                    updatedAt = updatedAt
                )
                if (rowsUpdated == 0) {
                    throw SessionNotFoundException(sessionId)
                }
                existing.copy(
                    status = status,
                    endedAt = resolvedEndedAt,
                    finalizationToken = resolvedToken,
                    finalizationBoundary = resolvedBoundary,
                    updatedAt = updatedAt
                ).toDomain()
            }
        }
    }

    override suspend fun finalizeSession(
        sessionId: String,
        status: TrackingSessionStatus,
        endedAt: Long,
        startedAtHintMs: Long?,
        updatedAt: Long
    ): TrackingSession {
        return wrapDatabaseErrors("finalize tracking session '$sessionId'") {
            database.withTransaction {
                val existing = sessionDao.getSessionById(sessionId)
                    ?: throw SessionNotFoundException(sessionId)
                if (existing.status == TrackingSessionStatus.COMPLETED && status == TrackingSessionStatus.INTERRUPTED) {
                    return@withTransaction existing.toDomain()
                }
                val resolvedStartAt = if (startedAtHintMs != null && startedAtHintMs > 0L) {
                    minOf(startedAtHintMs, existing.startedAt)
                } else {
                    existing.startedAt
                }
                val resolvedEndedAt = maxOf(endedAt, resolvedStartAt)
                val durationMs = maxOf(0L, resolvedEndedAt - resolvedStartAt)
                if (
                    existing.status == status &&
                    existing.endedAt == resolvedEndedAt &&
                    existing.durationMs == durationMs
                ) {
                    return@withTransaction existing.toDomain()
                }
                val rowsUpdated = sessionDao.finalizeSession(
                    sessionId = sessionId,
                    status = status,
                    endedAt = resolvedEndedAt,
                    durationMs = durationMs,
                    updatedAt = updatedAt
                )
                if (rowsUpdated == 0) {
                    throw SessionNotFoundException(sessionId)
                }
                existing.copy(
                    status = status,
                    endedAt = resolvedEndedAt,
                    durationMs = durationMs,
                    updatedAt = updatedAt
                ).toDomain()
            }
        }
    }

    override suspend fun updateSessionMetadata(
        sessionId: String,
        update: TrackingSessionMetadataUpdate,
        defaultUpdatedAt: Long
    ): TrackingSession {
        return wrapDatabaseErrors("update metadata for session '$sessionId'") {
            database.withTransaction {
                val existing = sessionDao.getSessionById(sessionId)
                    ?: throw SessionNotFoundException(sessionId)

                val candidateWithoutTimestamp = existing.copy(
                    name = update.name?.trim() ?: existing.name,
                    endedAt = if (update.clearEndedAt) null else (update.endedAt ?: existing.endedAt),
                    durationMs = update.durationMs ?: existing.durationMs,
                    distanceMeters = update.distanceMeters ?: existing.distanceMeters,
                    averageSpeedMps = update.averageSpeedMps ?: existing.averageSpeedMps,
                    maxSpeedMps = update.maxSpeedMps ?: existing.maxSpeedMps,
                    filteredPointCount = update.filteredPointCount ?: existing.filteredPointCount,
                    startLatitude = update.startLocation?.latitude ?: existing.startLatitude,
                    startLongitude = update.startLocation?.longitude ?: existing.startLongitude,
                    endLatitude = update.endLocation?.latitude ?: existing.endLatitude,
                    endLongitude = update.endLocation?.longitude ?: existing.endLongitude,
                    startLabel = update.startLabel ?: existing.startLabel,
                    endLabel = update.endLabel ?: existing.endLabel,
                    previewCoordinatesJson = update.previewCoordinatesJson ?: existing.previewCoordinatesJson,
                    statisticsVersion = update.statisticsVersion ?: existing.statisticsVersion,
                    finalizationToken = if (update.clearFinalizationToken) null else (update.finalizationToken ?: existing.finalizationToken),
                    checkpointCaptureAt = update.checkpointCaptureAt ?: existing.checkpointCaptureAt,
                    finalizationBoundary = update.finalizationBoundary ?: existing.finalizationBoundary
                )

                if (candidateWithoutTimestamp == existing) {
                    return@withTransaction existing.toDomain()
                }

                val updatedEntity = candidateWithoutTimestamp.copy(
                    updatedAt = update.updatedAt ?: defaultUpdatedAt
                )
                val rowsUpdated = sessionDao.updateSession(updatedEntity)
                if (rowsUpdated == 0) {
                    throw SessionNotFoundException(sessionId)
                }
                updatedEntity.toDomain()
            }
        }
    }

    override suspend fun appendSamples(
        sessionId: String,
        samples: List<NewGpsSample>,
        updatedAt: Long
    ): BatchSampleInsertResult {
        return wrapDatabaseErrors("append GPS samples to session '$sessionId'") {
            database.withTransaction {
                val session = sessionDao.getSessionById(sessionId)
                    ?: throw SessionNotFoundException(sessionId)

                if (samples.isEmpty()) {
                    val existingCount = sampleDao.getSampleCountForSession(sessionId)
                    return@withTransaction BatchSampleInsertResult(
                        insertedSampleIds = emptyList(),
                        insertedCount = 0,
                        skippedCount = 0,
                        totalSessionSampleCount = existingCount
                    )
                }

                var nextOrdinal = (sampleDao.getMaxOrdinalForSession(sessionId) ?: -1) + 1
                val entities = ArrayList<GpsSampleEntity>(samples.size)
                for (sample in samples) {
                    val assignedOrdinal = sample.ordinal ?: nextOrdinal++
                    if (sample.ordinal != null && sample.ordinal >= nextOrdinal) {
                        nextOrdinal = sample.ordinal + 1
                    }
                    val assignedKey = sample.sampleKey ?: buildSampleKey(sessionId, assignedOrdinal)
                    entities.add(sample.toEntity(sessionId, assignedOrdinal, assignedKey))
                }

                val rowIds = sampleDao.insertSamples(entities)
                val insertedIndices = ArrayList<Int>(rowIds.size)
                val insertedRowIds = ArrayList<Long>(rowIds.size)
                for (i in rowIds.indices) {
                    if (rowIds[i] > 0L) {
                        insertedIndices.add(i)
                        insertedRowIds.add(rowIds[i])
                    }
                }

                val totalCount = sampleDao.getSampleCountForSession(sessionId)
                if (insertedRowIds.isNotEmpty()) {
                    val earliestInserted = insertedIndices
                        .map { entities[it] }
                        .minWith(compareBy<GpsSampleEntity>({ it.timestamp }, { it.ordinal ?: Int.MAX_VALUE }))
                    val earliestSessionSample = sampleDao.getEarliestSampleForSession(sessionId)
                    val resolvedStart = earliestSessionSample ?: earliestInserted
                    val latestSessionSample = sampleDao.getLatestSampleForSession(sessionId)
                    val latestInserted = insertedIndices
                        .map { entities[it] }
                        .maxWith(compareBy<GpsSampleEntity>({ it.timestamp }, { it.ordinal ?: Int.MIN_VALUE }))
                    val resolvedEnd = latestSessionSample ?: latestInserted
                    val latestCaptureAt = maxOf(
                        session.checkpointCaptureAt ?: Long.MIN_VALUE,
                        insertedIndices.maxOf { entities[it].capturedAt }
                    )
                    sessionDao.updateSampleCheckpoint(
                        sessionId = sessionId,
                        sampleCount = totalCount,
                        sampleRevision = maxOf(session.sampleRevision, totalCount),
                        checkpointCaptureAt = latestCaptureAt,
                        updatedAt = updatedAt,
                        startLatitude = resolvedStart.latitude,
                        startLongitude = resolvedStart.longitude,
                        endLatitude = resolvedEnd.latitude,
                        endLongitude = resolvedEnd.longitude
                    )
                }

                BatchSampleInsertResult(
                    insertedSampleIds = insertedRowIds,
                    insertedCount = insertedRowIds.size,
                    skippedCount = samples.size - insertedRowIds.size,
                    totalSessionSampleCount = totalCount
                )
            }
        }
    }

    override suspend fun getSamplesForSessionChronological(sessionId: String): List<GpsSampleRecord> {
        return wrapDatabaseErrors("load samples for session '$sessionId'") {
            sampleDao.getSamplesForSessionChronological(sessionId).map { it.toDomain() }
        }
    }

    override suspend fun getSamplesForSessionAfterId(
        sessionId: String,
        afterSampleId: Long
    ): List<GpsSampleRecord> {
        return wrapDatabaseErrors("load samples after id $afterSampleId for session '$sessionId'") {
            sampleDao.getSamplesForSessionAfterId(sessionId, afterSampleId).map { it.toDomain() }
        }
    }

    override suspend fun getSamplesPageForSession(
        sessionId: String,
        afterSampleId: Long,
        limit: Int
    ): GpsSamplePage {
        return wrapDatabaseErrors("load sample page after id $afterSampleId for session '$sessionId'") {
            database.withTransaction {
                sessionDao.getSessionById(sessionId) ?: throw SessionNotFoundException(sessionId)
                val rows = sampleDao.getSamplesForSessionPageAfterId(
                    sessionId = sessionId,
                    afterSampleId = afterSampleId,
                    limit = limit + 1
                )
                val hasMore = rows.size > limit
                val pageEntities = if (hasMore) rows.subList(0, limit) else rows
                val nextAfterSampleId = pageEntities.maxOfOrNull { it.id } ?: afterSampleId
                val chronological = pageEntities
                    .map { it.toDomain() }
                    .sortedWith(
                        compareBy<GpsSampleRecord>(
                            { it.timestamp },
                            { it.ordinal ?: Int.MAX_VALUE },
                            { it.id }
                        )
                    )
                GpsSamplePage(
                    sessionId = sessionId,
                    afterSampleId = afterSampleId,
                    nextAfterSampleId = nextAfterSampleId,
                    hasMore = hasMore,
                    samples = chronological
                )
            }
        }
    }

    override suspend fun getSamplesForSessionInTimeRange(
        sessionId: String,
        fromTimestampMs: Long,
        toTimestampMs: Long
    ): List<GpsSampleRecord> {
        return wrapDatabaseErrors("load samples in time range for session '$sessionId'") {
            sampleDao.getSamplesForSessionInTimeRange(sessionId, fromTimestampMs, toTimestampMs)
                .map { it.toDomain() }
        }
    }

    override suspend fun getSampleCountForSession(sessionId: String): Int {
        return wrapDatabaseErrors("count samples for session '$sessionId'") {
            sampleDao.getSampleCountForSession(sessionId)
        }
    }

    override suspend fun getLatestSampleForSession(sessionId: String): GpsSampleRecord? {
        return wrapDatabaseErrors("load latest sample for session '$sessionId'") {
            sampleDao.getLatestSampleForSession(sessionId)?.toDomain()
        }
    }

    override suspend fun deleteSession(sessionId: String, allowActive: Boolean): Boolean {
        return wrapDatabaseErrors("delete session '$sessionId'") {
            database.withTransaction {
                val existing = sessionDao.getSessionById(sessionId) ?: return@withTransaction false
                if (existing.status.isUnfinished && !allowActive) {
                    throw SessionConflictException(
                        "Cannot delete active or finalizing tracking session '$sessionId'."
                    )
                }
                sessionDao.deleteSessionById(sessionId) > 0
            }
        }
    }

    private inline fun <T> wrapDatabaseErrors(action: String, block: () -> T): T {
        try {
            return block()
        } catch (e: TrackingStorageException) {
            throw e
        } catch (e: SQLiteConstraintException) {
            throw SessionConflictException("Constraint violation while attempting to $action.", e)
        } catch (e: SQLiteException) {
            throw TrackingDatabaseException("SQLite error while attempting to $action.", e)
        }
    }

    companion object {
        internal fun buildSampleKey(sessionId: String, ordinal: Int): String {
            return "journey:$sessionId:$ordinal"
        }
    }
}
