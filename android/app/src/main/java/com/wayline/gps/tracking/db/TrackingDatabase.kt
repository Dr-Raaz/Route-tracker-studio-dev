package com.wayline.gps.tracking.db

import android.content.Context
import androidx.room.Database
import androidx.room.Room
import androidx.room.RoomDatabase
import androidx.room.TypeConverters
import androidx.room.migration.Migration

object TrackingDatabaseMigrations {
    /**
     * Explicit schema migrations registry.
     * Version increments MUST append a non-destructive Migration(from, to) here.
     */
    val ALL_MIGRATIONS: Array<Migration> = emptyArray()
}

@Database(
    entities = [
        TrackingSessionEntity::class,
        GpsSampleEntity::class
    ],
    version = TrackingDatabase.SCHEMA_VERSION,
    exportSchema = true
)
@TypeConverters(TrackingTypeConverters::class)
abstract class TrackingDatabase : RoomDatabase() {

    abstract fun trackingSessionDao(): TrackingSessionDao

    abstract fun gpsSampleDao(): GpsSampleDao

    companion object {
        const val DATABASE_NAME = "wayline_tracking.db"
        const val SCHEMA_VERSION = 1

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
