package com.wayline.gps.tracking.db

import android.content.Context
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * Coroutine-safe repository for durable native GPS tracking sessions and raw samples.
 * Exposes domain models only and hides Room/DAO implementation details.
 */
class TrackingRepository internal constructor(
    private val localStore: TrackingLocalStore,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val clockMs: () -> Long = { System.currentTimeMillis() }
) {

    constructor(
        database: TrackingDatabase,
        ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
        clockMs: () -> Long = { System.currentTimeMillis() }
    ) : this(
        localStore = RoomTrackingLocalStore(database),
        ioDispatcher = ioDispatcher,
        clockMs = clockMs
    )

    suspend fun createSession(input: NewTrackingSession): TrackingSession {
        validateNewSession(input)
        return withContext(ioDispatcher) {
            localStore.createSession(input)
        }
    }

    suspend fun getSession(sessionId: String): TrackingSession? {
        val id = requireValidSessionId(sessionId)
        return withContext(ioDispatcher) {
            localStore.getSession(id)
        }
    }

    suspend fun getUnfinishedSessions(): List<TrackingSession> {
        return withContext(ioDispatcher) {
            localStore.getSessionsByStatuses(
                listOf(TrackingSessionStatus.RECORDING, TrackingSessionStatus.FINALIZING)
            )
        }
    }

    suspend fun getAllSessions(): List<TrackingSession> {
        return withContext(ioDispatcher) {
            localStore.getAllSessions()
        }
    }

    suspend fun getSessionsByStatuses(statuses: List<TrackingSessionStatus>): List<TrackingSession> {
        if (statuses.isEmpty()) return emptyList()
        return withContext(ioDispatcher) {
            localStore.getSessionsByStatuses(statuses)
        }
    }

    suspend fun getSessionSnapshot(sessionId: String): TrackingSessionSnapshot? {
        val id = requireValidSessionId(sessionId)
        return withContext(ioDispatcher) {
            localStore.getSessionSnapshot(id)
        }
    }

    suspend fun updateSessionStatus(
        sessionId: String,
        status: TrackingSessionStatus,
        endedAt: Long? = null,
        clearEndedAt: Boolean = false,
        finalizationToken: String? = null,
        clearFinalizationToken: Boolean = false,
        finalizationBoundary: Long? = null
    ): TrackingSession {
        val id = requireValidSessionId(sessionId)
        if (endedAt != null && endedAt <= 0L) {
            throw InvalidTrackingDataException("Session endedAt must be positive when provided.")
        }
        if (finalizationBoundary != null && finalizationBoundary <= 0L) {
            throw InvalidTrackingDataException("Session finalizationBoundary must be positive when provided.")
        }
        return withContext(ioDispatcher) {
            localStore.updateSessionStatus(
                sessionId = id,
                status = status,
                endedAt = endedAt,
                clearEndedAt = clearEndedAt,
                finalizationToken = finalizationToken,
                clearFinalizationToken = clearFinalizationToken,
                finalizationBoundary = finalizationBoundary,
                updatedAt = clockMs()
            )
        }
    }

    suspend fun finalizeSession(
        sessionId: String,
        status: TrackingSessionStatus,
        endedAt: Long = clockMs(),
        startedAtHintMs: Long? = null,
        updatedAt: Long = endedAt
    ): TrackingSession {
        val id = requireValidSessionId(sessionId)
        if (status != TrackingSessionStatus.COMPLETED && status != TrackingSessionStatus.INTERRUPTED) {
            throw InvalidTrackingDataException(
                "finalizeSession requires COMPLETED or INTERRUPTED status (was '${status.wireValue}')."
            )
        }
        if (endedAt <= 0L) {
            throw InvalidTrackingDataException("Session endedAt must be positive when finalizing.")
        }
        if (updatedAt <= 0L) {
            throw InvalidTrackingDataException("Session updatedAt must be positive when finalizing.")
        }
        return withContext(ioDispatcher) {
            localStore.finalizeSession(
                sessionId = id,
                status = status,
                endedAt = endedAt,
                startedAtHintMs = startedAtHintMs,
                updatedAt = updatedAt
            )
        }
    }

    suspend fun updateSessionMetadata(
        sessionId: String,
        update: TrackingSessionMetadataUpdate
    ): TrackingSession {
        val id = requireValidSessionId(sessionId)
        validateMetadataUpdate(update)
        return withContext(ioDispatcher) {
            localStore.updateSessionMetadata(
                sessionId = id,
                update = update,
                defaultUpdatedAt = clockMs()
            )
        }
    }

    suspend fun appendSample(sessionId: String, sample: NewGpsSample): BatchSampleInsertResult {
        return appendSamples(sessionId, listOf(sample))
    }

    suspend fun appendSamples(
        sessionId: String,
        samples: List<NewGpsSample>
    ): BatchSampleInsertResult {
        val id = requireValidSessionId(sessionId)
        for (sample in samples) {
            validateNewSample(sample)
        }
        return withContext(ioDispatcher) {
            localStore.appendSamples(
                sessionId = id,
                samples = samples,
                updatedAt = clockMs()
            )
        }
    }

    suspend fun getSamplesForSession(sessionId: String): List<GpsSampleRecord> {
        val id = requireValidSessionId(sessionId)
        return withContext(ioDispatcher) {
            localStore.getSamplesForSessionChronological(id)
        }
    }

    suspend fun getSamplesForSessionAfterId(
        sessionId: String,
        afterSampleId: Long
    ): List<GpsSampleRecord> {
        val id = requireValidSessionId(sessionId)
        if (afterSampleId < 0L) {
            throw InvalidTrackingDataException("afterSampleId must be non-negative.")
        }
        return withContext(ioDispatcher) {
            localStore.getSamplesForSessionAfterId(id, afterSampleId)
        }
    }

    suspend fun getSamplesPage(
        sessionId: String,
        afterSampleId: Long = 0L,
        limit: Int = DEFAULT_SAMPLE_PAGE_LIMIT
    ): GpsSamplePage {
        val id = requireValidSessionId(sessionId)
        if (afterSampleId < 0L) {
            throw InvalidTrackingDataException("afterSampleId must be non-negative.")
        }
        if (limit !in 1..MAX_SAMPLE_PAGE_LIMIT) {
            throw InvalidTrackingDataException(
                "limit must be between 1 and $MAX_SAMPLE_PAGE_LIMIT (was $limit)."
            )
        }
        return withContext(ioDispatcher) {
            localStore.getSamplesPageForSession(id, afterSampleId, limit)
        }
    }

    suspend fun getSamplesForSessionInTimeRange(
        sessionId: String,
        fromTimestampMs: Long,
        toTimestampMs: Long
    ): List<GpsSampleRecord> {
        val id = requireValidSessionId(sessionId)
        if (toTimestampMs < fromTimestampMs) {
            throw InvalidTrackingDataException("toTimestampMs must be >= fromTimestampMs.")
        }
        return withContext(ioDispatcher) {
            localStore.getSamplesForSessionInTimeRange(id, fromTimestampMs, toTimestampMs)
        }
    }

    suspend fun getSampleCount(sessionId: String): Int {
        val id = requireValidSessionId(sessionId)
        return withContext(ioDispatcher) {
            localStore.getSampleCountForSession(id)
        }
    }

    suspend fun getLatestSample(sessionId: String): GpsSampleRecord? {
        val id = requireValidSessionId(sessionId)
        return withContext(ioDispatcher) {
            localStore.getLatestSampleForSession(id)
        }
    }

    suspend fun deleteSession(sessionId: String, allowActive: Boolean = false): Boolean {
        val id = requireValidSessionId(sessionId)
        return withContext(ioDispatcher) {
            localStore.deleteSession(id, allowActive)
        }
    }

    private fun requireValidSessionId(sessionId: String): String {
        val trimmed = sessionId.trim()
        if (trimmed.isEmpty()) {
            throw InvalidTrackingDataException("Tracking session ID must not be blank.")
        }
        return trimmed
    }

    private fun validateNewSession(input: NewTrackingSession) {
        if (input.id.trim().isEmpty()) {
            throw InvalidTrackingDataException("Tracking session ID must not be blank.")
        }
        if (input.name.trim().isEmpty()) {
            throw InvalidTrackingDataException("Tracking session name must not be blank.")
        }
        if (input.providerKind.trim().isEmpty()) {
            throw InvalidTrackingDataException("Tracking providerKind must not be blank.")
        }
        if (input.createdAt <= 0L || input.startedAt <= 0L) {
            throw InvalidTrackingDataException("Tracking session timestamps must be positive.")
        }
        if (input.endedAt != null && input.endedAt <= 0L) {
            throw InvalidTrackingDataException("Session endedAt must be positive when provided.")
        }
        if (input.durationMs < 0L) {
            throw InvalidTrackingDataException("Session durationMs must be non-negative.")
        }
        if (!input.distanceMeters.isFinite() || input.distanceMeters < 0.0) {
            throw InvalidTrackingDataException("Session distanceMeters must be finite and non-negative.")
        }
        validateCoordinate("startLocation", input.startLocation)
        validateCoordinate("endLocation", input.endLocation)
    }

    private fun validateMetadataUpdate(update: TrackingSessionMetadataUpdate) {
        if (update.name != null && update.name.trim().isEmpty()) {
            throw InvalidTrackingDataException("Session name must not be blank when updated.")
        }
        if (update.endedAt != null && update.endedAt <= 0L) {
            throw InvalidTrackingDataException("Session endedAt must be positive.")
        }
        if (update.durationMs != null && update.durationMs < 0L) {
            throw InvalidTrackingDataException("Session durationMs must be non-negative.")
        }
        if (update.distanceMeters != null && (!update.distanceMeters.isFinite() || update.distanceMeters < 0.0)) {
            throw InvalidTrackingDataException("Session distanceMeters must be finite and non-negative.")
        }
        if (update.averageSpeedMps != null && (!update.averageSpeedMps.isFinite() || update.averageSpeedMps < 0.0)) {
            throw InvalidTrackingDataException("Session averageSpeedMps must be finite and non-negative.")
        }
        if (update.maxSpeedMps != null && (!update.maxSpeedMps.isFinite() || update.maxSpeedMps < 0.0)) {
            throw InvalidTrackingDataException("Session maxSpeedMps must be finite and non-negative.")
        }
        if (update.filteredPointCount != null && update.filteredPointCount < 0) {
            throw InvalidTrackingDataException("Session filteredPointCount must be non-negative.")
        }
        validateCoordinate("startLocation", update.startLocation)
        validateCoordinate("endLocation", update.endLocation)
    }

    private fun validateNewSample(sample: NewGpsSample) {
        if (!sample.latitude.isFinite() || sample.latitude < -90.0 || sample.latitude > 90.0) {
            throw InvalidTrackingDataException("GPS sample latitude is invalid: ${sample.latitude}")
        }
        if (!sample.longitude.isFinite() || sample.longitude < -180.0 || sample.longitude > 180.0) {
            throw InvalidTrackingDataException("GPS sample longitude is invalid: ${sample.longitude}")
        }
        if (sample.timestamp <= 0L) {
            throw InvalidTrackingDataException("GPS sample timestamp must be positive.")
        }
        if (sample.capturedAt < 0L) {
            throw InvalidTrackingDataException("GPS sample capturedAt must be non-negative.")
        }
        if (!sample.accuracyMeters.isFinite() || sample.accuracyMeters < 0.0) {
            throw InvalidTrackingDataException("GPS sample accuracy must be finite and non-negative.")
        }
        if (sample.altitudeMeters != null && !sample.altitudeMeters.isFinite()) {
            throw InvalidTrackingDataException("GPS sample altitude must be finite.")
        }
        if (sample.verticalAccuracyMeters != null && (!sample.verticalAccuracyMeters.isFinite() || sample.verticalAccuracyMeters < 0.0)) {
            throw InvalidTrackingDataException("GPS sample verticalAccuracyMeters must be finite and non-negative.")
        }
        if (sample.speedMps != null && (!sample.speedMps.isFinite() || sample.speedMps < 0.0)) {
            throw InvalidTrackingDataException("GPS sample speedMps must be finite and non-negative.")
        }
        if (sample.speedAccuracyMps != null && (!sample.speedAccuracyMps.isFinite() || sample.speedAccuracyMps < 0.0)) {
            throw InvalidTrackingDataException("GPS sample speedAccuracyMps must be finite and non-negative.")
        }
        if (sample.bearingDegrees != null && (!sample.bearingDegrees.isFinite() || sample.bearingDegrees < 0.0 || sample.bearingDegrees > 360.0)) {
            throw InvalidTrackingDataException("GPS sample bearingDegrees must be within 0..360.")
        }
        if (sample.bearingAccuracyDegrees != null && (!sample.bearingAccuracyDegrees.isFinite() || sample.bearingAccuracyDegrees < 0.0)) {
            throw InvalidTrackingDataException("GPS sample bearingAccuracyDegrees must be finite and non-negative.")
        }
        if (sample.ordinal != null && sample.ordinal < 0) {
            throw InvalidTrackingDataException("GPS sample ordinal must be non-negative.")
        }
    }

    private fun validateCoordinate(label: String, coord: GeoCoordinate?) {
        if (coord == null) return
        if (!coord.latitude.isFinite() || coord.latitude < -90.0 || coord.latitude > 90.0) {
            throw InvalidTrackingDataException("$label latitude is invalid: ${coord.latitude}")
        }
        if (!coord.longitude.isFinite() || coord.longitude < -180.0 || coord.longitude > 180.0) {
            throw InvalidTrackingDataException("$label longitude is invalid: ${coord.longitude}")
        }
    }

    companion object {
        const val DEFAULT_SAMPLE_PAGE_LIMIT = 100
        const val MAX_SAMPLE_PAGE_LIMIT = 500

        fun create(context: Context): TrackingRepository {
            return TrackingRepository(TrackingDatabase.getInstance(context))
        }
    }
}
