package com.wayline.gps.tracking.service

import android.content.Context
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.wayline.gps.tracking.db.NewGpsSample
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
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.Executor
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(AndroidJUnit4::class)
class TrackingServiceDatabaseIntegrationTest {

    private lateinit var database: TrackingDatabase
    private lateinit var repository: TrackingRepository

    @Before
    fun setUp() {
        TrackingServiceStateRegistry.resetForTesting()
        TrackingLifecycleCoordinator.shared.resetForTesting()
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
            clockMs = { now },
            lifecycleCoordinator = TrackingLifecycleCoordinator()
        )

        try {
            val started = controller.startSession(
                TrackingStartRequest(sessionId = "jrn-room-int", sessionName = "Room Service Run")
            )
            assertTrue(started is SessionStartOutcome.Started)

            now = 1_760_000_005_000L
            gateway.emitSample(37.8049, -122.4440, now)
            now = 1_760_000_010_000L
            gateway.emitSample(37.8053, -122.4436, now)
            advanceUntilIdle()
            controller.awaitPendingSampleWrites()

            val recorded = repository.getSamplesForSession("jrn-room-int")
            assertEquals(2, recorded.size)
            assertEquals(listOf(1_760_000_005_000L, 1_760_000_010_000L), recorded.map { it.timestamp })

            now = 1_760_000_015_000L
            val stopped = controller.stopSession()
            assertTrue(stopped is SessionStopOutcome.Stopped)

            // Post-stop fix must not be written to SQLite
            gateway.emitSample(37.8099, -122.4499, 1_760_000_020_000L)
            advanceUntilIdle()
            controller.awaitPendingSampleWrites()

            val finalSession = repository.getSession("jrn-room-int")
            assertNotNull(finalSession)
            assertEquals(TrackingSessionStatus.COMPLETED, finalSession!!.status)
            assertEquals(2, finalSession.sampleCount)
            assertEquals(15_000L, finalSession.durationMs)
            assertEquals(1, gateway.unregisterCount)
        } finally {
            controllerScope.cancel()
        }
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

        val coordinator = TrackingLifecycleCoordinator()
        val initialController = TrackingServiceController(
            repository = controllerRepository,
            locationEngine = engine,
            permissionChecker = object : LocationPermissionChecker {
                override fun hasLocationPermission(): Boolean = true
            },
            serviceScope = controllerScope,
            clockMs = { now },
            configStore = configStore,
            lifecycleCoordinator = coordinator
        )
        val recoveryScope = CoroutineScope(SupervisorJob() + UnconfinedTestDispatcher(testScheduler))

        try {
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
            val recoveryController = TrackingServiceController(
                repository = controllerRepository,
                locationEngine = recoveryEngine,
                permissionChecker = object : LocationPermissionChecker {
                    override fun hasLocationPermission(): Boolean = true
                },
                serviceScope = recoveryScope,
                clockMs = { now },
                configStore = configStore,
                lifecycleCoordinator = coordinator
            )

            val recovered = recoveryController.recoverUnfinishedRecordingSession()
            assertTrue(recovered is SessionStartOutcome.Started)
            assertEquals(customConfig, recoveryGateway.lastConfig)

            now += 10_000L
            assertTrue(recoveryController.stopSession(TrackingSessionStatus.COMPLETED) is SessionStopOutcome.Stopped)
            assertEquals(null, configStore.loadConfig("jrn-prefs-1"))
        } finally {
            controllerScope.cancel()
            recoveryScope.cancel()
            configStore.clearAll()
        }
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
            configStore = configStore,
            lifecycleCoordinator = TrackingLifecycleCoordinator()
        )

        try {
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
        } finally {
            controllerScope.cancel()
            configStore.clearAll()
        }
    }

    @Test
    fun intentionalStopDuringSuspendedStartCompletesCleanlyInRoom() = runTest {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val configStore = SharedPreferencesTrackingConfigStore(context)
        configStore.clearAll()

        var now = 1_760_000_000_000L
        val registrationStarted = CompletableDeferred<Unit>()
        val gate = CompletableDeferred<Unit>()
        val gateway = FakeGateway(
            registrationGate = gate,
            registrationStarted = registrationStarted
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
            configStore = configStore,
            lifecycleCoordinator = TrackingLifecycleCoordinator()
        )

        try {
            var startOutcome: SessionStartOutcome? = null
            val startJob = launch {
                startOutcome = controller.startSession(
                    TrackingStartRequest(sessionId = "jrn-room-suspend-stop", sessionName = "Suspended Run")
                )
            }
            registrationStarted.await()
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
            assertEquals(5_000L, (stopOutcome as SessionStopOutcome.Stopped).session?.durationMs)
            assertEquals(TrackingServicePhase.IDLE, controller.getPhase())
            assertEquals(null, TrackingServiceStateRegistry.current().lastError)
            assertEquals(null, configStore.loadConfig("jrn-room-suspend-stop"))

            val persisted = repository.getSession("jrn-room-suspend-stop")!!
            assertEquals(TrackingSessionStatus.COMPLETED, persisted.status)
            assertEquals(5_000L, persisted.durationMs)
        } finally {
            gate.complete(Unit)
            controllerScope.cancel()
            configStore.clearAll()
        }
    }

    @Test
    fun stopSessionDrainsPreStopQueuedSamplesToRealRoomDatabaseWithoutExplicitFlush() = runTest {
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
            clockMs = { now },
            lifecycleCoordinator = TrackingLifecycleCoordinator()
        )

        try {
            assertTrue(
                controller.startSession(
                    TrackingStartRequest(sessionId = "jrn-room-drain", sessionName = "Room Pre-Stop Drain")
                ) is SessionStartOutcome.Started
            )

            now = 1_760_000_004_000L
            gateway.emitSample(37.8049, -122.4440, now)
            now = 1_760_000_008_000L
            gateway.emitSample(37.8053, -122.4436, now)

            // Stop immediately before StandardTestDispatcher or Room executes the queued sample coroutines
            now = 1_760_000_012_000L
            val stopped = controller.stopSession(TrackingSessionStatus.COMPLETED)
            assertTrue(stopped is SessionStopOutcome.Stopped)
            val stoppedSession = (stopped as SessionStopOutcome.Stopped).session
            assertNotNull(stoppedSession)
            assertEquals(TrackingSessionStatus.COMPLETED, stoppedSession!!.status)
            assertEquals(2, stoppedSession.sampleCount)
            assertEquals(12_000L, stoppedSession.durationMs)
            assertEquals(2, repository.getSampleCount("jrn-room-drain"))

            // Post-stop fix must still be rejected
            gateway.emitSample(37.8099, -122.4499, 1_760_000_020_000L)
            advanceUntilIdle()
            controller.awaitPendingSampleWrites()

            assertEquals(2, repository.getSampleCount("jrn-room-drain"))
        } finally {
            controllerScope.cancel()
        }
    }

    @Test
    fun concurrentStopWhileStartIsPersistingInRoomPreservesDurationAndStatus() = runTest {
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
            configStore = configStore,
            lifecycleCoordinator = TrackingLifecycleCoordinator()
        )

        try {
            var startOutcome: SessionStartOutcome? = null
            val startJob = launch {
                startOutcome = controller.startSession(
                    TrackingStartRequest(sessionId = "jrn-room-early-stop", sessionName = "Early Stop")
                )
            }
            // Only run the synchronous STARTING prefix so Room session lookup/creation may still be in flight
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
            assertEquals(null, configStore.loadConfig("jrn-room-early-stop"))

            val persisted = repository.getSession("jrn-room-early-stop")!!
            assertEquals(TrackingSessionStatus.COMPLETED, persisted.status)
            assertEquals(5_000L, persisted.durationMs)
            assertEquals(5_000L, (stopOutcome as SessionStopOutcome.Stopped).session?.durationMs)
        } finally {
            gate.complete(Unit)
            controllerScope.cancel()
            configStore.clearAll()
        }
    }

    @Test
    fun orphanReconciliationWithRealRoomUsesCheckpointCaptureAtAndPreservesActiveAndNonNativeSessions() = runTest {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val configStore = SharedPreferencesTrackingConfigStore(context)
        configStore.clearAll()
        val coordinator = TrackingLifecycleCoordinator()

        var now = 1_760_000_000_000L
        val controllerRepository = TrackingRepository(
            database = database,
            ioDispatcher = UnconfinedTestDispatcher(testScheduler),
            clockMs = { now }
        )

        // Orphan with persisted samples -> checkpointCaptureAt determines endedAt and durationMs
        controllerRepository.createSession(
            NewTrackingSession(
                id = "room-orphan-samples",
                name = "Orphan With Samples",
                status = TrackingSessionStatus.RECORDING,
                source = TrackingSessionSource.GPS,
                providerKind = TrackingServiceController.NATIVE_PROVIDER_KIND,
                createdAt = now,
                startedAt = now
            )
        )
        controllerRepository.appendSamples(
            sessionId = "room-orphan-samples",
            samples = listOf(
                NewGpsSample(
                    latitude = 37.801,
                    longitude = -122.401,
                    timestamp = now + 20_000L,
                    capturedAt = now + 20_000L,
                    accuracyMeters = 5.0
                ),
                NewGpsSample(
                    latitude = 37.802,
                    longitude = -122.402,
                    timestamp = now + 90_000L,
                    capturedAt = now + 90_000L,
                    accuracyMeters = 5.0
                )
            )
        )
        configStore.saveConfig("room-orphan-samples", LocationEngineConfig(intervalMillis = 2_000L))

        // Orphan without samples (crash before first sample) -> durationMs == 0L
        controllerRepository.createSession(
            NewTrackingSession(
                id = "room-orphan-empty",
                name = "Immediate Kill",
                status = TrackingSessionStatus.RECORDING,
                source = TrackingSessionSource.GPS,
                providerKind = TrackingServiceController.NATIVE_PROVIDER_KIND,
                createdAt = now + 5_000L,
                startedAt = now + 5_000L
            )
        )
        configStore.saveConfig("room-orphan-empty", LocationEngineConfig(intervalMillis = 3_000L))

        // Non-native GPX session remains RECORDING
        controllerRepository.createSession(
            NewTrackingSession(
                id = "room-gpx-keep",
                name = "GPX Keep",
                status = TrackingSessionStatus.RECORDING,
                source = TrackingSessionSource.GPX,
                providerKind = TrackingServiceController.NATIVE_PROVIDER_KIND,
                createdAt = now + 10_000L,
                startedAt = now + 10_000L
            )
        )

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
        val controller = TrackingServiceController(
            repository = controllerRepository,
            locationEngine = engine,
            permissionChecker = object : LocationPermissionChecker {
                override fun hasLocationPermission(): Boolean = true
            },
            serviceScope = controllerScope,
            clockMs = { now },
            configStore = configStore,
            lifecycleCoordinator = coordinator
        )

        try {
            assertTrue(
                controller.startSession(
                    TrackingStartRequest(sessionId = "room-active-live", sessionName = "Live Active")
                ) is SessionStartOutcome.Started
            )

            // Advance wall clock by 3 hours
            val reconcileWallClock = now + 10_800_000L
            now = reconcileWallClock
            val result = coordinator.reconcileOrphanedNativeSessions(
                repository = controllerRepository,
                configStore = configStore,
                clockMs = { reconcileWallClock }
            )
            assertEquals(2, result.reconciledCount)
            assertEquals("room-active-live", result.activeSessionId)

            val reconciledSamples = repository.getSession("room-orphan-samples")!!
            assertEquals(TrackingSessionStatus.INTERRUPTED, reconciledSamples.status)
            assertEquals(1_760_000_090_000L, reconciledSamples.endedAt)
            assertEquals(90_000L, reconciledSamples.durationMs)
            assertEquals(reconcileWallClock, reconciledSamples.updatedAt)
            assertNull(configStore.loadConfig("room-orphan-samples"))

            val reconciledEmpty = repository.getSession("room-orphan-empty")!!
            assertEquals(TrackingSessionStatus.INTERRUPTED, reconciledEmpty.status)
            assertEquals(1_760_000_005_000L, reconciledEmpty.endedAt)
            assertEquals(0L, reconciledEmpty.durationMs)
            assertNull(configStore.loadConfig("room-orphan-empty"))

            // Active live session & GPX session stay RECORDING
            assertEquals(TrackingSessionStatus.RECORDING, repository.getSession("room-active-live")!!.status)
            assertNotNull(configStore.loadConfig("room-active-live"))
            assertEquals(TrackingSessionStatus.RECORDING, repository.getSession("room-gpx-keep")!!.status)
        } finally {
            controllerScope.cancel()
            configStore.clearAll()
        }
    }

    @Test
    fun fatalInterruptionDrainsPendingSampleWritesToRealRoomDatabaseBeforeFinalizingInterrupted() = runTest {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val configStore = SharedPreferencesTrackingConfigStore(context)
        configStore.clearAll()

        val queryExecutor = Executors.newSingleThreadExecutor()
        val realTransactionExecutor = Executors.newSingleThreadExecutor()
        val pauseTransactions = AtomicBoolean(false)
        val firstTransactionPaused = CompletableDeferred<Unit>()
        val txLock = Any()
        val pausedTransactions = ArrayDeque<Runnable>()
        val gateTransactionExecutor = Executor { runnable ->
            val queued = synchronized(txLock) {
                if (pauseTransactions.get()) {
                    pausedTransactions.addLast(runnable)
                    true
                } else {
                    false
                }
            }
            if (queued) {
                firstTransactionPaused.complete(Unit)
            } else {
                realTransactionExecutor.execute(runnable)
            }
        }
        fun releaseTransactions() {
            synchronized(txLock) {
                pauseTransactions.set(false)
                while (pausedTransactions.isNotEmpty()) {
                    realTransactionExecutor.execute(pausedTransactions.removeFirst())
                }
            }
        }

        val localDatabase = Room.inMemoryDatabaseBuilder(context, TrackingDatabase::class.java)
            .addMigrations(*TrackingDatabaseMigrations.ALL_MIGRATIONS)
            .allowMainThreadQueries()
            .setQueryExecutor(queryExecutor)
            .setTransactionExecutor(gateTransactionExecutor)
            .build()
        val localRepository = TrackingRepository(localDatabase)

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
            database = localDatabase,
            ioDispatcher = UnconfinedTestDispatcher(testScheduler),
            clockMs = { now }
        )
        val interruptions = mutableListOf<TrackingServiceError>()
        val interruptionCompleted = CompletableDeferred<Unit>()
        val controller = TrackingServiceController(
            repository = controllerRepository,
            locationEngine = engine,
            permissionChecker = object : LocationPermissionChecker {
                override fun hasLocationPermission(): Boolean = true
            },
            serviceScope = controllerScope,
            clockMs = { now },
            onFatalInterruption = {
                interruptions.add(it)
                interruptionCompleted.complete(Unit)
            },
            configStore = configStore,
            lifecycleCoordinator = TrackingLifecycleCoordinator()
        )

        try {
            assertTrue(
                controller.startSession(
                    TrackingStartRequest(sessionId = "jrn-room-fatal-drain", sessionName = "Room Fatal Drain")
                ) is SessionStartOutcome.Started
            )

            // Pause Room transactions deterministically so the first accepted write holds writeMutex
            // at the Room transaction boundary and fixes 2 & 3 stay queued behind it.
            pauseTransactions.set(true)

            val t1 = now + 3_000L
            val t2 = now + 6_000L
            val t3 = now + 9_000L
            now = t1
            gateway.emitSample(37.8049, -122.4440, t1)
            now = t2
            gateway.emitSample(37.8053, -122.4436, t2)
            now = t3
            gateway.emitSample(37.8058, -122.4431, t3)
            testScheduler.runCurrent()
            firstTransactionPaused.await()

            // Trigger fatal interruption while all 3 accepted writes have not committed to SQLite yet
            now = 1_760_000_010_000L
            gateway.emitFailure(SecurityException("Location permission revoked during write backlog"))
            testScheduler.runCurrent()

            assertEquals(TrackingServicePhase.STOPPING, controller.getPhase())
            assertEquals(0, localRepository.getSampleCount("jrn-room-fatal-drain"))
            assertEquals(TrackingSessionStatus.RECORDING, localRepository.getSession("jrn-room-fatal-drain")!!.status)

            // Any fix arriving after teardown begins must be rejected
            gateway.emitSample(37.8099, -122.4499, now + 5_000L)

            releaseTransactions()
            interruptionCompleted.await()
            advanceUntilIdle()
            controller.awaitPendingSampleWrites()

            val recorded = localRepository.getSamplesForSession("jrn-room-fatal-drain")
            assertEquals(3, recorded.size)
            assertEquals(listOf(t1, t2, t3), recorded.map { it.timestamp })

            val finalSession = localRepository.getSession("jrn-room-fatal-drain")!!
            assertEquals(TrackingSessionStatus.INTERRUPTED, finalSession.status)
            assertEquals(3, finalSession.sampleCount)
            assertEquals(t3, finalSession.checkpointCaptureAt)
            assertEquals(1_760_000_010_000L, finalSession.endedAt)
            assertEquals(10_000L, finalSession.durationMs)
            assertNull(configStore.loadConfig("jrn-room-fatal-drain"))
            assertEquals(TrackingServicePhase.ERROR, controller.getPhase())
            assertEquals(1, interruptions.size)
            assertTrue(interruptions.single() is TrackingServiceError.PermissionMissing)
            assertTrue(TrackingServiceStateRegistry.current().lastError is TrackingServiceError.PermissionMissing)
        } finally {
            releaseTransactions()
            controllerScope.cancel()
            localDatabase.close()
            realTransactionExecutor.shutdownNow()
            queryExecutor.shutdownNow()
            configStore.clearAll()
        }
    }

    private class FakeGateway(
        private val registrationGate: CompletableDeferred<Unit>? = null,
        private val registrationError: Throwable? = null,
        private val registrationStarted: CompletableDeferred<Unit>? = null
    ) : LocationClientGateway {
        var unregisterCount = 0
        var lastConfig: LocationEngineConfig? = null
        private var onLocationsCb: ((List<NativeLocationMeasurement>) -> Unit)? = null
        private var onFailureCb: ((Throwable) -> Unit)? = null

        override suspend fun registerUpdates(
            config: LocationEngineConfig,
            onLocations: (List<NativeLocationMeasurement>) -> Unit,
            onAvailability: (Boolean) -> Unit,
            onFailure: (Throwable) -> Unit
        ): Result<LocationClientSubscription> {
            lastConfig = config
            registrationStarted?.complete(Unit)
            registrationGate?.await()
            registrationError?.let { err ->
                return Result.failure(err)
            }
            onLocationsCb = onLocations
            onFailureCb = onFailure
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

        fun emitFailure(t: Throwable) {
            onFailureCb?.invoke(t)
        }
    }
}
