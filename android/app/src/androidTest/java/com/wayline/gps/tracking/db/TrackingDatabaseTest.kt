package com.wayline.gps.tracking.db

import android.content.Context
import android.database.sqlite.SQLiteConstraintException
import androidx.room.Room
import androidx.room.testing.MigrationTestHelper
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.test.runTest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class TrackingDatabaseTest {

    @get:Rule
    val migrationTestHelper = MigrationTestHelper(
        InstrumentationRegistry.getInstrumentation(),
        TrackingDatabase::class.java
    )

    private lateinit var database: TrackingDatabase
    private lateinit var repository: TrackingRepository
    private lateinit var sessionDao: TrackingSessionDao
    private lateinit var sampleDao: GpsSampleDao

    @Before
    fun setUp() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        database = Room.inMemoryDatabaseBuilder(context, TrackingDatabase::class.java)
            .addMigrations(*TrackingDatabaseMigrations.ALL_MIGRATIONS)
            .allowMainThreadQueries()
            .build()
        repository = TrackingRepository(database)
        sessionDao = database.trackingSessionDao()
        sampleDao = database.gpsSampleDao()
    }

    @After
    fun tearDown() {
        database.close()
    }

    @Test
    fun schemaExportCreatesValidVersion1Database() {
        val db = migrationTestHelper.createDatabase("migration-validation.db", TrackingDatabase.SCHEMA_VERSION)
        assertEquals(TrackingDatabase.SCHEMA_VERSION, db.version)
        db.close()
    }

    @Test
    fun createAndRetrieveSessionAndUnfinishedSessions() = runTest {
        repository.createSession(
            NewTrackingSession(
                id = "jrn-rec-1",
                name = "Active Run",
                status = TrackingSessionStatus.RECORDING,
                createdAt = 1_760_000_000_000L,
                startedAt = 1_760_000_000_000L
            )
        )
        repository.createSession(
            NewTrackingSession(
                id = "jrn-done-1",
                name = "Done Run",
                status = TrackingSessionStatus.COMPLETED,
                createdAt = 1_759_999_000_000L,
                startedAt = 1_759_999_000_000L,
                endedAt = 1_759_999_500_000L
            )
        )

        val fetched = repository.getSession("jrn-rec-1")
        assertNotNull(fetched)
        assertEquals("Active Run", fetched!!.name)
        assertEquals(TrackingSessionStatus.RECORDING, fetched.status)

        val unfinished = repository.getUnfinishedSessions()
        assertEquals(listOf("jrn-rec-1"), unfinished.map { it.id })
    }

    @Test
    fun batchInsertPreservesChronologicalOrderingAndEntityRelationship() = runTest {
        repository.createSession(
            NewTrackingSession(
                id = "jrn-batch-1",
                name = "Batch Session",
                createdAt = 1_760_000_000_000L
            )
        )

        val insertResult = repository.appendSamples(
            sessionId = "jrn-batch-1",
            samples = listOf(
                NewGpsSample(
                    latitude = 37.8052,
                    longitude = -122.4437,
                    timestamp = 3000L,
                    accuracyMeters = 5.0
                ),
                NewGpsSample(
                    latitude = 37.8049,
                    longitude = -122.4440,
                    timestamp = 1000L,
                    accuracyMeters = 320.0, // Raw poor-accuracy fix retained
                    altitudeMeters = 12.5,
                    verticalAccuracyMeters = 4.0,
                    speedMps = 2.1,
                    speedAccuracyMps = 0.3,
                    bearingDegrees = 90.0,
                    bearingAccuracyDegrees = 6.0,
                    provider = "fused",
                    source = "gps"
                ),
                NewGpsSample(
                    latitude = 37.8050,
                    longitude = -122.4439,
                    timestamp = 2000L,
                    accuracyMeters = 6.0
                )
            )
        )

        assertEquals(3, insertResult.insertedCount)
        assertEquals(3, insertResult.totalSessionSampleCount)
        assertEquals(3, repository.getSampleCount("jrn-batch-1"))

        val samples = repository.getSamplesForSession("jrn-batch-1")
        assertEquals(listOf(1000L, 2000L, 3000L), samples.map { it.timestamp })
        assertEquals(320.0, samples[0].accuracyMeters, 0.0)
        assertEquals(12.5, samples[0].altitudeMeters!!, 0.0)
        assertEquals(4.0, samples[0].verticalAccuracyMeters!!, 0.0)
        assertEquals(2.1, samples[0].speedMps!!, 0.0)
        assertEquals(0.3, samples[0].speedAccuracyMps!!, 0.0)
        assertEquals(90.0, samples[0].bearingDegrees!!, 0.0)
        assertEquals(6.0, samples[0].bearingAccuracyDegrees!!, 0.0)

        val relation = sessionDao.getSessionWithSamples("jrn-batch-1")
        assertNotNull(relation)
        assertEquals(3, relation!!.samples.size)
        assertEquals(3, relation.session.sampleCount)
        assertEquals(GeoCoordinate(37.8049, -122.4440), repository.getSession("jrn-batch-1")!!.startLocation)
        assertEquals(GeoCoordinate(37.8052, -122.4437), repository.getSession("jrn-batch-1")!!.endLocation)
    }

    @Test
    fun insertingEarlierSampleAfterLaterSampleCorrectsSessionStartCoordinates() = runTest {
        repository.createSession(
            NewTrackingSession(
                id = "jrn-ooo-start",
                name = "Out Of Order Start",
                createdAt = 1_760_000_000_000L
            )
        )

        // Insert later sample first
        repository.appendSample(
            sessionId = "jrn-ooo-start",
            sample = NewGpsSample(
                latitude = 37.8055,
                longitude = -122.4432,
                timestamp = 2000L,
                accuracyMeters = 5.0
            )
        )
        val afterFirst = repository.getSession("jrn-ooo-start")!!
        assertEquals(GeoCoordinate(37.8055, -122.4432), afterFirst.startLocation)
        assertEquals(GeoCoordinate(37.8055, -122.4432), afterFirst.endLocation)

        // Insert earlier sample next; startLocation must move to timestamp 1000L while endLocation stays at 2000L
        repository.appendSample(
            sessionId = "jrn-ooo-start",
            sample = NewGpsSample(
                latitude = 37.8048,
                longitude = -122.4441,
                timestamp = 1000L,
                accuracyMeters = 7.0
            )
        )
        val afterEarlier = repository.getSession("jrn-ooo-start")!!
        assertEquals(2, afterEarlier.sampleCount)
        assertEquals(GeoCoordinate(37.8048, -122.4441), afterEarlier.startLocation)
        assertEquals(GeoCoordinate(37.8055, -122.4432), afterEarlier.endLocation)

        // Insert another sample with same earliest timestamp (1000L, higher ordinal/id); deterministic tie-breaking keeps first
        repository.appendSample(
            sessionId = "jrn-ooo-start",
            sample = NewGpsSample(
                latitude = 37.8049,
                longitude = -122.4440,
                timestamp = 1000L,
                accuracyMeters = 6.0
            )
        )
        val afterTie = repository.getSession("jrn-ooo-start")!!
        assertEquals(3, afterTie.sampleCount)
        assertEquals(GeoCoordinate(37.8048, -122.4441), afterTie.startLocation)
        assertEquals(GeoCoordinate(37.8055, -122.4432), afterTie.endLocation)

        val chronological = repository.getSamplesForSession("jrn-ooo-start")
        assertEquals(listOf(1000L, 1000L, 2000L), chronological.map { it.timestamp })
        assertEquals(37.8048, chronological.first().latitude, 0.0)
        assertEquals(37.8055, chronological.last().latitude, 0.0)
    }

    @Test
    fun foreignKeyRejectsOrphanSampleAndCascadeDeletesAssociatedSamples() = runTest {
        var fkViolation = false
        try {
            sampleDao.insertSample(
                GpsSampleEntity(
                    sessionId = "non-existent-session",
                    latitude = 37.8,
                    longitude = -122.4,
                    timestamp = 1000L,
                    capturedAt = 1000L,
                    accuracyMeters = 5.0
                )
            )
        } catch (_: SQLiteConstraintException) {
            fkViolation = true
        }
        assertTrue(fkViolation)

        repository.createSession(
            NewTrackingSession(
                id = "jrn-del-1",
                name = "Delete Me",
                status = TrackingSessionStatus.COMPLETED,
                createdAt = 1_760_000_000_000L
            )
        )
        repository.appendSamples(
            "jrn-del-1",
            listOf(
                NewGpsSample(latitude = 37.8, longitude = -122.4, timestamp = 1000L, accuracyMeters = 4.0),
                NewGpsSample(latitude = 37.801, longitude = -122.401, timestamp = 2000L, accuracyMeters = 4.0)
            )
        )
        assertEquals(2, sampleDao.getSampleCountForSession("jrn-del-1"))

        assertTrue(repository.deleteSession("jrn-del-1"))
        assertNull(repository.getSession("jrn-del-1"))
        assertEquals(0, sampleDao.getSampleCountForSession("jrn-del-1"))
    }

    @Test
    fun transactionRollsBackSessionAndSampleCountWhenValidationFailsMidBatch() = runTest {
        repository.createSession(
            NewTrackingSession(
                id = "jrn-tx-1",
                name = "Transaction Integrity",
                createdAt = 1_760_000_000_000L
            )
        )
        repository.appendSample(
            "jrn-tx-1",
            NewGpsSample(latitude = 37.8, longitude = -122.4, timestamp = 1000L, accuracyMeters = 5.0)
        )

        var validationFailed = false
        try {
            repository.appendSamples(
                "jrn-tx-1",
                listOf(
                    NewGpsSample(latitude = 37.801, longitude = -122.401, timestamp = 2000L, accuracyMeters = 5.0),
                    NewGpsSample(latitude = 999.0, longitude = -122.402, timestamp = 3000L, accuracyMeters = 5.0)
                )
            )
        } catch (_: InvalidTrackingDataException) {
            validationFailed = true
        }
        assertTrue(validationFailed)
        assertEquals(1, repository.getSampleCount("jrn-tx-1"))
        assertEquals(1, repository.getSession("jrn-tx-1")!!.sampleCount)
    }

    @Test
    fun queriesSupportTimeRangeAfterIdAndIdempotentSampleKeys() = runTest {
        repository.createSession(
            NewTrackingSession(
                id = "jrn-query-1",
                name = "Query Range",
                createdAt = 1_760_000_000_000L
            )
        )
        val firstBatch = repository.appendSamples(
            "jrn-query-1",
            listOf(
                NewGpsSample(latitude = 37.801, longitude = -122.401, timestamp = 1000L, accuracyMeters = 4.0, sampleKey = "k-1"),
                NewGpsSample(latitude = 37.802, longitude = -122.402, timestamp = 2000L, accuracyMeters = 4.0, sampleKey = "k-2"),
                NewGpsSample(latitude = 37.803, longitude = -122.403, timestamp = 3000L, accuracyMeters = 4.0, sampleKey = "k-3")
            )
        )
        assertEquals(3, firstBatch.insertedCount)

        // Retry with duplicate sampleKey + one new sample
        val retryBatch = repository.appendSamples(
            "jrn-query-1",
            listOf(
                NewGpsSample(latitude = 37.802, longitude = -122.402, timestamp = 2000L, accuracyMeters = 4.0, sampleKey = "k-2"),
                NewGpsSample(latitude = 37.804, longitude = -122.404, timestamp = 4000L, accuracyMeters = 5.0, sampleKey = "k-4")
            )
        )
        assertEquals(1, retryBatch.insertedCount)
        assertEquals(1, retryBatch.skippedCount)
        assertEquals(4, retryBatch.totalSessionSampleCount)

        val ranged = repository.getSamplesForSessionInTimeRange("jrn-query-1", 1500L, 3500L)
        assertEquals(listOf(2000L, 3000L), ranged.map { it.timestamp })

        val afterFirst = repository.getSamplesForSessionAfterId("jrn-query-1", firstBatch.insertedSampleIds[1])
        assertEquals(listOf(3000L, 4000L), afterFirst.map { it.timestamp })
    }

    @Test
    fun sqliteIndexesExistForSessionAndTimestampQueries() {
        val sampleIndexNames = mutableSetOf<String>()
        database.openHelper.writableDatabase.query("PRAGMA index_list('gps_samples')").use { cursor ->
            val nameIdx = cursor.getColumnIndexOrThrow("name")
            while (cursor.moveToNext()) {
                sampleIndexNames.add(cursor.getString(nameIdx))
            }
        }
        assertTrue(sampleIndexNames.any { it.contains("session_id") })
        assertTrue(sampleIndexNames.any { it.contains("timestamp") })
        assertTrue(sampleIndexNames.any { it.contains("sample_key") })
    }

    @Test
    fun activeSessionDeleteRequiresExplicitAllowActive() = runTest {
        repository.createSession(
            NewTrackingSession(
                id = "jrn-active-1",
                name = "Active Session",
                status = TrackingSessionStatus.RECORDING,
                createdAt = 1_760_000_000_000L
            )
        )
        var conflictThrown = false
        try {
            repository.deleteSession("jrn-active-1", allowActive = false)
        } catch (_: SessionConflictException) {
            conflictThrown = true
        }
        assertTrue(conflictThrown)

        assertTrue(repository.deleteSession("jrn-active-1", allowActive = true))
        assertNull(repository.getSession("jrn-active-1"))
        assertFalse(repository.deleteSession("jrn-active-1"))
    }

    @Test
    fun finalizeSessionRoomTransactionUpdatesFieldsAndProtectsCompleted() = runTest {
        repository.createSession(
            NewTrackingSession(
                id = "jrn-atomic-fin",
                name = "Atomic Room Finalize",
                status = TrackingSessionStatus.RECORDING,
                createdAt = 1_760_000_000_000L,
                startedAt = 1_760_000_000_000L
            )
        )

        val completed = repository.finalizeSession(
            sessionId = "jrn-atomic-fin",
            status = TrackingSessionStatus.COMPLETED,
            endedAt = 1_760_000_045_000L
        )
        assertEquals(TrackingSessionStatus.COMPLETED, completed.status)
        assertEquals(1_760_000_045_000L, completed.endedAt)
        assertEquals(45_000L, completed.durationMs)
        assertEquals(1_760_000_045_000L, completed.updatedAt)

        // Subsequent teardown INTERRUPTED finalization must not overwrite COMPLETED
        val postDestroy = repository.finalizeSession(
            sessionId = "jrn-atomic-fin",
            status = TrackingSessionStatus.INTERRUPTED,
            endedAt = 1_760_000_090_000L
        )
        assertEquals(TrackingSessionStatus.COMPLETED, postDestroy.status)
        assertEquals(1_760_000_045_000L, postDestroy.endedAt)
        assertEquals(45_000L, postDestroy.durationMs)
    }

    @Test
    fun finalizeSessionProtectsAlreadyInterruptedTerminalSessionAndPreservesExplicitUpdatedAt() = runTest {
        repository.createSession(
            NewTrackingSession(
                id = "jrn-int-protect",
                name = "Interrupted Protect",
                status = TrackingSessionStatus.RECORDING,
                createdAt = 1_760_000_000_000L,
                startedAt = 1_760_000_000_000L
            )
        )

        val firstInterrupted = repository.finalizeSession(
            sessionId = "jrn-int-protect",
            status = TrackingSessionStatus.INTERRUPTED,
            endedAt = 1_760_000_030_000L,
            updatedAt = 1_760_005_000_000L
        )
        assertEquals(TrackingSessionStatus.INTERRUPTED, firstInterrupted.status)
        assertEquals(1_760_000_030_000L, firstInterrupted.endedAt)
        assertEquals(30_000L, firstInterrupted.durationMs)
        assertEquals(1_760_005_000_000L, firstInterrupted.updatedAt)

        // Second INTERRUPTED finalization with different endedAt must not overwrite original terminal bounds
        val secondAttempt = repository.finalizeSession(
            sessionId = "jrn-int-protect",
            status = TrackingSessionStatus.INTERRUPTED,
            endedAt = 1_760_005_010_000L,
            updatedAt = 1_760_005_010_000L
        )
        assertEquals(TrackingSessionStatus.INTERRUPTED, secondAttempt.status)
        assertEquals(1_760_000_030_000L, secondAttempt.endedAt)
        assertEquals(30_000L, secondAttempt.durationMs)
        assertEquals(1_760_005_000_000L, secondAttempt.updatedAt)
    }

    @Test
    fun getSessionsByStatusesAndAppendSamplesCheckpointCaptureAtWorkEndToEndInRoom() = runTest {
        repository.createSession(
            NewTrackingSession(
                id = "room-rec",
                name = "Room Recording",
                status = TrackingSessionStatus.RECORDING,
                createdAt = 1_760_000_000_000L,
                startedAt = 1_760_000_000_000L
            )
        )
        repository.createSession(
            NewTrackingSession(
                id = "room-comp",
                name = "Room Completed",
                status = TrackingSessionStatus.COMPLETED,
                createdAt = 1_760_000_010_000L,
                startedAt = 1_760_000_010_000L,
                endedAt = 1_760_000_020_000L,
                durationMs = 10_000L
            )
        )
        repository.createSession(
            NewTrackingSession(
                id = "room-int",
                name = "Room Interrupted",
                status = TrackingSessionStatus.INTERRUPTED,
                createdAt = 1_760_000_030_000L,
                startedAt = 1_760_000_030_000L,
                endedAt = 1_760_000_040_000L,
                durationMs = 10_000L
            )
        )

        repository.appendSamples(
            sessionId = "room-rec",
            samples = listOf(
                NewGpsSample(
                    latitude = 37.8,
                    longitude = -122.4,
                    timestamp = 1_760_000_004_000L,
                    capturedAt = 1_760_000_004_500L,
                    accuracyMeters = 5.0
                ),
                NewGpsSample(
                    latitude = 37.801,
                    longitude = -122.401,
                    timestamp = 1_760_000_008_000L,
                    capturedAt = 1_760_000_008_200L,
                    accuracyMeters = 5.0
                )
            )
        )

        val updatedRec = repository.getSession("room-rec")!!
        assertEquals(1_760_000_008_200L, updatedRec.checkpointCaptureAt)

        val filtered = repository.getSessionsByStatuses(
            listOf(TrackingSessionStatus.RECORDING, TrackingSessionStatus.INTERRUPTED)
        )
        assertEquals(listOf("room-int", "room-rec"), filtered.map { it.id })
        assertTrue(repository.getSessionsByStatuses(emptyList()).isEmpty())
    }

    @Test
    fun migration1To2PreservesSoloSessionsAndCreatesGroupRideTables() {
        val dbName = "migration-1-to-2-validation.db"
        migrationTestHelper.createDatabase(dbName, 1).apply {
            execSQL(
                """
                INSERT INTO tracking_sessions (
                    id, name, status, source, provider_kind,
                    created_at, started_at, updated_at, duration_ms,
                    distance_meters, sample_count, filtered_point_count,
                    preview_coordinates_json, sample_revision, statistics_version
                ) VALUES (
                    'solo-v1-1', 'Solo Morning Loop', 'completed', 'gps', 'android-fused-service',
                    1760000000000, 1760000000000, 1760000100000, 100000,
                    1200.5, 2, 2, '[]', 2, 1
                )
                """.trimIndent()
            )
            close()
        }

        val migratedDb = migrationTestHelper.runMigrationsAndValidate(
            dbName,
            2,
            true,
            TrackingDatabaseMigrations.MIGRATION_1_2
        )
        migratedDb.query("SELECT id, name FROM tracking_sessions WHERE id = 'solo-v1-1'").use { cursor ->
            assertTrue(cursor.moveToFirst())
            assertEquals("Solo Morning Loop", cursor.getString(1))
        }
        migratedDb.query("PRAGMA table_info('group_ride_records')").use { cursor ->
            assertTrue(cursor.count >= 20)
        }
        migratedDb.query("PRAGMA table_info('group_ride_samples')").use { cursor ->
            assertTrue(cursor.count >= 15)
        }
        migratedDb.close()
    }

    @Test
    fun groupRideRecordsPersistChronologicalSamplesAndCascadeDelete() = runTest {
        val groupRideRepo = GroupRideRepository(database)
        val groupRecordDao = database.groupRideRecordDao()
        val groupSampleDao = database.groupRideSampleDao()

        var fkViolation = false
        try {
            groupSampleDao.insertSample(
                GroupRideSampleEntity(
                    rideId = "non-existent-ride",
                    latitude = 37.8,
                    longitude = -122.4,
                    timestamp = 1000L,
                    capturedAt = 1000L,
                    accuracyMeters = 5.0
                )
            )
        } catch (_: SQLiteConstraintException) {
            fkViolation = true
        }
        assertTrue(fkViolation)

        groupRideRepo.startOrResumeRecord(
            NewGroupRideRecord(
                rideId = "ride-room-1",
                name = "Coastal Run",
                groupUsername = "coastal_run",
                destination = "Half Moon Bay",
                transportCategory = "motorcycle",
                role = "leader",
                participantCount = 3,
                participantNamesJson = """["Alex","Sam","Jordan"]""",
                createdAt = 1_760_000_000_000L
            )
        )

        groupRideRepo.appendSamples(
            rideId = "ride-room-1",
            samples = listOf(
                NewGpsSample(latitude = 37.8010, longitude = -122.4010, timestamp = 1_760_000_004_000L, accuracyMeters = 4.0, speedMps = 12.0),
                NewGpsSample(latitude = 37.8020, longitude = -122.4020, timestamp = 1_760_000_008_000L, accuracyMeters = 5.0, speedMps = 14.5)
            )
        )

        val stored = groupRideRepo.getRecord("ride-room-1")
        assertNotNull(stored)
        assertEquals(2, stored!!.sampleCount)
        assertTrue(stored.distanceMeters > 50.0)
        assertEquals(14.5, stored.maxSpeedMps!!, 0.01)

        // Ensure solo tracking_sessions remains strictly separate
        assertNull(repository.getSession("ride-room-1"))

        assertTrue(groupRideRepo.deleteRecord("ride-room-1"))
        assertNull(groupRecordDao.getRecordById("ride-room-1"))
        assertEquals(0, groupSampleDao.getSampleCountForRide("ride-room-1"))
    }
}
