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
    fun schemaExportCreatesValidVersion3Database() {
        assertEquals(3, TrackingDatabase.SCHEMA_VERSION)
        val db = migrationTestHelper.createDatabase("migration-validation.db", TrackingDatabase.SCHEMA_VERSION)
        assertEquals(3, db.version)
        val tables = HashSet<String>()
        db.query("SELECT name FROM sqlite_master WHERE type = 'table'").use { cursor ->
            while (cursor.moveToNext()) {
                tables.add(cursor.getString(0))
            }
        }
        assertTrue(tables.contains("tracking_sessions"))
        assertTrue(tables.contains("gps_samples"))
        assertTrue(tables.contains("group_ride_records"))
        assertTrue(tables.contains("group_ride_samples"))

        val recordCols = HashMap<String, Int>()
        db.query("PRAGMA table_info('group_ride_records')").use { cursor ->
            val nameIdx = cursor.getColumnIndexOrThrow("name")
            val pkIdx = cursor.getColumnIndexOrThrow("pk")
            while (cursor.moveToNext()) {
                recordCols[cursor.getString(nameIdx)] = cursor.getInt(pkIdx)
            }
        }
        assertEquals(27, recordCols.size)
        assertEquals(1, recordCols["local_record_id"])
        assertEquals(0, recordCols["ride_id"])
        assertTrue(recordCols.containsKey("participant_user_id"))
        assertTrue(recordCols.containsKey("tracking_session_id"))

        val recordIndexes = HashSet<String>()
        db.query("PRAGMA index_list('group_ride_records')").use { cursor ->
            val nameIdx = cursor.getColumnIndexOrThrow("name")
            while (cursor.moveToNext()) {
                recordIndexes.add(cursor.getString(nameIdx))
            }
        }
        assertTrue(recordIndexes.contains("index_group_ride_records_status"))
        assertTrue(recordIndexes.contains("index_group_ride_records_started_at"))
        assertTrue(recordIndexes.contains("index_group_ride_records_updated_at"))
        assertTrue(recordIndexes.contains("index_group_ride_records_ride_id"))
        assertTrue(recordIndexes.contains("index_group_ride_records_participant_user_id"))
        assertTrue(recordIndexes.contains("index_group_ride_records_ride_id_participant_user_id"))
        assertTrue(recordIndexes.contains("index_group_ride_records_tracking_session_id"))

        val sampleCols = HashSet<String>()
        db.query("PRAGMA table_info('group_ride_samples')").use { cursor ->
            val nameIdx = cursor.getColumnIndexOrThrow("name")
            while (cursor.moveToNext()) {
                sampleCols.add(cursor.getString(nameIdx))
            }
        }
        assertEquals(21, sampleCols.size)
        assertTrue(sampleCols.contains("local_record_id"))
        assertTrue(sampleCols.contains("ride_id"))
        assertTrue(sampleCols.contains("tracking_session_id"))

        val sampleIndexes = HashSet<String>()
        db.query("PRAGMA index_list('group_ride_samples')").use { cursor ->
            val nameIdx = cursor.getColumnIndexOrThrow("name")
            while (cursor.moveToNext()) {
                sampleIndexes.add(cursor.getString(nameIdx))
            }
        }
        assertTrue(sampleIndexes.contains("index_group_ride_samples_local_record_id"))
        assertTrue(sampleIndexes.contains("index_group_ride_samples_ride_id"))
        assertTrue(sampleIndexes.contains("index_group_ride_samples_tracking_session_id"))
        assertTrue(sampleIndexes.contains("index_group_ride_samples_timestamp"))
        assertTrue(sampleIndexes.contains("index_group_ride_samples_local_record_id_timestamp"))
        assertTrue(sampleIndexes.contains("index_group_ride_samples_ride_id_timestamp"))
        assertTrue(sampleIndexes.contains("index_group_ride_samples_sample_key"))

        var foundV3Fk = false
        db.query("PRAGMA foreign_key_list('group_ride_samples')").use { cursor ->
            val tableIdx = cursor.getColumnIndexOrThrow("table")
            val fromIdx = cursor.getColumnIndexOrThrow("from")
            val toIdx = cursor.getColumnIndexOrThrow("to")
            while (cursor.moveToNext()) {
                if (
                    cursor.getString(tableIdx) == "group_ride_records" &&
                    cursor.getString(fromIdx) == "local_record_id" &&
                    cursor.getString(toIdx) == "local_record_id"
                ) {
                    foundV3Fk = true
                }
            }
        }
        assertTrue(foundV3Fk)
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
                    created_at, started_at, ended_at, updated_at, duration_ms,
                    distance_meters, average_speed_mps, max_speed_mps, sample_count, filtered_point_count,
                    start_latitude, start_longitude, end_latitude, end_longitude,
                    preview_coordinates_json, sample_revision, statistics_version, checkpoint_capture_at
                ) VALUES (
                    'solo-v1-1', 'Solo Morning Loop', 'completed', 'gps', 'android-fused-service',
                    1760000000000, 1760000000000, 1760000100000, 1760000100000, 100000,
                    1200.5, 12.0, 15.2, 2, 2,
                    37.8000, -122.4000, 37.8100, -122.4100,
                    '[[37.8,-122.4],[37.81,-122.41]]', 2, 1, 1760000100000
                )
                """.trimIndent()
            )
            execSQL(
                """
                INSERT INTO gps_samples (
                    session_id, ordinal, sample_key, latitude, longitude, timestamp, captured_at,
                    elapsed_realtime_nanos, accuracy_meters, altitude_meters, vertical_accuracy_meters,
                    speed_mps, speed_accuracy_mps, bearing_degrees, bearing_accuracy_degrees,
                    provider, source, is_mock
                ) VALUES (
                    'solo-v1-1', 0, 'solo-v1-1:0', 37.8000, -122.4000, 1760000005000, 1760000005100,
                    1000000000, 4.5, 18.0, 3.0, 10.5, 0.4, 45.0, 5.0,
                    'fused', 'gps', 0
                )
                """.trimIndent()
            )
            execSQL(
                """
                INSERT INTO gps_samples (
                    session_id, ordinal, sample_key, latitude, longitude, timestamp, captured_at,
                    elapsed_realtime_nanos, accuracy_meters, altitude_meters, vertical_accuracy_meters,
                    speed_mps, speed_accuracy_mps, bearing_degrees, bearing_accuracy_degrees,
                    provider, source, is_mock
                ) VALUES (
                    'solo-v1-1', 1, 'solo-v1-1:1', 37.8100, -122.4100, 1760000095000, 1760000095100,
                    91000000000, 5.2, 22.0, 3.5, 15.2, 0.5, 50.0, 4.0,
                    'fused', 'gps', 0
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
        migratedDb.execSQL("PRAGMA foreign_keys=ON")

        migratedDb.query(
            "SELECT id, name, status, sample_count, distance_meters FROM tracking_sessions WHERE id = 'solo-v1-1'"
        ).use { cursor ->
            assertTrue(cursor.moveToFirst())
            assertEquals("Solo Morning Loop", cursor.getString(1))
            assertEquals("completed", cursor.getString(2))
            assertEquals(2, cursor.getInt(3))
            assertEquals(1200.5, cursor.getDouble(4), 0.01)
        }

        migratedDb.query(
            "SELECT ordinal, latitude, longitude, timestamp, accuracy_meters, speed_mps, provider FROM gps_samples WHERE session_id = 'solo-v1-1' ORDER BY ordinal ASC"
        ).use { cursor ->
            assertEquals(2, cursor.count)
            assertTrue(cursor.moveToFirst())
            assertEquals(0, cursor.getInt(0))
            assertEquals(37.8000, cursor.getDouble(1), 0.0001)
            assertEquals(-122.4000, cursor.getDouble(2), 0.0001)
            assertEquals(1760000005000L, cursor.getLong(3))
            assertEquals(4.5, cursor.getDouble(4), 0.01)
            assertEquals(10.5, cursor.getDouble(5), 0.01)
            assertEquals("fused", cursor.getString(6))

            assertTrue(cursor.moveToNext())
            assertEquals(1, cursor.getInt(0))
            assertEquals(37.8100, cursor.getDouble(1), 0.0001)
            assertEquals(-122.4100, cursor.getDouble(2), 0.0001)
            assertEquals(1760000095000L, cursor.getLong(3))
            assertEquals(5.2, cursor.getDouble(4), 0.01)
            assertEquals(15.2, cursor.getDouble(5), 0.01)
            assertEquals("fused", cursor.getString(6))
        }

        migratedDb.query("PRAGMA table_info('group_ride_records')").use { cursor ->
            assertTrue(cursor.count >= 24)
        }
        migratedDb.query("PRAGMA table_info('group_ride_samples')").use { cursor ->
            assertTrue(cursor.count >= 19)
        }

        val recordIndexes = HashSet<String>()
        migratedDb.query("PRAGMA index_list('group_ride_records')").use { cursor ->
            val nameIdx = cursor.getColumnIndex("name")
            while (cursor.moveToNext()) {
                if (nameIdx >= 0) recordIndexes.add(cursor.getString(nameIdx))
            }
        }
        assertTrue(recordIndexes.contains("index_group_ride_records_status"))
        assertTrue(recordIndexes.contains("index_group_ride_records_started_at"))
        assertTrue(recordIndexes.contains("index_group_ride_records_updated_at"))

        val sampleIndexes = HashSet<String>()
        migratedDb.query("PRAGMA index_list('group_ride_samples')").use { cursor ->
            val nameIdx = cursor.getColumnIndex("name")
            while (cursor.moveToNext()) {
                if (nameIdx >= 0) sampleIndexes.add(cursor.getString(nameIdx))
            }
        }
        assertTrue(sampleIndexes.contains("index_group_ride_samples_ride_id"))
        assertTrue(sampleIndexes.contains("index_group_ride_samples_timestamp"))
        assertTrue(sampleIndexes.contains("index_group_ride_samples_ride_id_timestamp"))
        assertTrue(sampleIndexes.contains("index_group_ride_samples_sample_key"))

        var foundFkToRecords = false
        migratedDb.query("PRAGMA foreign_key_list('group_ride_samples')").use { cursor ->
            val tableIdx = cursor.getColumnIndex("table")
            val fromIdx = cursor.getColumnIndex("from")
            val toIdx = cursor.getColumnIndex("to")
            while (cursor.moveToNext()) {
                if (
                    tableIdx >= 0 && fromIdx >= 0 && toIdx >= 0 &&
                    cursor.getString(tableIdx) == "group_ride_records" &&
                    cursor.getString(fromIdx) == "ride_id" &&
                    cursor.getString(toIdx) == "ride_id"
                ) {
                    foundFkToRecords = true
                }
            }
        }
        assertTrue(foundFkToRecords)

        // Verify post-migration inserts and queries work on the migrated database.
        migratedDb.execSQL(
            """
            INSERT INTO group_ride_records (
                ride_id, name, group_username, destination, transport_category, role, status,
                participant_count, participant_names_json, created_at, started_at, ended_at, updated_at,
                duration_ms, distance_meters, average_speed_mps, max_speed_mps, sample_count,
                start_latitude, start_longitude, end_latitude, end_longitude,
                preview_coordinates_json, checkpoint_capture_at
            ) VALUES (
                'gr-migrated-1', 'Coastal Convoy', 'coastal_convoy', 'Half Moon Bay', 'motorcycle', 'leader', 'recording',
                3, '["Alex","Sam","Kai"]', 1760000200000, 1760000200000, NULL, 1760000210000,
                10000, 250.0, 11.0, 13.0, 1,
                37.5000, -122.5000, 37.5020, -122.5010,
                '[[37.5,-122.5],[37.502,-122.501]]', 1760000210000
            )
            """.trimIndent()
        )
        migratedDb.execSQL(
            """
            INSERT INTO group_ride_samples (
                ride_id, ordinal, sample_key, latitude, longitude, timestamp, captured_at,
                elapsed_realtime_nanos, accuracy_meters, altitude_meters, vertical_accuracy_meters,
                speed_mps, speed_accuracy_mps, bearing_degrees, bearing_accuracy_degrees,
                provider, source, is_mock
            ) VALUES (
                'gr-migrated-1', 0, 'gr-migrated-1:0', 37.5000, -122.5000, 1760000205000, 1760000205100,
                2000000000, 4.0, 10.0, 2.0, 11.0, 0.3, 180.0, 5.0,
                'fused', 'gps', 0
            )
            """.trimIndent()
        )
        migratedDb.query("SELECT ride_id, name, status FROM group_ride_records WHERE ride_id = 'gr-migrated-1'").use { cursor ->
            assertTrue(cursor.moveToFirst())
            assertEquals("Coastal Convoy", cursor.getString(1))
            assertEquals("recording", cursor.getString(2))
        }
        migratedDb.query("SELECT COUNT(*) FROM group_ride_samples WHERE ride_id = 'gr-migrated-1'").use { cursor ->
            assertTrue(cursor.moveToFirst())
            assertEquals(1, cursor.getInt(0))
        }
        migratedDb.close()
    }

    @Test
    fun migration2To3PreservesLegacyGroupRideAndSoloRecordsWithUnknownOwnership() {
        val dbName = "migration-2-to-3-validation.db"
        migrationTestHelper.createDatabase(dbName, 2).apply {
            execSQL(
                """
                INSERT INTO tracking_sessions (
                    id, name, status, source, provider_kind,
                    created_at, started_at, ended_at, updated_at, duration_ms,
                    distance_meters, average_speed_mps, max_speed_mps, sample_count, filtered_point_count,
                    start_latitude, start_longitude, end_latitude, end_longitude,
                    preview_coordinates_json, sample_revision, statistics_version, checkpoint_capture_at
                ) VALUES (
                    'solo-v2-1', 'Solo Morning Loop', 'completed', 'gps', 'android-fused-service',
                    1760000000000, 1760000000000, 1760000100000, 1760000100000, 100000,
                    1200.5, 12.0, 15.2, 1, 1,
                    37.8000, -122.4000, 37.8000, -122.4000,
                    '[[37.8,-122.4]]', 1, 1, 1760000005000
                )
                """.trimIndent()
            )
            execSQL(
                """
                INSERT INTO gps_samples (
                    session_id, ordinal, sample_key, latitude, longitude, timestamp, captured_at,
                    elapsed_realtime_nanos, accuracy_meters, altitude_meters, vertical_accuracy_meters,
                    speed_mps, speed_accuracy_mps, bearing_degrees, bearing_accuracy_degrees,
                    provider, source, is_mock
                ) VALUES (
                    'solo-v2-1', 0, 'solo-v2-1:0', 37.8000, -122.4000, 1760000005000, 1760000005100,
                    1000000000, 4.5, 18.0, 3.0, 10.5, 0.4, 45.0, 5.0,
                    'fused', 'gps', 0
                )
                """.trimIndent()
            )
            execSQL(
                """
                INSERT INTO group_ride_records (
                    ride_id, name, group_username, destination, transport_category, role, status,
                    participant_count, participant_names_json, created_at, started_at, ended_at, updated_at,
                    duration_ms, distance_meters, average_speed_mps, max_speed_mps, sample_count,
                    start_latitude, start_longitude, end_latitude, end_longitude,
                    preview_coordinates_json, checkpoint_capture_at
                ) VALUES (
                    'legacy-ride-v2', 'Old Group Ride', 'old_group', 'Bay Bridge', 'motorcycle', 'leader', 'recording',
                    2, '["Alex","Sam"]', 1760000200000, 1760000200000, NULL, 1760000210000,
                    10000, 250.0, 11.0, 13.0, 1,
                    37.5000, -122.5000, 37.5020, -122.5010,
                    '[[37.5,-122.5],[37.502,-122.501]]', 1760000210000
                )
                """.trimIndent()
            )
            execSQL(
                """
                INSERT INTO group_ride_samples (
                    ride_id, ordinal, sample_key, latitude, longitude, timestamp, captured_at,
                    elapsed_realtime_nanos, accuracy_meters, altitude_meters, vertical_accuracy_meters,
                    speed_mps, speed_accuracy_mps, bearing_degrees, bearing_accuracy_degrees,
                    provider, source, is_mock
                ) VALUES (
                    'legacy-ride-v2', 0, 'legacy-ride-v2:0', 37.5000, -122.5000, 1760000205000, 1760000205100,
                    2000000000, 4.0, 10.0, 2.0, 11.0, 0.3, 180.0, 5.0,
                    'fused', 'gps', 0
                )
                """.trimIndent()
            )
            close()
        }

        val migratedDb = migrationTestHelper.runMigrationsAndValidate(
            dbName,
            3,
            true,
            TrackingDatabaseMigrations.MIGRATION_2_3
        )
        migratedDb.execSQL("PRAGMA foreign_keys=ON")

        // Solo tables untouched.
        migratedDb.query("SELECT id, name FROM tracking_sessions WHERE id = 'solo-v2-1'").use { cursor ->
            assertTrue(cursor.moveToFirst())
            assertEquals("Solo Morning Loop", cursor.getString(1))
        }
        migratedDb.query("SELECT COUNT(*) FROM gps_samples WHERE session_id = 'solo-v2-1'").use { cursor ->
            assertTrue(cursor.moveToFirst())
            assertEquals(1, cursor.getInt(0))
        }

        // Legacy Group Ride row preserved with NULL unknown ownership and deterministic local_record_id.
        migratedDb.query(
            "SELECT local_record_id, ride_id, participant_user_id, tracking_session_id, status FROM group_ride_records WHERE ride_id = 'legacy-ride-v2'"
        ).use { cursor ->
            assertTrue(cursor.moveToFirst())
            assertEquals("legacy:legacy-ride-v2", cursor.getString(0))
            assertEquals("legacy-ride-v2", cursor.getString(1))
            assertTrue(cursor.isNull(2))
            assertEquals("legacy-session:legacy-ride-v2", cursor.getString(3))
            assertEquals("recording", cursor.getString(4))
        }

        // Legacy Group Ride sample preserved with FK local_record_id.
        migratedDb.query(
            "SELECT local_record_id, ride_id, tracking_session_id FROM group_ride_samples WHERE ride_id = 'legacy-ride-v2'"
        ).use { cursor ->
            assertTrue(cursor.moveToFirst())
            assertEquals("legacy:legacy-ride-v2", cursor.getString(0))
            assertEquals("legacy-ride-v2", cursor.getString(1))
            assertEquals("legacy-session:legacy-ride-v2", cursor.getString(2))
        }

        // Verify exact FK target group_ride_records(local_record_id).
        var foundV3Fk = false
        migratedDb.query("PRAGMA foreign_key_list('group_ride_samples')").use { cursor ->
            val tableIdx = cursor.getColumnIndex("table")
            val fromIdx = cursor.getColumnIndex("from")
            val toIdx = cursor.getColumnIndex("to")
            while (cursor.moveToNext()) {
                if (
                    tableIdx >= 0 && fromIdx >= 0 && toIdx >= 0 &&
                    cursor.getString(tableIdx) == "group_ride_records" &&
                    cursor.getString(fromIdx) == "local_record_id" &&
                    cursor.getString(toIdx) == "local_record_id"
                ) {
                    foundV3Fk = true
                }
            }
        }
        assertTrue(foundV3Fk)

        // Two different users can record the exact same ride_id alongside legacy row without collision.
        migratedDb.execSQL(
            """
            INSERT INTO group_ride_records (
                local_record_id, ride_id, participant_user_id, tracking_session_id,
                name, transport_category, role, status, participant_count, participant_names_json,
                created_at, started_at, ended_at, updated_at, duration_ms, distance_meters,
                sample_count, preview_coordinates_json
            ) VALUES
                ('grr:sess-a', 'legacy-ride-v2', 'user-a', 'sess-a', 'Old Group Ride', 'motorcycle', 'rider', 'recording', 2, '[]', 1760000300000, 1760000300000, NULL, 1760000300000, 0, 0.0, 0, '[]'),
                ('grr:sess-b', 'legacy-ride-v2', 'user-b', 'sess-b', 'Old Group Ride', 'motorcycle', 'rider', 'recording', 2, '[]', 1760000301000, 1760000301000, NULL, 1760000301000, 0, 0.0, 0, '[]')
            """.trimIndent()
        )
        migratedDb.query("SELECT COUNT(*) FROM group_ride_records WHERE ride_id = 'legacy-ride-v2'").use { cursor ->
            assertTrue(cursor.moveToFirst())
            assertEquals(3, cursor.getInt(0))
        }
        migratedDb.close()
    }

    @Test
    fun migration1To2To3ChainedUpgradePreservesSoloAndLegacyGroupRideData() {
        val dbName = "migration-1-to-2-to-3-validation.db"
        migrationTestHelper.createDatabase(dbName, 1).apply {
            execSQL(
                """
                INSERT INTO tracking_sessions (
                    id, name, status, source, provider_kind,
                    created_at, started_at, ended_at, updated_at, duration_ms,
                    distance_meters, average_speed_mps, max_speed_mps, sample_count, filtered_point_count,
                    start_latitude, start_longitude, end_latitude, end_longitude,
                    preview_coordinates_json, sample_revision, statistics_version, checkpoint_capture_at
                ) VALUES (
                    'solo-chain-1', 'Solo Chain Run', 'completed', 'gps', 'android-fused-service',
                    1760000000000, 1760000000000, 1760000100000, 1760000100000, 100000,
                    900.0, 9.0, 12.0, 1, 1,
                    37.7000, -122.4000, 37.7000, -122.4000,
                    '[[37.7,-122.4]]', 1, 1, 1760000050000
                )
                """.trimIndent()
            )
            execSQL(
                """
                INSERT INTO gps_samples (
                    session_id, ordinal, sample_key, latitude, longitude, timestamp, captured_at,
                    elapsed_realtime_nanos, accuracy_meters, altitude_meters, vertical_accuracy_meters,
                    speed_mps, speed_accuracy_mps, bearing_degrees, bearing_accuracy_degrees,
                    provider, source, is_mock
                ) VALUES (
                    'solo-chain-1', 0, 'solo-chain-1:0', 37.7000, -122.4000, 1760000050000, 1760000050100,
                    1500000000, 4.0, 12.0, 2.5, 9.0, 0.3, 90.0, 4.0,
                    'fused', 'gps', 0
                )
                """.trimIndent()
            )
            close()
        }

        val v2Db = migrationTestHelper.runMigrationsAndValidate(
            dbName,
            2,
            true,
            TrackingDatabaseMigrations.MIGRATION_1_2
        )
        v2Db.execSQL(
            """
            INSERT INTO group_ride_records (
                ride_id, name, group_username, destination, transport_category, role, status,
                participant_count, participant_names_json, created_at, started_at, ended_at, updated_at,
                duration_ms, distance_meters, average_speed_mps, max_speed_mps, sample_count,
                start_latitude, start_longitude, end_latitude, end_longitude,
                preview_coordinates_json, checkpoint_capture_at
            ) VALUES (
                'chain-ride-1', 'Chained Legacy Ride', 'chain_ride', 'Marin Headlands', 'car', 'leader', 'recording',
                4, '["Sam","Lee"]', 1760000200000, 1760000200000, NULL, 1760000220000,
                20000, 420.0, 14.0, 18.0, 1,
                37.8300, -122.4800, 37.8310, -122.4810,
                '[[37.83,-122.48]]', 1760000220000
            )
            """.trimIndent()
        )
        v2Db.execSQL(
            """
            INSERT INTO group_ride_samples (
                ride_id, ordinal, sample_key, latitude, longitude, timestamp, captured_at,
                elapsed_realtime_nanos, accuracy_meters, altitude_meters, vertical_accuracy_meters,
                speed_mps, speed_accuracy_mps, bearing_degrees, bearing_accuracy_degrees,
                provider, source, is_mock
            ) VALUES (
                'chain-ride-1', 0, 'chain-ride-1:0', 37.8300, -122.4800, 1760000210000, 1760000210100,
                2500000000, 5.0, 20.0, 3.0, 14.0, 0.4, 270.0, 5.0,
                'fused', 'gps', 0
            )
            """.trimIndent()
        )
        v2Db.close()

        val v3Db = migrationTestHelper.runMigrationsAndValidate(
            dbName,
            3,
            true,
            TrackingDatabaseMigrations.MIGRATION_2_3
        )
        v3Db.execSQL("PRAGMA foreign_keys=ON")

        v3Db.query("PRAGMA foreign_key_check('group_ride_samples')").use { cursor ->
            assertFalse(cursor.moveToFirst())
        }
        v3Db.query("SELECT id, name, distance_meters FROM tracking_sessions WHERE id = 'solo-chain-1'").use { cursor ->
            assertTrue(cursor.moveToFirst())
            assertEquals("Solo Chain Run", cursor.getString(1))
            assertEquals(900.0, cursor.getDouble(2), 0.01)
        }
        v3Db.query("SELECT COUNT(*) FROM gps_samples WHERE session_id = 'solo-chain-1'").use { cursor ->
            assertTrue(cursor.moveToFirst())
            assertEquals(1, cursor.getInt(0))
        }
        v3Db.query(
            "SELECT local_record_id, ride_id, participant_user_id, tracking_session_id FROM group_ride_records WHERE ride_id = 'chain-ride-1'"
        ).use { cursor ->
            assertTrue(cursor.moveToFirst())
            assertEquals("legacy:chain-ride-1", cursor.getString(0))
            assertEquals("chain-ride-1", cursor.getString(1))
            assertTrue(cursor.isNull(2))
            assertEquals("legacy-session:chain-ride-1", cursor.getString(3))
        }
        v3Db.query(
            "SELECT local_record_id, ride_id, tracking_session_id FROM group_ride_samples WHERE ride_id = 'chain-ride-1'"
        ).use { cursor ->
            assertTrue(cursor.moveToFirst())
            assertEquals("legacy:chain-ride-1", cursor.getString(0))
            assertEquals("chain-ride-1", cursor.getString(1))
            assertEquals("legacy-session:chain-ride-1", cursor.getString(2))
        }
        v3Db.close()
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
                    localRecordId = "non-existent-local-id",
                    rideId = "non-existent-ride",
                    trackingSessionId = "non-existent-session",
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

        val recA = groupRideRepo.startOrResumeRecord(
            NewGroupRideRecord(
                rideId = "ride-room-1",
                participantUserId = "user-a",
                trackingSessionId = "grs-room-1-a",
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
            localRecordId = recA.localRecordId,
            samples = listOf(
                NewGpsSample(latitude = 37.8010, longitude = -122.4010, timestamp = 1_760_000_004_000L, accuracyMeters = 4.0, speedMps = 12.0),
                NewGpsSample(latitude = 37.8020, longitude = -122.4020, timestamp = 1_760_000_008_000L, accuracyMeters = 5.0, speedMps = 14.5)
            ),
            expectedParticipantUserId = "user-a"
        )

        val stored = groupRideRepo.getRecord("ride-room-1", "user-a")
        assertNotNull(stored)
        assertEquals(2, stored!!.sampleCount)
        assertTrue(stored.distanceMeters > 50.0)
        assertEquals(14.5, stored.maxSpeedMps!!, 0.01)

        // Ensure solo tracking_sessions remains strictly separate
        assertNull(repository.getSession("ride-room-1"))

        assertTrue(groupRideRepo.deleteRecordForParticipant("ride-room-1", "user-a", recA.localRecordId))
        assertNull(groupRecordDao.getRecordByLocalId(recA.localRecordId))
        assertEquals(0, groupSampleDao.getSampleCountForLocalRecord(recA.localRecordId))
    }

    @Test
    fun groupRideRoomIncrementalStatsMatchFullRecomputeAndSupportCursorPaginationAndOutOfOrderFallback() = runTest {
        val groupRideRepo = GroupRideRepository(database)
        val groupSampleDao = database.groupRideSampleDao()
        val startMs = 1_760_000_000_000L

        val rec = groupRideRepo.startOrResumeRecord(
            NewGroupRideRecord(
                rideId = "ride-room-inc-1",
                participantUserId = "user-a",
                trackingSessionId = "grs-room-inc-1",
                name = "Incremental Room Run",
                createdAt = startMs,
                startedAt = startMs
            )
        )

        // Append 120 chronological samples one-by-one (exercising O(1) incremental path past 64-pt preview boundary)
        var lat = 37.7749
        for (i in 0 until 120) {
            val ts = startMs + (i + 1) * 4_000L
            groupRideRepo.appendSample(
                localRecordId = rec.localRecordId,
                sample = NewGpsSample(
                    latitude = lat,
                    longitude = -122.4194,
                    timestamp = ts,
                    capturedAt = ts + 50L,
                    accuracyMeters = 4.0,
                    speedMps = 11.0,
                    sampleKey = "inc-key-$i"
                ),
                expectedParticipantUserId = "user-a"
            )
            lat += 0.0003
        }

        // Inject an out-of-order timestamp sample -> must trigger full recompute cleanly
        groupRideRepo.appendSample(
            localRecordId = rec.localRecordId,
            sample = NewGpsSample(
                latitude = 37.77505,
                longitude = -122.4194,
                timestamp = startMs + 6_000L,
                capturedAt = startMs + 6_050L,
                accuracyMeters = 4.0,
                speedMps = 11.0,
                sampleKey = "inc-key-ooo"
            ),
            expectedParticipantUserId = "user-a"
        )

        val storedBeforeFinalize = groupRideRepo.getRecord("ride-room-inc-1", "user-a")!!
        val allChronological = groupSampleDao.getSamplesForLocalRecordChronological(rec.localRecordId).map { it.toDomain() }
        val canonicalStats = GroupRideRouteStatsCalculator.compute(
            startedAtMs = storedBeforeFinalize.startedAt,
            endedAtMs = null,
            samplesChronological = allChronological
        )
        assertEquals(121, storedBeforeFinalize.sampleCount)
        assertEquals(canonicalStats.totalDistanceMeters, storedBeforeFinalize.distanceMeters, 1e-6)

        // Verify cursor pagination reads all 121 samples across pages without duplicates or gaps
        val pagedIds = ArrayList<Long>()
        var cursor = 0L
        do {
            val page = groupRideRepo.getSamplesPageForParticipant(
                rideId = "ride-room-inc-1",
                participantUserId = "user-a",
                localRecordId = rec.localRecordId,
                afterSampleId = cursor,
                limit = 40
            )
            pagedIds.addAll(page.samples.map { it.id })
            cursor = page.nextAfterSampleId
        } while (page.hasMore)
        assertEquals(121, pagedIds.size)
        assertEquals(121, pagedIds.toSet().size)

        val finalized = groupRideRepo.finalizeRecord(
            localRecordId = rec.localRecordId,
            status = GroupRideLocalStatus.COMPLETED,
            endedAt = startMs + 500_000L,
            expectedParticipantUserId = "user-a"
        )
        assertEquals(GroupRideLocalStatus.COMPLETED, finalized.status)
        assertEquals(canonicalStats.totalDistanceMeters, finalized.distanceMeters, 1e-6)
    }
}
