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

    /**
     * Explicit schema migrations registry.
     * Version increments MUST append a non-destructive Migration(from, to) here.
     */
    val ALL_MIGRATIONS: Array<Migration> = arrayOf(MIGRATION_1_2)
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
        const val SCHEMA_VERSION = 2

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
