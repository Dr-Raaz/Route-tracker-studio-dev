package com.wayline.gps.tracking.db

import android.content.Context
import androidx.room.Database
import androidx.room.Room
import androidx.room.RoomDatabase
import androidx.room.TypeConverters
import androidx.room.migration.Migration
import androidx.sqlite.db.SupportSQLiteDatabase

object TrackingDatabaseMigrations {
    val MIGRATION_1_2 = object : Migration(1, 2) {
        override fun migrate(db: SupportSQLiteDatabase) {
            db.execSQL(
                """
                CREATE TABLE IF NOT EXISTS `group_ride_records` (
                    `ride_id` TEXT NOT NULL,
                    `name` TEXT NOT NULL,
                    `group_username` TEXT,
                    `destination` TEXT,
                    `transport_category` TEXT NOT NULL,
                    `role` TEXT NOT NULL,
                    `status` TEXT NOT NULL,
                    `participant_count` INTEGER NOT NULL,
                    `participant_names_json` TEXT NOT NULL,
                    `created_at` INTEGER NOT NULL,
                    `started_at` INTEGER NOT NULL,
                    `ended_at` INTEGER,
                    `updated_at` INTEGER NOT NULL,
                    `duration_ms` INTEGER NOT NULL,
                    `distance_meters` REAL NOT NULL,
                    `average_speed_mps` REAL,
                    `max_speed_mps` REAL,
                    `sample_count` INTEGER NOT NULL,
                    `start_latitude` REAL,
                    `start_longitude` REAL,
                    `end_latitude` REAL,
                    `end_longitude` REAL,
                    `preview_coordinates_json` TEXT NOT NULL,
                    `checkpoint_capture_at` INTEGER,
                    PRIMARY KEY(`ride_id`)
                )
                """.trimIndent()
            )
            db.execSQL(
                "CREATE INDEX IF NOT EXISTS `index_group_ride_records_status` ON `group_ride_records` (`status`)"
            )
            db.execSQL(
                "CREATE INDEX IF NOT EXISTS `index_group_ride_records_started_at` ON `group_ride_records` (`started_at`)"
            )
            db.execSQL(
                "CREATE INDEX IF NOT EXISTS `index_group_ride_records_updated_at` ON `group_ride_records` (`updated_at`)"
            )

            db.execSQL(
                """
                CREATE TABLE IF NOT EXISTS `group_ride_samples` (
                    `id` INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
                    `ride_id` TEXT NOT NULL,
                    `ordinal` INTEGER,
                    `sample_key` TEXT,
                    `latitude` REAL NOT NULL,
                    `longitude` REAL NOT NULL,
                    `timestamp` INTEGER NOT NULL,
                    `captured_at` INTEGER NOT NULL,
                    `elapsed_realtime_nanos` INTEGER,
                    `accuracy_meters` REAL NOT NULL,
                    `altitude_meters` REAL,
                    `vertical_accuracy_meters` REAL,
                    `speed_mps` REAL,
                    `speed_accuracy_mps` REAL,
                    `bearing_degrees` REAL,
                    `bearing_accuracy_degrees` REAL,
                    `provider` TEXT,
                    `source` TEXT NOT NULL,
                    `is_mock` INTEGER NOT NULL,
                    FOREIGN KEY(`ride_id`) REFERENCES `group_ride_records`(`ride_id`) ON UPDATE CASCADE ON DELETE CASCADE
                )
                """.trimIndent()
            )
            db.execSQL(
                "CREATE INDEX IF NOT EXISTS `index_group_ride_samples_ride_id` ON `group_ride_samples` (`ride_id`)"
            )
            db.execSQL(
                "CREATE INDEX IF NOT EXISTS `index_group_ride_samples_timestamp` ON `group_ride_samples` (`timestamp`)"
            )
            db.execSQL(
                "CREATE INDEX IF NOT EXISTS `index_group_ride_samples_ride_id_timestamp` ON `group_ride_samples` (`ride_id`, `timestamp`)"
            )
            db.execSQL(
                "CREATE UNIQUE INDEX IF NOT EXISTS `index_group_ride_samples_sample_key` ON `group_ride_samples` (`sample_key`)"
            )
        }
    }

    val MIGRATION_2_3 = object : Migration(2, 3) {
        override fun migrate(db: SupportSQLiteDatabase) {
            // 1. Rebuild group_ride_records preserving every v2 row with deterministic legacy local_record_id
            //    and NULL participant_user_id (unknown legacy ownership; never assigned to a signed-in user).
            db.execSQL(
                """
                CREATE TABLE IF NOT EXISTS `group_ride_records_v3` (
                    `local_record_id` TEXT NOT NULL,
                    `ride_id` TEXT NOT NULL,
                    `participant_user_id` TEXT,
                    `tracking_session_id` TEXT NOT NULL,
                    `name` TEXT NOT NULL,
                    `group_username` TEXT,
                    `destination` TEXT,
                    `transport_category` TEXT NOT NULL,
                    `role` TEXT NOT NULL,
                    `status` TEXT NOT NULL,
                    `participant_count` INTEGER NOT NULL,
                    `participant_names_json` TEXT NOT NULL,
                    `created_at` INTEGER NOT NULL,
                    `started_at` INTEGER NOT NULL,
                    `ended_at` INTEGER,
                    `updated_at` INTEGER NOT NULL,
                    `duration_ms` INTEGER NOT NULL,
                    `distance_meters` REAL NOT NULL,
                    `average_speed_mps` REAL,
                    `max_speed_mps` REAL,
                    `sample_count` INTEGER NOT NULL,
                    `start_latitude` REAL,
                    `start_longitude` REAL,
                    `end_latitude` REAL,
                    `end_longitude` REAL,
                    `preview_coordinates_json` TEXT NOT NULL,
                    `checkpoint_capture_at` INTEGER,
                    PRIMARY KEY(`local_record_id`)
                )
                """.trimIndent()
            )
            db.execSQL(
                """
                INSERT INTO `group_ride_records_v3` (
                    `local_record_id`, `ride_id`, `participant_user_id`, `tracking_session_id`,
                    `name`, `group_username`, `destination`, `transport_category`, `role`, `status`,
                    `participant_count`, `participant_names_json`, `created_at`, `started_at`, `ended_at`,
                    `updated_at`, `duration_ms`, `distance_meters`, `average_speed_mps`, `max_speed_mps`,
                    `sample_count`, `start_latitude`, `start_longitude`, `end_latitude`, `end_longitude`,
                    `preview_coordinates_json`, `checkpoint_capture_at`
                )
                SELECT
                    'legacy:' || `ride_id`,
                    `ride_id`,
                    NULL,
                    'legacy-session:' || `ride_id`,
                    `name`,
                    `group_username`,
                    `destination`,
                    `transport_category`,
                    `role`,
                    `status`,
                    `participant_count`,
                    `participant_names_json`,
                    `created_at`,
                    `started_at`,
                    `ended_at`,
                    `updated_at`,
                    `duration_ms`,
                    `distance_meters`,
                    `average_speed_mps`,
                    `max_speed_mps`,
                    `sample_count`,
                    `start_latitude`,
                    `start_longitude`,
                    `end_latitude`,
                    `end_longitude`,
                    `preview_coordinates_json`,
                    `checkpoint_capture_at`
                FROM `group_ride_records`
                """.trimIndent()
            )

            // 2. Stage all existing v2 samples into a temporary table before swapping tables so the
            //    recreated group_ride_samples FK literally targets `group_ride_records`(`local_record_id`)
            //    across all Android SQLite versions (API 24+).
            db.execSQL(
                """
                CREATE TABLE IF NOT EXISTS `group_ride_samples_v3_temp` (
                    `id` INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
                    `local_record_id` TEXT NOT NULL,
                    `ride_id` TEXT NOT NULL,
                    `tracking_session_id` TEXT NOT NULL,
                    `ordinal` INTEGER,
                    `sample_key` TEXT,
                    `latitude` REAL NOT NULL,
                    `longitude` REAL NOT NULL,
                    `timestamp` INTEGER NOT NULL,
                    `captured_at` INTEGER NOT NULL,
                    `elapsed_realtime_nanos` INTEGER,
                    `accuracy_meters` REAL NOT NULL,
                    `altitude_meters` REAL,
                    `vertical_accuracy_meters` REAL,
                    `speed_mps` REAL,
                    `speed_accuracy_mps` REAL,
                    `bearing_degrees` REAL,
                    `bearing_accuracy_degrees` REAL,
                    `provider` TEXT,
                    `source` TEXT NOT NULL,
                    `is_mock` INTEGER NOT NULL
                )
                """.trimIndent()
            )
            db.execSQL(
                """
                INSERT INTO `group_ride_samples_v3_temp` (
                    `id`, `local_record_id`, `ride_id`, `tracking_session_id`,
                    `ordinal`, `sample_key`, `latitude`, `longitude`, `timestamp`, `captured_at`,
                    `elapsed_realtime_nanos`, `accuracy_meters`, `altitude_meters`,
                    `vertical_accuracy_meters`, `speed_mps`, `speed_accuracy_mps`,
                    `bearing_degrees`, `bearing_accuracy_degrees`, `provider`, `source`, `is_mock`
                )
                SELECT
                    `id`,
                    'legacy:' || `ride_id`,
                    `ride_id`,
                    'legacy-session:' || `ride_id`,
                    `ordinal`,
                    `sample_key`,
                    `latitude`,
                    `longitude`,
                    `timestamp`,
                    `captured_at`,
                    `elapsed_realtime_nanos`,
                    `accuracy_meters`,
                    `altitude_meters`,
                    `vertical_accuracy_meters`,
                    `speed_mps`,
                    `speed_accuracy_mps`,
                    `bearing_degrees`,
                    `bearing_accuracy_degrees`,
                    `provider`,
                    `source`,
                    `is_mock`
                FROM `group_ride_samples`
                """.trimIndent()
            )

            // 3. Drop child table before parent table, swap parent table, recreate exact Room indexes.
            db.execSQL("DROP TABLE `group_ride_samples`")
            db.execSQL("DROP TABLE `group_ride_records`")
            db.execSQL("ALTER TABLE `group_ride_records_v3` RENAME TO `group_ride_records`")

            db.execSQL(
                "CREATE INDEX IF NOT EXISTS `index_group_ride_records_status` ON `group_ride_records` (`status`)"
            )
            db.execSQL(
                "CREATE INDEX IF NOT EXISTS `index_group_ride_records_started_at` ON `group_ride_records` (`started_at`)"
            )
            db.execSQL(
                "CREATE INDEX IF NOT EXISTS `index_group_ride_records_updated_at` ON `group_ride_records` (`updated_at`)"
            )
            db.execSQL(
                "CREATE INDEX IF NOT EXISTS `index_group_ride_records_ride_id` ON `group_ride_records` (`ride_id`)"
            )
            db.execSQL(
                "CREATE INDEX IF NOT EXISTS `index_group_ride_records_participant_user_id` ON `group_ride_records` (`participant_user_id`)"
            )
            db.execSQL(
                "CREATE INDEX IF NOT EXISTS `index_group_ride_records_ride_id_participant_user_id` ON `group_ride_records` (`ride_id`, `participant_user_id`)"
            )
            db.execSQL(
                "CREATE UNIQUE INDEX IF NOT EXISTS `index_group_ride_records_tracking_session_id` ON `group_ride_records` (`tracking_session_id`)"
            )

            // 4. Recreate group_ride_samples with FK to group_ride_records(local_record_id) and restore rows.
            db.execSQL(
                """
                CREATE TABLE IF NOT EXISTS `group_ride_samples` (
                    `id` INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
                    `local_record_id` TEXT NOT NULL,
                    `ride_id` TEXT NOT NULL,
                    `tracking_session_id` TEXT NOT NULL,
                    `ordinal` INTEGER,
                    `sample_key` TEXT,
                    `latitude` REAL NOT NULL,
                    `longitude` REAL NOT NULL,
                    `timestamp` INTEGER NOT NULL,
                    `captured_at` INTEGER NOT NULL,
                    `elapsed_realtime_nanos` INTEGER,
                    `accuracy_meters` REAL NOT NULL,
                    `altitude_meters` REAL,
                    `vertical_accuracy_meters` REAL,
                    `speed_mps` REAL,
                    `speed_accuracy_mps` REAL,
                    `bearing_degrees` REAL,
                    `bearing_accuracy_degrees` REAL,
                    `provider` TEXT,
                    `source` TEXT NOT NULL,
                    `is_mock` INTEGER NOT NULL,
                    FOREIGN KEY(`local_record_id`) REFERENCES `group_ride_records`(`local_record_id`) ON UPDATE CASCADE ON DELETE CASCADE
                )
                """.trimIndent()
            )
            db.execSQL(
                """
                INSERT INTO `group_ride_samples` (
                    `id`, `local_record_id`, `ride_id`, `tracking_session_id`,
                    `ordinal`, `sample_key`, `latitude`, `longitude`, `timestamp`, `captured_at`,
                    `elapsed_realtime_nanos`, `accuracy_meters`, `altitude_meters`,
                    `vertical_accuracy_meters`, `speed_mps`, `speed_accuracy_mps`,
                    `bearing_degrees`, `bearing_accuracy_degrees`, `provider`, `source`, `is_mock`
                )
                SELECT
                    `id`, `local_record_id`, `ride_id`, `tracking_session_id`,
                    `ordinal`, `sample_key`, `latitude`, `longitude`, `timestamp`, `captured_at`,
                    `elapsed_realtime_nanos`, `accuracy_meters`, `altitude_meters`,
                    `vertical_accuracy_meters`, `speed_mps`, `speed_accuracy_mps`,
                    `bearing_degrees`, `bearing_accuracy_degrees`, `provider`, `source`, `is_mock`
                FROM `group_ride_samples_v3_temp`
                """.trimIndent()
            )
            db.execSQL("DROP TABLE `group_ride_samples_v3_temp`")

            db.execSQL(
                "CREATE INDEX IF NOT EXISTS `index_group_ride_samples_local_record_id` ON `group_ride_samples` (`local_record_id`)"
            )
            db.execSQL(
                "CREATE INDEX IF NOT EXISTS `index_group_ride_samples_ride_id` ON `group_ride_samples` (`ride_id`)"
            )
            db.execSQL(
                "CREATE INDEX IF NOT EXISTS `index_group_ride_samples_tracking_session_id` ON `group_ride_samples` (`tracking_session_id`)"
            )
            db.execSQL(
                "CREATE INDEX IF NOT EXISTS `index_group_ride_samples_timestamp` ON `group_ride_samples` (`timestamp`)"
            )
            db.execSQL(
                "CREATE INDEX IF NOT EXISTS `index_group_ride_samples_local_record_id_timestamp` ON `group_ride_samples` (`local_record_id`, `timestamp`)"
            )
            db.execSQL(
                "CREATE INDEX IF NOT EXISTS `index_group_ride_samples_ride_id_timestamp` ON `group_ride_samples` (`ride_id`, `timestamp`)"
            )
            db.execSQL(
                "CREATE UNIQUE INDEX IF NOT EXISTS `index_group_ride_samples_sample_key` ON `group_ride_samples` (`sample_key`)"
            )
            db.query("PRAGMA foreign_key_check('group_ride_samples')").use { cursor ->
                if (cursor.moveToFirst()) {
                    throw IllegalStateException("MIGRATION_2_3 detected foreign key violations in group_ride_samples.")
                }
            }
        }
    }

    /**
     * Explicit schema migrations registry.
     * Version increments MUST append a non-destructive Migration(from, to) here.
     */
    val ALL_MIGRATIONS: Array<Migration> = arrayOf(MIGRATION_1_2, MIGRATION_2_3)
}

@Database(
    entities = [
        TrackingSessionEntity::class,
        GpsSampleEntity::class,
        GroupRideRecordEntity::class,
        GroupRideSampleEntity::class
    ],
    version = TrackingDatabase.SCHEMA_VERSION,
    exportSchema = true
)
@TypeConverters(TrackingTypeConverters::class)
abstract class TrackingDatabase : RoomDatabase() {

    abstract fun trackingSessionDao(): TrackingSessionDao

    abstract fun gpsSampleDao(): GpsSampleDao

    abstract fun groupRideRecordDao(): GroupRideRecordDao

    abstract fun groupRideSampleDao(): GroupRideSampleDao

    companion object {
        const val DATABASE_NAME = "wayline_tracking.db"
        const val SCHEMA_VERSION = 3

        @Volatile
        private var instance: TrackingDatabase? = null

        fun getInstance(context: Context): TrackingDatabase {
            return instance ?: synchronized(this) {
                instance ?: buildDatabase(context.applicationContext).also { created ->
                    instance = created
                }
            }
        }

        private fun buildDatabase(appContext: Context): TrackingDatabase {
            return Room.databaseBuilder(
                appContext,
                TrackingDatabase::class.java,
                DATABASE_NAME
            )
                .addMigrations(*TrackingDatabaseMigrations.ALL_MIGRATIONS)
                .setJournalMode(JournalMode.WRITE_AHEAD_LOGGING)
                .build()
        }
    }
}
