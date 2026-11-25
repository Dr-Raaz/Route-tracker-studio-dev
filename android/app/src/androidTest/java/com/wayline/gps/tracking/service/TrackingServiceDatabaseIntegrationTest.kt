package com.wayline.gps.tracking.service

import android.content.Context
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.wayline.gps.tracking.db.TrackingDatabase
import com.wayline.gps.tracking.db.TrackingDatabaseMigrations
import com.wayline.gps.tracking.db.TrackingRepository
import com.wayline.gps.tracking.db.TrackingSessionStatus
import com.wayline.gps.tracking.location.FusedLocationEngine
import com.wayline.gps.tracking.location.LocationClientGateway
import com.wayline.gps.tracking.location.LocationClientSubscription
import com.wayline.gps.tracking.location.LocationEngineConfig
import com.wayline.gps.tracking.location.LocationPermissionChecker
import com.wayline.gps.tracking.location.LocationSettingsInspector
import com.wayline.gps.tracking.location.NativeLocationMeasurement
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(AndroidJUnit4::class)
class TrackingServiceDatabaseIntegrationTest {

    private lateinit var database: TrackingDatabase
    private lateinit var repository: TrackingRepository

    @Before
    fun setUp() {
        TrackingServiceStateRegistry.resetForTesting()
        val context = ApplicationProvider.getApplicationContext<Context>()
        database = Room.inMemoryDatabaseBuilder(context, TrackingDatabase::class.java)
            .addMigrations(*TrackingDatabaseMigrations.ALL_MIGRATIONS)
            .allowMainThreadQueries()
            .build()
        repository = TrackingRepository(database)
    }

    @After
    fun tearDown() {
        database.close()
    }

    @Test
    fun controllerPersistsSamplesToRealRoomDatabaseAndPreventsPostStopWrites() = runTest {
        var now = 1_760_000_000_000L
        val gateway = FakeGateway()
        val engine = FusedLocationEngine(
            clientGateway = gateway,
            permissionChecker = object : LocationPermissionChecker {
                override fun hasLocationPermission(): Boolean = true
            },
            settingsInspector = object : LocationSettingsInspector {
                override fun isLocationEnabled(): Boolean = true
            },
            clockMs = { now }
        )
        val controllerScope = CoroutineScope(SupervisorJob() + StandardTestDispatcher(testScheduler))
        val controllerRepository = TrackingRepository(
            database = database,
            ioDispatcher = UnconfinedTestDispatcher(testScheduler),
            clockMs = { now }
        )
        val controller = TrackingServiceController(
            repository = controllerRepository,
            locationEngine = engine,
            permissionChecker = object : LocationPermissionChecker {
                override fun hasLocationPermission(): Boolean = true
            },
            serviceScope = controllerScope,
            clockMs = { now }
        )

        val started = controller.startSession(
            TrackingStartRequest(sessionId = "jrn-room-int", sessionName = "Room Service Run")
        )
        assertTrue(started is SessionStartOutcome.Started)

        now = 1_760_000_005_000L
        gateway.emitSample(37.8049, -122.4440, now)
        now = 1_760_000_010_000L
        gateway.emitSample(37.8053, -122.4436, now)
        advanceUntilIdle()

        val recorded = repository.getSamplesForSession("jrn-room-int")
        assertEquals(2, recorded.size)
        assertEquals(listOf(1_760_000_005_000L, 1_760_000_010_000L), recorded.map { it.timestamp })

        now = 1_760_000_015_000L
        val stopped = controller.stopSession()
        assertTrue(stopped is SessionStopOutcome.Stopped)

        // Post-stop fix must not be written to SQLite
        gateway.emitSample(37.8099, -122.4499, 1_760_000_020_000L)
        advanceUntilIdle()

        val finalSession = repository.getSession("jrn-room-int")
        assertNotNull(finalSession)
        assertEquals(TrackingSessionStatus.COMPLETED, finalSession!!.status)
        assertEquals(2, finalSession.sampleCount)
        assertEquals(15_000L, finalSession.durationMs)
        assertEquals(1, gateway.unregisterCount)

        controllerScope.cancel()
    }

    private class FakeGateway : LocationClientGateway {
        var unregisterCount = 0
        private var onLocationsCb: ((List<NativeLocationMeasurement>) -> Unit)? = null

        override suspend fun registerUpdates(
            config: LocationEngineConfig,
            onLocations: (List<NativeLocationMeasurement>) -> Unit,
            onAvailability: (Boolean) -> Unit,
            onFailure: (Throwable) -> Unit
        ): Result<LocationClientSubscription> {
            onLocationsCb = onLocations
            return Result.success(
                object : LocationClientSubscription {
                    override fun unregister() {
                        unregisterCount += 1
                    }
                }
            )
        }

        fun emitSample(lat: Double, lng: Double, timestampMs: Long) {
            onLocationsCb?.invoke(
                listOf(
                    NativeLocationMeasurement(
                        latitude = lat,
                        longitude = lng,
                        timestampMs = timestampMs,
                        capturedAtMs = timestampMs,
                        elapsedRealtimeNanos = 123_456L,
                        accuracyMeters = 7.0,
                        altitudeMeters = 10.0,
                        verticalAccuracyMeters = 2.0,
                        speedMps = 2.0,
                        speedAccuracyMps = 0.2,
                        bearingDegrees = 180.0,
                        bearingAccuracyDegrees = 5.0,
                        provider = "fused",
                        isMock = false
                    )
                )
            )
        }
    }
}
