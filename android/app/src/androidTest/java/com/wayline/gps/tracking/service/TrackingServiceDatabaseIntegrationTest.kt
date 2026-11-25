package com.wayline.gps.tracking.service

import android.content.Context
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.wayline.gps.tracking.db.NewTrackingSession
import com.wayline.gps.tracking.db.TrackingDatabase
import com.wayline.gps.tracking.db.TrackingDatabaseMigrations
import com.wayline.gps.tracking.db.TrackingRepository
import com.wayline.gps.tracking.db.TrackingSessionSource
import com.wayline.gps.tracking.db.TrackingSessionStatus
import com.wayline.gps.tracking.location.FusedLocationEngine
import com.wayline.gps.tracking.location.LocationClientGateway
import com.wayline.gps.tracking.location.LocationClientSubscription
import com.wayline.gps.tracking.location.LocationEngineConfig
import com.wayline.gps.tracking.location.LocationPermissionChecker
import com.wayline.gps.tracking.location.LocationSettingsInspector
import com.wayline.gps.tracking.location.NativeLocationMeasurement
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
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

    @Test
    fun sharedPreferencesConfigStorePersistsFullConfigAndClearsOnCompletion() = runTest {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val configStore = SharedPreferencesTrackingConfigStore(context)
        configStore.clearAll()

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
        val controllerScope = CoroutineScope(SupervisorJob() + UnconfinedTestDispatcher(testScheduler))
        val controllerRepository = TrackingRepository(
            database = database,
            ioDispatcher = UnconfinedTestDispatcher(testScheduler),
            clockMs = { now }
        )
        val customConfig = LocationEngineConfig(
            intervalMillis = 2_000L,
            minUpdateIntervalMillis = 1_000L,
            maxUpdateDelayMillis = 10_000L,
            minUpdateDistanceMeters = 4.5f,
            priority = com.google.android.gms.location.Priority.PRIORITY_BALANCED_POWER_ACCURACY,
            waitForAccurateLocation = true
        )

        val initialController = TrackingServiceController(
            repository = controllerRepository,
            locationEngine = engine,
            permissionChecker = object : LocationPermissionChecker {
                override fun hasLocationPermission(): Boolean = true
            },
            serviceScope = controllerScope,
            clockMs = { now },
            configStore = configStore
        )

        assertTrue(
            initialController.startSession(
                TrackingStartRequest(
                    sessionId = "jrn-prefs-1",
                    sessionName = "Config Persist",
                    locationConfig = customConfig
                )
            ) is SessionStartOutcome.Started
        )

        val reloaded = configStore.loadConfig("jrn-prefs-1")
        assertNotNull(reloaded)
        assertEquals(customConfig, reloaded)

        // Simulate service process recreation by instantiating a fresh controller reading the same DB + prefs
        controllerScope.cancel()
        val recoveryGateway = FakeGateway()
        val recoveryEngine = FusedLocationEngine(
            clientGateway = recoveryGateway,
            permissionChecker = object : LocationPermissionChecker {
                override fun hasLocationPermission(): Boolean = true
            },
            settingsInspector = object : LocationSettingsInspector {
                override fun isLocationEnabled(): Boolean = true
            },
            clockMs = { now }
        )
        val recoveryScope = CoroutineScope(SupervisorJob() + UnconfinedTestDispatcher(testScheduler))
        val recoveryController = TrackingServiceController(
            repository = controllerRepository,
            locationEngine = recoveryEngine,
            permissionChecker = object : LocationPermissionChecker {
                override fun hasLocationPermission(): Boolean = true
            },
            serviceScope = recoveryScope,
            clockMs = { now },
            configStore = configStore
        )

        val recovered = recoveryController.recoverUnfinishedRecordingSession()
        assertTrue(recovered is SessionStartOutcome.Started)
        assertEquals(customConfig, recoveryGateway.lastConfig)

        now += 10_000L
        assertTrue(recoveryController.stopSession(TrackingSessionStatus.COMPLETED) is SessionStopOutcome.Stopped)
        assertEquals(null, configStore.loadConfig("jrn-prefs-1"))

        recoveryScope.cancel()
        configStore.clearAll()
    }

    @Test
    fun recoveryProviderFailureFinalizesNativeSessionAsInterruptedInRoom() = runTest {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val configStore = SharedPreferencesTrackingConfigStore(context)
        configStore.clearAll()

        var now = 1_760_000_000_000L
        val controllerRepository = TrackingRepository(
            database = database,
            ioDispatcher = UnconfinedTestDispatcher(testScheduler),
            clockMs = { now }
        )

        controllerRepository.createSession(
            NewTrackingSession(
                id = "jrn-room-recover-fail",
                name = "Native Recovery Fail",
                status = TrackingSessionStatus.RECORDING,
                source = TrackingSessionSource.GPS,
                providerKind = TrackingServiceController.NATIVE_PROVIDER_KIND,
                createdAt = now
            )
        )
        controllerRepository.createSession(
            NewTrackingSession(
                id = "jrn-room-gpx",
                name = "GPX Sibling",
                status = TrackingSessionStatus.RECORDING,
                source = TrackingSessionSource.GPX,
                providerKind = TrackingServiceController.NATIVE_PROVIDER_KIND,
                createdAt = now + 1
            )
        )
        configStore.saveConfig("jrn-room-recover-fail", LocationEngineConfig(intervalMillis = 3_000L))

        val gateway = FakeGateway(
            registrationError = IllegalStateException("Provider registration rejected on restart")
        )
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
        val controllerScope = CoroutineScope(SupervisorJob() + UnconfinedTestDispatcher(testScheduler))
        val controller = TrackingServiceController(
            repository = controllerRepository,
            locationEngine = engine,
            permissionChecker = object : LocationPermissionChecker {
                override fun hasLocationPermission(): Boolean = true
            },
            serviceScope = controllerScope,
            clockMs = { now },
            configStore = configStore
        )

        now += 7_000L
        val outcome = controller.recoverUnfinishedRecordingSession()

        assertTrue(outcome is SessionStartOutcome.Failed)
        assertEquals(TrackingServicePhase.ERROR, controller.getPhase())

        val recovered = repository.getSession("jrn-room-recover-fail")!!
        assertEquals(TrackingSessionStatus.INTERRUPTED, recovered.status)
        assertEquals(7_000L, recovered.durationMs)
        assertEquals(null, configStore.loadConfig("jrn-room-recover-fail"))

        // Non-native GPX session remains RECORDING
        assertEquals(TrackingSessionStatus.RECORDING, repository.getSession("jrn-room-gpx")!!.status)

        controllerScope.cancel()
        configStore.clearAll()
    }

    @Test
    fun intentionalStopDuringSuspendedStartCompletesCleanlyInRoom() = runTest {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val configStore = SharedPreferencesTrackingConfigStore(context)
        configStore.clearAll()

        var now = 1_760_000_000_000L
        val gate = CompletableDeferred<Unit>()
        val gateway = FakeGateway(registrationGate = gate)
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
        val controllerRepository = TrackingRepository(
            database = database,
            ioDispatcher = UnconfinedTestDispatcher(testScheduler),
            clockMs = { now }
        )
        val controllerScope = CoroutineScope(SupervisorJob() + UnconfinedTestDispatcher(testScheduler))
        val controller = TrackingServiceController(
            repository = controllerRepository,
            locationEngine = engine,
            permissionChecker = object : LocationPermissionChecker {
                override fun hasLocationPermission(): Boolean = true
            },
            serviceScope = controllerScope,
            clockMs = { now },
            configStore = configStore
        )

        var startOutcome: SessionStartOutcome? = null
        val startJob = launch {
            startOutcome = controller.startSession(
                TrackingStartRequest(sessionId = "jrn-room-suspend-stop", sessionName = "Suspended Run")
            )
        }
        testScheduler.runCurrent()
        assertEquals(TrackingServicePhase.STARTING, controller.getPhase())

        now += 5_000L
        var stopOutcome: SessionStopOutcome? = null
        val stopJob = launch {
            stopOutcome = controller.stopSession(TrackingSessionStatus.COMPLETED)
        }
        testScheduler.runCurrent()

        gate.complete(Unit)
        startJob.join()
        stopJob.join()

        assertTrue(startOutcome is SessionStartOutcome.Cancelled)
        assertTrue(stopOutcome is SessionStopOutcome.Stopped)
        assertEquals(TrackingServicePhase.IDLE, controller.getPhase())
        assertEquals(null, TrackingServiceStateRegistry.current().lastError)
        assertEquals(null, configStore.loadConfig("jrn-room-suspend-stop"))

        val persisted = repository.getSession("jrn-room-suspend-stop")!!
        assertEquals(TrackingSessionStatus.COMPLETED, persisted.status)
        assertEquals(5_000L, persisted.durationMs)

        controllerScope.cancel()
        configStore.clearAll()
    }

    private class FakeGateway(
        private val registrationGate: CompletableDeferred<Unit>? = null,
        private val registrationError: Throwable? = null
    ) : LocationClientGateway {
        var unregisterCount = 0
        var lastConfig: LocationEngineConfig? = null
        private var onLocationsCb: ((List<NativeLocationMeasurement>) -> Unit)? = null

        override suspend fun registerUpdates(
            config: LocationEngineConfig,
            onLocations: (List<NativeLocationMeasurement>) -> Unit,
            onAvailability: (Boolean) -> Unit,
            onFailure: (Throwable) -> Unit
        ): Result<LocationClientSubscription> {
            lastConfig = config
            registrationGate?.await()
            registrationError?.let { err ->
                return Result.failure(err)
            }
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
