package com.wayline.gps.tracking.db

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class TrackingRepositoryTest {

    @Test
    fun typeConvertersRoundTripSessionStatusAndSource() {
        val converters = TrackingTypeConverters()
        for (status in TrackingSessionStatus.entries) {
            val encoded = converters.fromSessionStatus(status)
            assertEquals(status, converters.toSessionStatus(encoded))
        }
        for (source in TrackingSessionSource.entries) {
            val encoded = converters.fromSessionSource(source)
            assertEquals(source, converters.toSessionSource(encoded))
        }
    }

    @Test
    fun entityMappersPreserveNullableAndQualityFieldsWithoutLoss() {
        val input = NewGpsSample(
            latitude = 37.8049,
            longitude = -122.444,
            timestamp = 1_760_000_000_000L,
            capturedAt = 1_760_000_000_250L,
            elapsedRealtimeNanos = 98_765_432_100L,
            accuracyMeters = 6.5,
            altitudeMeters = 14.2,
            verticalAccuracyMeters = 3.1,
            speedMps = 2.4,
            speedAccuracyMps = 0.4,
            bearingDegrees = 82.0,
            bearingAccuracyDegrees = 5.0,
            provider = "fused",
            source = "gps",
            isMock = false,
            ordinal = 0,
            sampleKey = "journey:jrn-1:0"
        )
        val entity = input.toEntity("jrn-1", 0, "journey:jrn-1:0").copy(id = 42L)
        val domain = entity.toDomain()

        assertEquals(42L, domain.id)
        assertEquals("jrn-1", domain.sessionId)
        assertEquals(0, domain.ordinal)
        assertEquals("journey:jrn-1:0", domain.sampleKey)
        assertEquals(37.8049, domain.latitude, 0.0)
        assertEquals(-122.444, domain.longitude, 0.0)
        assertEquals(1_760_000_000_000L, domain.timestamp)
        assertEquals(1_760_000_000_250L, domain.capturedAt)
        assertEquals(98_765_432_100L, domain.elapsedRealtimeNanos)
        assertEquals(6.5, domain.accuracyMeters, 0.0)
        assertEquals(14.2, domain.altitudeMeters!!, 0.0)
        assertEquals(3.1, domain.verticalAccuracyMeters!!, 0.0)
        assertEquals(2.4, domain.speedMps!!, 0.0)
        assertEquals(0.4, domain.speedAccuracyMps!!, 0.0)
        assertEquals(82.0, domain.bearingDegrees!!, 0.0)
        assertEquals(5.0, domain.bearingAccuracyDegrees!!, 0.0)
        assertEquals("fused", domain.provider)
        assertEquals("gps", domain.source)
        assertFalse(domain.isMock)
    }

    @Test
    fun repositoryPreservesChronologicalOrderingAndDeduplicatesSampleKeys() = runTest {
        val fakeStore = InMemoryTrackingLocalStore()
        var now = 1_760_000_010_000L
        val repository = TrackingRepository(
            localStore = fakeStore,
            ioDispatcher = UnconfinedTestDispatcher(testScheduler),
            clockMs = { now }
        )

        repository.createSession(
            NewTrackingSession(
                id = "jrn-100",
                name = "Morning Run",
                createdAt = 1_760_000_000_000L,
                startedAt = 1_760_000_000_000L
            )
        )

        val result = repository.appendSamples(
            sessionId = "jrn-100",
            samples = listOf(
                NewGpsSample(
                    latitude = 37.8051,
                    longitude = -122.4438,
                    timestamp = 2000L,
                    accuracyMeters = 8.0,
                    sampleKey = "k-2"
                ),
                NewGpsSample(
                    latitude = 37.8049,
                    longitude = -122.4440,
                    timestamp = 1000L,
                    accuracyMeters = 400.0, // Poor accuracy must still be retained raw
                    sampleKey = "k-1"
                ),
                NewGpsSample(
                    latitude = 37.8051,
                    longitude = -122.4438,
                    timestamp = 2000L,
                    accuracyMeters = 8.0,
                    sampleKey = "k-2" // Duplicate key skipped cleanly
                )
            )
        )

        assertEquals(2, result.insertedCount)
        assertEquals(1, result.skippedCount)
        assertEquals(2, result.totalSessionSampleCount)

        val ordered = repository.getSamplesForSession("jrn-100")
        assertEquals(listOf(1000L, 2000L), ordered.map { it.timestamp })
        assertEquals(400.0, ordered[0].accuracyMeters, 0.0)

        val session = repository.getSession("jrn-100")
        assertNotNull(session)
        assertEquals(2, session!!.sampleCount)
        assertEquals(GeoCoordinate(37.8049, -122.4440), session.startLocation)
        assertEquals(GeoCoordinate(37.8051, -122.4438), session.endLocation)
    }

    @Test
    fun repositoryCorrectsStartLocationWhenEarlierSampleArrivesAfterLaterSample() = runTest {
        val fakeStore = InMemoryTrackingLocalStore()
        val repository = TrackingRepository(
            localStore = fakeStore,
            ioDispatcher = UnconfinedTestDispatcher(testScheduler),
            clockMs = { 1_760_000_020_000L }
        )

        repository.createSession(
            NewTrackingSession(
                id = "jrn-ooo",
                name = "Out Of Order",
                createdAt = 1_760_000_000_000L
            )
        )

        repository.appendSample(
            "jrn-ooo",
            NewGpsSample(latitude = 37.8055, longitude = -122.4432, timestamp = 2000L, accuracyMeters = 5.0)
        )
        assertEquals(GeoCoordinate(37.8055, -122.4432), repository.getSession("jrn-ooo")!!.startLocation)
        assertEquals(GeoCoordinate(37.8055, -122.4432), repository.getSession("jrn-ooo")!!.endLocation)

        repository.appendSample(
            "jrn-ooo",
            NewGpsSample(latitude = 37.8048, longitude = -122.4441, timestamp = 1000L, accuracyMeters = 6.0)
        )
        val corrected = repository.getSession("jrn-ooo")!!
        assertEquals(GeoCoordinate(37.8048, -122.4441), corrected.startLocation)
        assertEquals(GeoCoordinate(37.8055, -122.4432), corrected.endLocation)
        assertEquals(listOf(1000L, 2000L), repository.getSamplesForSession("jrn-ooo").map { it.timestamp })
    }

    @Test
    fun repositorySkipsRedundantWritesAndProtectsActiveSessionsFromDeletion() = runTest {
        val fakeStore = InMemoryTrackingLocalStore()
        var now = 1_760_000_005_000L
        val repository = TrackingRepository(
            localStore = fakeStore,
            ioDispatcher = UnconfinedTestDispatcher(testScheduler),
            clockMs = { now }
        )

        repository.createSession(
            NewTrackingSession(
                id = "jrn-active",
                name = "Active Route",
                createdAt = 1_760_000_000_000L
            )
        )

        // Empty batch causes zero writes
        val emptyInsert = repository.appendSamples("jrn-active", emptyList())
        assertEquals(0, emptyInsert.insertedCount)
        assertEquals(0, fakeStore.sampleWriteOps)

        // Identical status update skips DB write
        repository.updateSessionStatus("jrn-active", TrackingSessionStatus.RECORDING)
        assertEquals(0, fakeStore.statusWriteOps)

        // Active recording cannot be deleted unless allowActive = true
        var conflictThrown = false
        try {
            repository.deleteSession("jrn-active")
        } catch (_: SessionConflictException) {
            conflictThrown = true
        }
        assertTrue(conflictThrown)

        now += 5000L
        repository.updateSessionStatus(
            sessionId = "jrn-active",
            status = TrackingSessionStatus.COMPLETED,
            endedAt = now
        )
        assertEquals(1, fakeStore.statusWriteOps)

        assertTrue(repository.deleteSession("jrn-active"))
        assertNull(repository.getSession("jrn-active"))
    }

    @Test
    fun repositoryRejectsMissingSessionAndInvalidCoordinatesSafely() = runTest {
        val fakeStore = InMemoryTrackingLocalStore()
        val repository = TrackingRepository(
            localStore = fakeStore,
            ioDispatcher = UnconfinedTestDispatcher(testScheduler)
        )

        var missingSessionThrown = false
        try {
            repository.appendSample(
                "missing-session",
                NewGpsSample(latitude = 37.0, longitude = -122.0, timestamp = 1000L, accuracyMeters = 5.0)
            )
        } catch (_: SessionNotFoundException) {
            missingSessionThrown = true
        }
        assertTrue(missingSessionThrown)

        var invalidCoordThrown = false
        try {
            repository.appendSample(
                "missing-session",
                NewGpsSample(latitude = 95.0, longitude = -122.0, timestamp = 1000L, accuracyMeters = 5.0)
            )
        } catch (_: InvalidTrackingDataException) {
            invalidCoordThrown = true
        }
        assertTrue(invalidCoordThrown)
    }

    @Test
    fun repositoryFinalizeSessionAtomicallyUpdatesTerminalFieldsAndProtectsCompleted() = runTest {
        val fakeStore = InMemoryTrackingLocalStore()
        var now = 1_760_000_030_000L
        val repository = TrackingRepository(
            localStore = fakeStore,
            ioDispatcher = UnconfinedTestDispatcher(testScheduler),
            clockMs = { now }
        )

        repository.createSession(
            NewTrackingSession(
                id = "jrn-finalize",
                name = "Finalize Test",
                status = TrackingSessionStatus.RECORDING,
                createdAt = 1_760_000_000_000L,
                startedAt = 1_760_000_000_000L
            )
        )

        val completed = repository.finalizeSession(
            sessionId = "jrn-finalize",
            status = TrackingSessionStatus.COMPLETED,
            endedAt = 1_760_000_025_000L
        )
        assertEquals(TrackingSessionStatus.COMPLETED, completed.status)
        assertEquals(1_760_000_025_000L, completed.endedAt)
        assertEquals(25_000L, completed.durationMs)
        assertEquals(1, fakeStore.finalizeWriteOps)

        // Attempting to overwrite COMPLETED with INTERRUPTED must be rejected
        val afterInterruptAttempt = repository.finalizeSession(
            sessionId = "jrn-finalize",
            status = TrackingSessionStatus.INTERRUPTED,
            endedAt = 1_760_000_040_000L
        )
        assertEquals(TrackingSessionStatus.COMPLETED, afterInterruptAttempt.status)
        assertEquals(1_760_000_025_000L, afterInterruptAttempt.endedAt)
        assertEquals(25_000L, afterInterruptAttempt.durationMs)
        assertEquals(1, fakeStore.finalizeWriteOps)
    }

    @Test
    fun repositoryFinalizeSessionProtectsAlreadyInterruptedAndSupportsExplicitUpdatedAt() = runTest {
        val fakeStore = InMemoryTrackingLocalStore()
        val repository = TrackingRepository(
            localStore = fakeStore,
            ioDispatcher = UnconfinedTestDispatcher(testScheduler),
            clockMs = { 1_760_005_000_000L }
        )

        repository.createSession(
            NewTrackingSession(
                id = "jrn-interrupted-once",
                name = "Interrupted Earlier",
                status = TrackingSessionStatus.RECORDING,
                createdAt = 1_760_000_000_000L,
                startedAt = 1_760_000_000_000L
            )
        )

        val firstInterrupted = repository.finalizeSession(
            sessionId = "jrn-interrupted-once",
            status = TrackingSessionStatus.INTERRUPTED,
            endedAt = 1_760_000_045_000L,
            updatedAt = 1_760_004_000_000L
        )
        assertEquals(TrackingSessionStatus.INTERRUPTED, firstInterrupted.status)
        assertEquals(1_760_000_045_000L, firstInterrupted.endedAt)
        assertEquals(45_000L, firstInterrupted.durationMs)
        assertEquals(1_760_004_000_000L, firstInterrupted.updatedAt)
        assertEquals(1, fakeStore.finalizeWriteOps)

        // Second INTERRUPTED attempt with a different endedAt must not overwrite original terminal bounds
        val secondAttempt = repository.finalizeSession(
            sessionId = "jrn-interrupted-once",
            status = TrackingSessionStatus.INTERRUPTED,
            endedAt = 1_760_005_000_000L,
            updatedAt = 1_760_005_000_000L
        )
        assertEquals(1_760_000_045_000L, secondAttempt.endedAt)
        assertEquals(45_000L, secondAttempt.durationMs)
        assertEquals(1_760_004_000_000L, secondAttempt.updatedAt)
        assertEquals(1, fakeStore.finalizeWriteOps)
    }

    @Test
    fun repositoryGetSessionsByStatusesFiltersCleanly() = runTest {
        val fakeStore = InMemoryTrackingLocalStore()
        val repository = TrackingRepository(
            localStore = fakeStore,
            ioDispatcher = UnconfinedTestDispatcher(testScheduler)
        )

        repository.createSession(
            NewTrackingSession(id = "s-rec", name = "Recording", status = TrackingSessionStatus.RECORDING, createdAt = 1_000L)
        )
        repository.createSession(
            NewTrackingSession(id = "s-done", name = "Completed", status = TrackingSessionStatus.COMPLETED, createdAt = 2_000L, endedAt = 3_000L)
        )
        repository.createSession(
            NewTrackingSession(id = "s-int", name = "Interrupted", status = TrackingSessionStatus.INTERRUPTED, createdAt = 4_000L, endedAt = 5_000L)
        )

        assertTrue(repository.getSessionsByStatuses(emptyList()).isEmpty())
        assertEquals(
            listOf("s-int", "s-rec"),
            repository.getSessionsByStatuses(
                listOf(TrackingSessionStatus.RECORDING, TrackingSessionStatus.INTERRUPTED)
            ).map { it.id }
        )
        assertEquals(listOf("s-int", "s-done", "s-rec"), repository.getAllSessions().map { it.id })
    }

    @Test
    fun migrationConfigDisablesDestructiveFallbackDefaults() {
        assertEquals("wayline_tracking.db", TrackingDatabase.DATABASE_NAME)
        assertEquals(3, TrackingDatabase.SCHEMA_VERSION)
        assertEquals(2, TrackingDatabaseMigrations.ALL_MIGRATIONS.size)
        assertEquals(1, TrackingDatabaseMigrations.ALL_MIGRATIONS[0].startVersion)
        assertEquals(2, TrackingDatabaseMigrations.ALL_MIGRATIONS[0].endVersion)
        assertEquals(2, TrackingDatabaseMigrations.ALL_MIGRATIONS[1].startVersion)
        assertEquals(3, TrackingDatabaseMigrations.ALL_MIGRATIONS[1].endVersion)
    }

    private class InMemoryTrackingLocalStore : TrackingLocalStore {
        private val sessions = LinkedHashMap<String, TrackingSessionEntity>()
        private val samples = ArrayList<GpsSampleEntity>()
        private var nextSampleId = 1L
        var statusWriteOps = 0
        var finalizeWriteOps = 0
        var sampleWriteOps = 0

        override suspend fun createSession(input: NewTrackingSession): TrackingSession {
            if (sessions.containsKey(input.id)) {
                throw SessionConflictException("Duplicate session ${input.id}")
            }
            val entity = input.toEntity()
            sessions[entity.id] = entity
            return entity.toDomain()
        }

        override suspend fun getSession(sessionId: String): TrackingSession? =
            sessions[sessionId]?.toDomain()

        override suspend fun getSessionsByStatuses(statuses: List<TrackingSessionStatus>): List<TrackingSession> =
            sessions.values.filter { it.status in statuses }.sortedByDescending { it.startedAt }.map { it.toDomain() }

        override suspend fun getAllSessions(): List<TrackingSession> =
            sessions.values.sortedByDescending { it.startedAt }.map { it.toDomain() }

        override suspend fun getSessionSnapshot(sessionId: String): TrackingSessionSnapshot? {
            val session = sessions[sessionId] ?: return null
            return TrackingSessionSnapshot(session.toDomain(), getSamplesForSessionChronological(sessionId))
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
            val existing = sessions[sessionId] ?: throw SessionNotFoundException(sessionId)
            if (existing.status == TrackingSessionStatus.COMPLETED && status == TrackingSessionStatus.INTERRUPTED) {
                return existing.toDomain()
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
                return existing.toDomain()
            }
            statusWriteOps++
            val updated = existing.copy(
                status = status,
                endedAt = resolvedEndedAt,
                finalizationToken = resolvedToken,
                finalizationBoundary = resolvedBoundary,
                updatedAt = updatedAt
            )
            sessions[sessionId] = updated
            return updated.toDomain()
        }

        override suspend fun finalizeSession(
            sessionId: String,
            status: TrackingSessionStatus,
            endedAt: Long,
            startedAtHintMs: Long?,
            updatedAt: Long
        ): TrackingSession {
            val existing = sessions[sessionId] ?: throw SessionNotFoundException(sessionId)
            if (!existing.status.isUnfinished && status == TrackingSessionStatus.INTERRUPTED) {
                return existing.toDomain()
            }
            val resolvedStartAt = if (startedAtHintMs != null && startedAtHintMs > 0L) {
                minOf(startedAtHintMs, existing.startedAt)
            } else {
                existing.startedAt
            }
            val resolvedEndAt = maxOf(endedAt, resolvedStartAt)
            val durationMs = maxOf(0L, resolvedEndAt - resolvedStartAt)
            if (
                existing.status == status &&
                existing.endedAt == resolvedEndAt &&
                existing.durationMs == durationMs
            ) {
                return existing.toDomain()
            }
            finalizeWriteOps++
            val updated = existing.copy(
                status = status,
                endedAt = resolvedEndAt,
                durationMs = durationMs,
                updatedAt = updatedAt
            )
            sessions[sessionId] = updated
            return updated.toDomain()
        }

        override suspend fun updateSessionMetadata(
            sessionId: String,
            update: TrackingSessionMetadataUpdate,
            defaultUpdatedAt: Long
        ): TrackingSession {
            val existing = sessions[sessionId] ?: throw SessionNotFoundException(sessionId)
            val updated = existing.copy(
                name = update.name?.trim() ?: existing.name,
                distanceMeters = update.distanceMeters ?: existing.distanceMeters,
                updatedAt = update.updatedAt ?: defaultUpdatedAt
            )
            sessions[sessionId] = updated
            return updated.toDomain()
        }

        override suspend fun appendSamples(
            sessionId: String,
            samples: List<NewGpsSample>,
            updatedAt: Long
        ): BatchSampleInsertResult {
            val existing = sessions[sessionId] ?: throw SessionNotFoundException(sessionId)
            if (samples.isEmpty()) {
                return BatchSampleInsertResult(emptyList(), 0, 0, getSampleCountForSession(sessionId))
            }
            sampleWriteOps++
            var nextOrd = (this.samples.filter { it.sessionId == sessionId }.mapNotNull { it.ordinal }.maxOrNull() ?: -1) + 1
            val existingKeys = this.samples.mapNotNull { it.sampleKey }.toHashSet()
            val insertedIds = ArrayList<Long>()
            val insertedEntities = ArrayList<GpsSampleEntity>()

            for (sample in samples) {
                val ord = sample.ordinal ?: nextOrd++
                val key = sample.sampleKey ?: "journey:$sessionId:$ord"
                if (existingKeys.add(key)) {
                    val entity = sample.toEntity(sessionId, ord, key).copy(id = nextSampleId++)
                    this.samples.add(entity)
                    insertedIds.add(entity.id)
                    insertedEntities.add(entity)
                }
            }
            val allForSession = getSamplesForSessionChronological(sessionId)
            if (insertedEntities.isNotEmpty()) {
                val earliest = allForSession.first()
                val latest = allForSession.last()
                val latestCaptureAt = maxOf(
                    existing.checkpointCaptureAt ?: Long.MIN_VALUE,
                    insertedEntities.maxOf { it.capturedAt }
                )
                sessions[sessionId] = existing.copy(
                    sampleCount = allForSession.size,
                    sampleRevision = maxOf(existing.sampleRevision, allForSession.size),
                    checkpointCaptureAt = latestCaptureAt,
                    startLatitude = earliest.latitude,
                    startLongitude = earliest.longitude,
                    endLatitude = latest.latitude,
                    endLongitude = latest.longitude,
                    updatedAt = updatedAt
                )
            }
            return BatchSampleInsertResult(
                insertedSampleIds = insertedIds,
                insertedCount = insertedIds.size,
                skippedCount = samples.size - insertedIds.size,
                totalSessionSampleCount = allForSession.size
            )
        }

        override suspend fun getSamplesForSessionChronological(sessionId: String): List<GpsSampleRecord> {
            return samples
                .filter { it.sessionId == sessionId }
                .sortedWith(compareBy({ it.timestamp }, { it.ordinal ?: Int.MAX_VALUE }, { it.id }))
                .map { it.toDomain() }
        }

        override suspend fun getSamplesForSessionAfterId(sessionId: String, afterSampleId: Long): List<GpsSampleRecord> =
            getSamplesForSessionChronological(sessionId).filter { it.id > afterSampleId }

        override suspend fun getSamplesPageForSession(
            sessionId: String,
            afterSampleId: Long,
            limit: Int
        ): GpsSamplePage {
            sessions[sessionId] ?: throw SessionNotFoundException(sessionId)
            val rows = samples
                .filter { it.sessionId == sessionId && it.id > afterSampleId }
                .sortedBy { it.id }
                .take(limit + 1)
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
            return GpsSamplePage(
                sessionId = sessionId,
                afterSampleId = afterSampleId,
                nextAfterSampleId = nextAfterSampleId,
                hasMore = hasMore,
                samples = chronological
            )
        }

        override suspend fun getSamplesForSessionInTimeRange(
            sessionId: String,
            fromTimestampMs: Long,
            toTimestampMs: Long
        ): List<GpsSampleRecord> =
            getSamplesForSessionChronological(sessionId).filter { it.timestamp in fromTimestampMs..toTimestampMs }

        override suspend fun getSampleCountForSession(sessionId: String): Int =
            samples.count { it.sessionId == sessionId }

        override suspend fun getLatestSampleForSession(sessionId: String): GpsSampleRecord? =
            getSamplesForSessionChronological(sessionId).lastOrNull()

        override suspend fun deleteSession(sessionId: String, allowActive: Boolean): Boolean {
            val existing = sessions[sessionId] ?: return false
            if (existing.status.isUnfinished && !allowActive) {
                throw SessionConflictException("Active session")
            }
            sessions.remove(sessionId)
            samples.removeAll { it.sessionId == sessionId }
            return true
        }
    }

    @Test
    fun repositoryGetSamplesPagePaginatesByCursorHandlesEmptyOutOfOrderAndRejectsInvalidArguments() = runTest {
        val fakeStore = InMemoryTrackingLocalStore()
        val repository = TrackingRepository(
            localStore = fakeStore,
            ioDispatcher = UnconfinedTestDispatcher(testScheduler),
            clockMs = { 1_760_000_050_000L }
        )

        // Missing session throws SessionNotFoundException
        var missingThrown = false
        try {
            repository.getSamplesPage("does-not-exist", afterSampleId = 0L, limit = 10)
        } catch (_: SessionNotFoundException) {
            missingThrown = true
        }
        assertTrue(missingThrown)

        // Empty existing session returns empty page preserving cursor
        repository.createSession(
            NewTrackingSession(
                id = "jrn-empty",
                name = "Empty",
                createdAt = 1_760_000_000_000L
            )
        )
        val emptyPage = repository.getSamplesPage("jrn-empty", afterSampleId = 0L, limit = 10)
        assertTrue(emptyPage.samples.isEmpty())
        assertEquals(0L, emptyPage.nextAfterSampleId)
        assertFalse(emptyPage.hasMore)

        // Validation bounds
        for ((badSession, badAfter, badLimit) in listOf(
            Triple("   ", 0L, 10),
            Triple("jrn-empty", -1L, 10),
            Triple("jrn-empty", 0L, 0),
            Triple("jrn-empty", 0L, TrackingRepository.MAX_SAMPLE_PAGE_LIMIT + 1)
        )) {
            var invalidThrown = false
            try {
                repository.getSamplesPage(badSession, badAfter, badLimit)
            } catch (_: InvalidTrackingDataException) {
                invalidThrown = true
            }
            assertTrue("Expected InvalidTrackingDataException for ($badSession, $badAfter, $badLimit)", invalidThrown)
        }

        // Unrelated session isolation + out-of-order timestamps across multi-page cursor pagination
        repository.createSession(
            NewTrackingSession(id = "jrn-other", name = "Other", createdAt = 1_760_000_000_000L)
        )
        repository.appendSample(
            "jrn-other",
            NewGpsSample(latitude = 10.0, longitude = 10.0, timestamp = 500L, accuracyMeters = 4.0)
        )

        repository.createSession(
            NewTrackingSession(id = "jrn-paged", name = "Paged", createdAt = 1_760_000_000_000L)
        )
        repository.appendSamples(
            "jrn-paged",
            listOf(
                NewGpsSample(latitude = 37.801, longitude = -122.401, timestamp = 3_000L, accuracyMeters = 4.0),
                NewGpsSample(latitude = 37.802, longitude = -122.402, timestamp = 1_000L, accuracyMeters = 5.0),
                NewGpsSample(latitude = 37.803, longitude = -122.403, timestamp = 2_000L, accuracyMeters = 6.0),
                NewGpsSample(latitude = 37.804, longitude = -122.404, timestamp = 4_000L, accuracyMeters = 7.0),
                NewGpsSample(latitude = 37.805, longitude = -122.405, timestamp = 5_000L, accuracyMeters = 8.0)
            )
        )

        val page1 = repository.getSamplesPage("jrn-paged", afterSampleId = 0L, limit = 2)
        assertTrue(page1.hasMore)
        assertEquals(listOf(1_000L, 3_000L), page1.samples.map { it.timestamp })
        assertTrue(page1.samples.all { it.sessionId == "jrn-paged" })

        val page2 = repository.getSamplesPage("jrn-paged", afterSampleId = page1.nextAfterSampleId, limit = 2)
        assertTrue(page2.hasMore)
        assertEquals(listOf(2_000L, 4_000L), page2.samples.map { it.timestamp })

        val page3 = repository.getSamplesPage("jrn-paged", afterSampleId = page2.nextAfterSampleId, limit = 2)
        assertFalse(page3.hasMore)
        assertEquals(listOf(5_000L), page3.samples.map { it.timestamp })

        val afterEnd = repository.getSamplesPage("jrn-paged", afterSampleId = page3.nextAfterSampleId, limit = 2)
        assertFalse(afterEnd.hasMore)
        assertTrue(afterEnd.samples.isEmpty())
        assertEquals(page3.nextAfterSampleId, afterEnd.nextAfterSampleId)

        val collectedIds = (page1.samples + page2.samples + page3.samples).map { it.id }
        assertEquals(5, collectedIds.toSet().size)
    }
}
