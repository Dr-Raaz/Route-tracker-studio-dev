package com.wayline.gps.tracking.bridge

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.getcapacitor.JSObject
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.wayline.gps.tracking.db.BatchSampleInsertResult
import com.wayline.gps.tracking.db.GpsSamplePage
import com.wayline.gps.tracking.db.GpsSampleRecord
import com.wayline.gps.tracking.db.NewGpsSample
import com.wayline.gps.tracking.db.NewTrackingSession
import com.wayline.gps.tracking.db.RoomTrackingLocalStore
import com.wayline.gps.tracking.db.TrackingDatabase
import com.wayline.gps.tracking.db.TrackingDatabaseException
import com.wayline.gps.tracking.db.TrackingDatabaseMigrations
import com.wayline.gps.tracking.db.TrackingLocalStore
import com.wayline.gps.tracking.db.TrackingRepository
import com.wayline.gps.tracking.db.TrackingSession
import com.wayline.gps.tracking.db.TrackingSessionMetadataUpdate
import com.wayline.gps.tracking.db.TrackingSessionSnapshot
import com.wayline.gps.tracking.db.TrackingSessionSource
import com.wayline.gps.tracking.db.TrackingSessionStatus
import com.wayline.gps.tracking.location.FusedLocationEngine
import com.wayline.gps.tracking.location.LocationClientGateway
import com.wayline.gps.tracking.location.LocationClientSubscription
import com.wayline.gps.tracking.location.LocationEngineConfig
import com.wayline.gps.tracking.location.LocationPermissionChecker
import com.wayline.gps.tracking.location.LocationSettingsInspector
import com.wayline.gps.tracking.location.NativeLocationMeasurement
import com.wayline.gps.tracking.service.ServiceStartOutcome
import com.wayline.gps.tracking.service.ServiceStopOutcome
import com.wayline.gps.tracking.service.SessionStartOutcome
import com.wayline.gps.tracking.service.SessionStopOutcome
import com.wayline.gps.tracking.service.SharedPreferencesTrackingConfigStore
import com.wayline.gps.tracking.service.TrackingLifecycleCoordinator
import com.wayline.gps.tracking.service.TrackingServiceController
import com.wayline.gps.tracking.service.TrackingServiceError
import com.wayline.gps.tracking.service.TrackingServiceLauncher
import com.wayline.gps.tracking.service.TrackingServicePhase
import com.wayline.gps.tracking.service.TrackingServiceSnapshotState
import com.wayline.gps.tracking.service.TrackingServiceStateRegistry
import com.wayline.gps.tracking.service.TrackingStartRequest
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(AndroidJUnit4::class)
class WaylineTrackingPluginIntegrationTest {

    @Before
    fun setUp() {
        TrackingServiceStateRegistry.resetForTesting()
        TrackingLifecycleCoordinator.shared.resetForTesting()
    }

    @After
    fun tearDown() {
        TrackingServiceStateRegistry.resetForTesting()
        TrackingLifecycleCoordinator.shared.resetForTesting()
    }

    @Test
    fun pluginDeclaresExpectedCapacitorNamePermissionsAndMethods() {
        val annotation = WaylineTrackingPlugin::class.java.getAnnotation(CapacitorPlugin::class.java)
        assertNotNull(annotation)
        assertEquals(WaylineTrackingBridgeMapper.PLUGIN_NAME, annotation!!.name)

        val aliases = annotation.permissions.map { it.alias }.toSet()
        assertEquals(setOf("coarseLocation", "fineLocation", "notifications"), aliases)

        val pluginMethodNames = WaylineTrackingPlugin::class.java.methods
            .filter { it.isAnnotationPresent(PluginMethod::class.java) }
            .map { it.name }
            .toSet()

        assertTrue(pluginMethodNames.contains("checkPermissions"))
        assertTrue(pluginMethodNames.contains("requestPermissions"))
        assertTrue(pluginMethodNames.contains("startTracking"))
        assertTrue(pluginMethodNames.contains("stopTracking"))
        assertTrue(pluginMethodNames.contains("getTrackingState"))
        assertTrue(pluginMethodNames.contains("getSamples"))
        assertTrue(pluginMethodNames.contains("getSessions"))
        assertTrue(pluginMethodNames.contains("reconcileOrphanedSessions"))
        assertTrue(pluginMethodNames.contains("addListener"))
    }

    @Test
    fun manifestIncludesForegroundLocationAndNotificationsWithoutBackgroundLocation() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        @Suppress("DEPRECATION")
        val packageInfo = context.packageManager.getPackageInfo(
            context.packageName,
            PackageManager.GET_PERMISSIONS
        )
        val declared = packageInfo.requestedPermissions?.toSet().orEmpty()

        assertTrue(declared.contains(Manifest.permission.ACCESS_FINE_LOCATION))
        assertTrue(declared.contains(Manifest.permission.ACCESS_COARSE_LOCATION))
        assertTrue(declared.contains(Manifest.permission.FOREGROUND_SERVICE))
        assertTrue(declared.contains(Manifest.permission.FOREGROUND_SERVICE_LOCATION))
        assertTrue(declared.contains(Manifest.permission.POST_NOTIFICATIONS))
        assertFalse(
            "Stage 2.5 must not declare ACCESS_BACKGROUND_LOCATION",
            declared.contains(Manifest.permission.ACCESS_BACKGROUND_LOCATION)
        )
    }

    @Test
    fun jsonAdapterRoundTripsJSObjectAndPreservesExplicitNullFields() {
        val snapshot = TrackingServiceSnapshotState(
            phase = TrackingServicePhase.IDLE,
            activeSessionId = null,
            sampleCount = 0,
            lastSampleTimestampMs = null,
            isLocationAvailable = true,
            lastError = null
        )
        val map = WaylineTrackingBridgeMapper.serializeTrackingState(snapshot)
        val jsObject = WaylineTrackingJsonAdapter.mapToJSObject(map)

        assertEquals("idle", jsObject.getString("phase"))
        assertTrue(jsObject.has("activeSessionId"))
        assertTrue(jsObject.isNull("activeSessionId"))
        assertTrue(jsObject.has("lastSampleTimestampMs"))
        assertTrue(jsObject.isNull("lastSampleTimestampMs"))
        assertTrue(jsObject.has("lastError"))
        assertTrue(jsObject.isNull("lastError"))

        val inputJson = JSONObject(
            """
            {
              "sessionId": "inst-session-1",
              "sessionName": "Android RoundTrip",
              "locationConfig": {
                "intervalMillis": 3000,
                "minUpdateIntervalMillis": 1500,
                "maxUpdateDelayMillis": 0,
                "minUpdateDistanceMeters": 2.5,
                "priority": "highAccuracy",
                "waitForAccurateLocation": true
              }
            }
            """.trimIndent()
        )
        val converted = WaylineTrackingJsonAdapter.jsonObjectToMap(inputJson)
        val parsed = WaylineTrackingBridgeMapper.parseStartRequest(converted)
        assertTrue(parsed is WaylineTrackingBridgeMapper.StartRequestParseResult.Valid)
        val valid = (parsed as WaylineTrackingBridgeMapper.StartRequestParseResult.Valid).request
        assertEquals("inst-session-1", valid.sessionId)
        assertEquals("Android RoundTrip", valid.sessionName)
        assertEquals(LocationEngineConfig(3_000L, 1_500L, 0L, 2.5f, 100, true), valid.locationConfig)
    }

    @Test
    fun addListenerDeliversInitialStateOnlyToNewListenerAndBroadcastsUpdatesToAllThree() {
        TrackingServiceStateRegistry.update {
            TrackingServiceSnapshotState(
                phase = TrackingServicePhase.RECORDING,
                activeSessionId = "inst-active-1",
                sampleCount = 7,
                lastSampleTimestampMs = 1_760_000_007_000L,
                isLocationAvailable = true,
                lastError = null
            )
        }

        val plugin = RecordingWaylineTrackingPlugin()
        plugin.startObserverForTest(UnconfinedTestDispatcher())

        // Unrelated event must NOT resolve or emit trackingStateChanged
        val unrelatedCall = RecordingListenerCall("cb-unrelated", "unrelatedEvent")
        plugin.addListener(unrelatedCall)
        assertTrue(unrelatedCall.isKeptAlive)
        assertFalse(unrelatedCall.isReleasedCompat())
        assertEquals(0, unrelatedCall.deliveredEvents.size)
        assertEquals(0, unrelatedCall.emptyResolveCount)
        assertEquals(0, plugin.notifiedEvents.size)

        // trackingError listener must NOT resolve or emit during registration
        val errorListenerCall = RecordingListenerCall("cb-err", WaylineTrackingBridgeMapper.EVENT_TRACKING_ERROR)
        plugin.addListener(errorListenerCall)
        assertTrue(errorListenerCall.isKeptAlive)
        assertFalse(errorListenerCall.isReleasedCompat())
        assertEquals(0, errorListenerCall.deliveredEvents.size)
        assertEquals(0, errorListenerCall.emptyResolveCount)
        assertEquals(0, plugin.notifiedEvents.size)

        // Listener 1 registers: receives exactly one initial snapshot, no notifyListeners broadcast
        val listenerOne = RecordingListenerCall("cb-1", WaylineTrackingBridgeMapper.EVENT_TRACKING_STATE_CHANGED)
        plugin.addListener(listenerOne)

        assertTrue(listenerOne.isKeptAlive)
        assertFalse(listenerOne.isReleasedCompat())
        assertEquals(1, listenerOne.deliveredEvents.size)
        assertEquals("recording", listenerOne.deliveredEvents.last().getString("phase"))
        assertEquals("inst-active-1", listenerOne.deliveredEvents.last().getString("activeSessionId"))
        assertEquals(7, listenerOne.deliveredEvents.last().getInt("sampleCount"))
        assertEquals(0, plugin.notifiedEvents.size)

        // Listener 2 registers: Listener 2 gets 1 initial snapshot; Listener 1 stays at 1 (no duplicate)
        val listenerTwo = RecordingListenerCall("cb-2", WaylineTrackingBridgeMapper.EVENT_TRACKING_STATE_CHANGED)
        plugin.addListener(listenerTwo)

        assertTrue(listenerTwo.isKeptAlive)
        assertFalse(listenerTwo.isReleasedCompat())
        assertEquals(1, listenerTwo.deliveredEvents.size)
        assertEquals("recording", listenerTwo.deliveredEvents.last().getString("phase"))
        assertEquals(7, listenerTwo.deliveredEvents.last().getInt("sampleCount"))
        assertEquals(1, listenerOne.deliveredEvents.size)
        assertEquals(0, plugin.notifiedEvents.size)

        // Listener 3 registers: Listener 3 gets 1 initial snapshot; Listeners 1 & 2 stay at 1 (no duplicates)
        val listenerThree = RecordingListenerCall("cb-3", WaylineTrackingBridgeMapper.EVENT_TRACKING_STATE_CHANGED)
        plugin.addListener(listenerThree)

        assertTrue(listenerThree.isKeptAlive)
        assertFalse(listenerThree.isReleasedCompat())
        assertEquals(1, listenerThree.deliveredEvents.size)
        assertEquals("recording", listenerThree.deliveredEvents.last().getString("phase"))
        assertEquals(7, listenerThree.deliveredEvents.last().getInt("sampleCount"))
        assertEquals(1, listenerOne.deliveredEvents.size)
        assertEquals(1, listenerTwo.deliveredEvents.size)
        assertEquals(0, plugin.notifiedEvents.size)
        assertTrue(plugin.isStateObserverActiveForTesting())

        // Subsequent native StateFlow update broadcasts once via notifyListeners and reaches all three listeners once
        TrackingServiceStateRegistry.update {
            it.copy(sampleCount = 8, lastSampleTimestampMs = 1_760_000_008_000L)
        }
        assertEquals(1, plugin.notifiedEvents.size)
        assertEquals(WaylineTrackingBridgeMapper.EVENT_TRACKING_STATE_CHANGED, plugin.notifiedEvents.single().first)
        assertEquals(2, listenerOne.deliveredEvents.size)
        assertEquals(2, listenerTwo.deliveredEvents.size)
        assertEquals(2, listenerThree.deliveredEvents.size)
        assertEquals(8, listenerOne.deliveredEvents.last().getInt("sampleCount"))
        assertEquals(8, listenerTwo.deliveredEvents.last().getInt("sampleCount"))
        assertEquals(8, listenerThree.deliveredEvents.last().getInt("sampleCount"))
        assertEquals(0, errorListenerCall.deliveredEvents.size)
        assertEquals(0, unrelatedCall.deliveredEvents.size)

        // All three subscriptions remain retained and active
        assertTrue(listenerOne.isKeptAlive && !listenerOne.isReleasedCompat())
        assertTrue(listenerTwo.isKeptAlive && !listenerTwo.isReleasedCompat())
        assertTrue(listenerThree.isKeptAlive && !listenerThree.isReleasedCompat())

        // Error transition emits trackingStateChanged to all three and trackingError to error listener
        TrackingServiceStateRegistry.update {
            it.copy(
                isLocationAvailable = false,
                lastError = TrackingServiceError.LocationEngineFailure("Signal lost")
            )
        }
        assertEquals(3, listenerOne.deliveredEvents.size)
        assertEquals(3, listenerTwo.deliveredEvents.size)
        assertEquals(3, listenerThree.deliveredEvents.size)
        assertEquals(1, errorListenerCall.deliveredEvents.size)
        assertEquals(WaylineTrackingBridgeMapper.ERROR_LOCATION_ENGINE_FAILURE, errorListenerCall.deliveredEvents.single().getString("code"))
        assertEquals(0, unrelatedCall.deliveredEvents.size)

        // Lifecycle cleanup stops StateFlow observer cleanly and prevents further deliveries
        plugin.destroyForTest()
        assertFalse(plugin.isStateObserverActiveForTesting())
        val notifiesBeforeDestroyUpdate = plugin.notifiedEvents.size
        TrackingServiceStateRegistry.update {
            TrackingServiceSnapshotState(phase = TrackingServicePhase.IDLE)
        }
        assertEquals(notifiesBeforeDestroyUpdate, plugin.notifiedEvents.size)
        assertEquals(3, listenerOne.deliveredEvents.size)
        assertEquals(3, listenerTwo.deliveredEvents.size)
        assertEquals(3, listenerThree.deliveredEvents.size)
        assertEquals(1, errorListenerCall.deliveredEvents.size)
    }

    @Test
    fun launcherIntegrationMapsPermissionDenialDispatchedAndStopOutcomeCleanly() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val dispatchedRequest = TrackingStartRequest(sessionId = "inst-dispatch", sessionName = "Dispatch")
        val dispatchedWhileIdle = WaylineTrackingBridgeMapper.mapStartOutcome(
            outcome = ServiceStartOutcome.Dispatched(dispatchedRequest),
            requestedSessionId = "inst-dispatch",
            currentState = TrackingServiceStateRegistry.current()
        ) as WaylineTrackingBridgeMapper.BridgedCallOutcome.Resolve
        assertEquals(true, dispatchedWhileIdle.payload["dispatched"])
        assertEquals(false, dispatchedWhileIdle.payload["started"])
        assertEquals("dispatched", dispatchedWhileIdle.payload["outcome"])

        val outcome = TrackingServiceLauncher.startTracking(
            context = context,
            request = TrackingStartRequest(sessionId = "inst-no-perm", sessionName = "No Perm"),
            permissionChecker = object : LocationPermissionChecker {
                override fun hasLocationPermission(): Boolean = false
            }
        )
        val bridgedStart = WaylineTrackingBridgeMapper.mapStartOutcome(
            outcome = outcome,
            requestedSessionId = "inst-no-perm",
            currentState = TrackingServiceStateRegistry.current()
        )
        assertTrue(bridgedStart is WaylineTrackingBridgeMapper.BridgedCallOutcome.Reject)
        val rejected = bridgedStart as WaylineTrackingBridgeMapper.BridgedCallOutcome.Reject
        assertEquals(WaylineTrackingBridgeMapper.ERROR_PERMISSION_MISSING, rejected.code)
        assertTrue(TrackingServiceStateRegistry.current().lastError is TrackingServiceError.PermissionMissing)

        val stopOutcome = TrackingServiceLauncher.dispatchStop(context)
        if (stopOutcome is ServiceStopOutcome.ServiceNotRunning) {
            val bridgedStop = WaylineTrackingBridgeMapper.mapStopOutcome(
                outcome = stopOutcome,
                currentState = TrackingServiceStateRegistry.current()
            )
            assertTrue(bridgedStop is WaylineTrackingBridgeMapper.BridgedCallOutcome.Resolve)
        }
    }

    @Test
    fun persistedServiceSamplesCanBeRetrievedThroughPluginWithCursorPaginationAndMetadata() = runBlocking {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val database = Room.inMemoryDatabaseBuilder(context, TrackingDatabase::class.java)
            .addMigrations(*TrackingDatabaseMigrations.ALL_MIGRATIONS)
            .allowMainThreadQueries()
            .build()
        val repository = TrackingRepository(database)
        val gateway = TestLocationGateway()
        val engine = FusedLocationEngine(
            clientGateway = gateway,
            permissionChecker = object : LocationPermissionChecker {
                override fun hasLocationPermission(): Boolean = true
            },
            settingsInspector = object : LocationSettingsInspector {
                override fun isLocationEnabled(): Boolean = true
            }
        )
        val controllerScope = CoroutineScope(SupervisorJob() + UnconfinedTestDispatcher())
        val controller = TrackingServiceController(
            repository = repository,
            locationEngine = engine,
            permissionChecker = object : LocationPermissionChecker {
                override fun hasLocationPermission(): Boolean = true
            },
            serviceScope = controllerScope
        )
        val plugin = RecordingWaylineTrackingPlugin()
        plugin.setRepositoryForTesting(repository)

        try {
            val started = controller.startSession(
                TrackingStartRequest(sessionId = "jrn-plugin-samples", sessionName = "Plugin Page Run")
            )
            assertTrue(started is SessionStartOutcome.Started)

            gateway.emit(
                NativeLocationMeasurement(
                    latitude = 37.801,
                    longitude = -122.401,
                    timestampMs = 1_760_000_001_000L,
                    capturedAtMs = 1_760_000_001_050L,
                    elapsedRealtimeNanos = 10_001L,
                    accuracyMeters = 4.0,
                    altitudeMeters = 11.0,
                    verticalAccuracyMeters = 1.5,
                    speedMps = 2.5,
                    speedAccuracyMps = 0.2,
                    bearingDegrees = 45.0,
                    bearingAccuracyDegrees = 3.0,
                    provider = "fused",
                    isMock = false
                )
            )
            gateway.emit(
                NativeLocationMeasurement(
                    latitude = 37.802,
                    longitude = -122.402,
                    timestampMs = 1_760_000_002_000L,
                    capturedAtMs = 1_760_000_002_050L,
                    elapsedRealtimeNanos = 20_002L,
                    accuracyMeters = 5.0,
                    altitudeMeters = 12.0,
                    verticalAccuracyMeters = 1.8,
                    speedMps = 3.0,
                    speedAccuracyMps = 0.3,
                    bearingDegrees = 90.0,
                    bearingAccuracyDegrees = 4.0,
                    provider = "fused",
                    isMock = true
                )
            )
            gateway.emit(
                NativeLocationMeasurement(
                    latitude = 37.803,
                    longitude = -122.403,
                    timestampMs = 1_760_000_003_000L,
                    capturedAtMs = 1_760_000_003_050L,
                    elapsedRealtimeNanos = 30_003L,
                    accuracyMeters = 6.0,
                    altitudeMeters = 13.0,
                    verticalAccuracyMeters = 2.0,
                    speedMps = 3.5,
                    speedAccuracyMps = 0.4,
                    bearingDegrees = 135.0,
                    bearingAccuracyDegrees = 5.0,
                    provider = "fused",
                    isMock = false
                )
            )

            controller.awaitPendingSampleWrites()
            assertTrue(controller.stopSession(TrackingSessionStatus.COMPLETED) is SessionStopOutcome.Stopped)

            // Page 1 (limit = 2)
            val call1 = AwaitingSamplesCall(
                JSObject().put("sessionId", "jrn-plugin-samples").put("afterSampleId", 0).put("limit", 2)
            )
            plugin.getSamples(call1)
            val res1 = call1.awaitResolved()
            assertEquals("jrn-plugin-samples", res1.getString("sessionId"))
            assertEquals(true, res1.getBoolean("hasMore"))
            assertEquals(2, res1.getInt("count"))
            val page1Array = res1.getJSONArray("samples")
            assertEquals(2, page1Array.length())
            val first = page1Array.getJSONObject(0)
            assertEquals(1_760_000_001_000L, first.getLong("timestamp"))
            assertEquals("fused", first.getString("provider"))
            assertEquals("gps", first.getString("source"))
            assertEquals(false, first.getBoolean("isMock"))
            assertEquals(45.0, first.getDouble("bearing"), 0.0)
            val second = page1Array.getJSONObject(1)
            assertEquals(true, second.getBoolean("isMock"))

            // Page 2 using nextAfterSampleId
            val cursor = res1.getLong("nextAfterSampleId")
            val call2 = AwaitingSamplesCall(
                JSObject().put("sessionId", "jrn-plugin-samples").put("afterSampleId", cursor).put("limit", 2)
            )
            plugin.getSamples(call2)
            val res2 = call2.awaitResolved()
            assertEquals(false, res2.getBoolean("hasMore"))
            assertEquals(1, res2.getInt("count"))
            val third = res2.getJSONArray("samples").getJSONObject(0)
            assertEquals(1_760_000_003_000L, third.getLong("timestamp"))

            // Missing session rejects with SESSION_NOT_FOUND
            val missingCall = AwaitingSamplesCall(
                JSObject().put("sessionId", "jrn-does-not-exist")
            )
            plugin.getSamples(missingCall)
            val missingRejection = missingCall.awaitRejected()
            assertEquals(WaylineTrackingBridgeMapper.ERROR_SESSION_NOT_FOUND, missingRejection.first)

            // Invalid arguments reject with INVALID_SAMPLES_REQUEST
            val invalidCall = AwaitingSamplesCall(
                JSObject().put("sessionId", "jrn-plugin-samples").put("limit", 0)
            )
            plugin.getSamples(invalidCall)
            val invalidRejection = invalidCall.awaitRejected()
            assertEquals(WaylineTrackingBridgeMapper.ERROR_INVALID_SAMPLES_REQUEST, invalidRejection.first)
        } finally {
            plugin.destroyForTest()
            controllerScope.cancel()
            database.close()
        }
    }

    @Test
    fun getSessionsReturnsEmptyListWhenNoPersistedSessionsExist() = runBlocking {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val database = Room.inMemoryDatabaseBuilder(context, TrackingDatabase::class.java)
            .addMigrations(*TrackingDatabaseMigrations.ALL_MIGRATIONS)
            .allowMainThreadQueries()
            .build()
        val repository = TrackingRepository(database)
        val plugin = RecordingWaylineTrackingPlugin()
        plugin.setRepositoryForTesting(repository)

        try {
            val call = AwaitingPluginCall("getSessions")
            plugin.getSessions(call)
            val result = call.awaitResolved()
            assertEquals(0, result.getInt("count"))
            assertEquals(0, result.getJSONArray("sessions").length())
            assertEquals("idle", result.getJSONObject("state").getString("phase"))

            // Invalid filter rejects cleanly with INVALID_SESSIONS_REQUEST
            val invalidCall = AwaitingPluginCall(
                "getSessions",
                JSObject().put("statuses", com.getcapacitor.JSArray().put("unknown_status"))
            )
            plugin.getSessions(invalidCall)
            val rejection = invalidCall.awaitRejected()
            assertEquals(WaylineTrackingBridgeMapper.ERROR_INVALID_SESSIONS_REQUEST, rejection.first)
        } finally {
            plugin.destroyForTest()
            database.close()
        }
    }

    @Test
    fun getSessionsAndReconcileOrphanedSessionsWorkEndToEndWithRoomAndSharedPreferences() = runBlocking {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val database = Room.inMemoryDatabaseBuilder(context, TrackingDatabase::class.java)
            .addMigrations(*TrackingDatabaseMigrations.ALL_MIGRATIONS)
            .allowMainThreadQueries()
            .build()
        val configStore = SharedPreferencesTrackingConfigStore(context)
        configStore.clearAll()
        val coordinator = TrackingLifecycleCoordinator()
        var now = 1_760_000_000_000L
        val failingStore = FailingFinalizeLocalStore(RoomTrackingLocalStore(database))
        val repository = TrackingRepository(failingStore, clockMs = { now })

        val gateway = TestLocationGateway()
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
        val controllerScope = CoroutineScope(SupervisorJob() + UnconfinedTestDispatcher())
        val controller = TrackingServiceController(
            repository = repository,
            locationEngine = engine,
            permissionChecker = object : LocationPermissionChecker {
                override fun hasLocationPermission(): Boolean = true
            },
            serviceScope = controllerScope,
            clockMs = { now },
            configStore = configStore,
            lifecycleCoordinator = coordinator
        )

        val plugin = RecordingWaylineTrackingPlugin()
        plugin.setRepositoryForTesting(repository)
        plugin.setConfigStoreForTesting(configStore)
        plugin.setLifecycleCoordinatorForTesting(coordinator)
        plugin.setClockMsForTesting { now }

        try {
            // Seed: 2 orphaned native RECORDING sessions, 1 pending-start native RECORDING session,
            // 1 GPX RECORDING session, 1 COMPLETED session, 1 INTERRUPTED session
            repository.createSession(
                NewTrackingSession(
                    id = "plug-orphan-samples",
                    name = "Orphan Samples",
                    status = TrackingSessionStatus.RECORDING,
                    source = TrackingSessionSource.GPS,
                    providerKind = TrackingServiceController.NATIVE_PROVIDER_KIND,
                    createdAt = now,
                    startedAt = now
                )
            )
            repository.appendSample(
                "plug-orphan-samples",
                NewGpsSample(
                    latitude = 37.81,
                    longitude = -122.41,
                    timestamp = now + 25_000L,
                    capturedAt = now + 25_000L,
                    accuracyMeters = 4.0
                )
            )
            val savedConfig = LocationEngineConfig(intervalMillis = 2_000L)
            configStore.saveConfig("plug-orphan-samples", savedConfig)

            repository.createSession(
                NewTrackingSession(
                    id = "plug-orphan-empty",
                    name = "Orphan Empty",
                    status = TrackingSessionStatus.RECORDING,
                    source = TrackingSessionSource.GPS,
                    providerKind = TrackingServiceController.NATIVE_PROVIDER_KIND,
                    createdAt = now + 2_000L,
                    startedAt = now + 2_000L
                )
            )
            configStore.saveConfig("plug-orphan-empty", LocationEngineConfig(intervalMillis = 4_000L))

            repository.createSession(
                NewTrackingSession(
                    id = "plug-pending-start",
                    name = "Pending Start",
                    status = TrackingSessionStatus.RECORDING,
                    source = TrackingSessionSource.GPS,
                    providerKind = TrackingServiceController.NATIVE_PROVIDER_KIND,
                    createdAt = now + 3_000L,
                    startedAt = now + 3_000L
                )
            )
            val dispatchToken = coordinator.registerPendingStartDispatch("plug-pending-start")

            repository.createSession(
                NewTrackingSession(
                    id = "plug-gpx",
                    name = "GPX Import",
                    status = TrackingSessionStatus.RECORDING,
                    source = TrackingSessionSource.GPX,
                    providerKind = TrackingServiceController.NATIVE_PROVIDER_KIND,
                    createdAt = now + 4_000L,
                    startedAt = now + 4_000L
                )
            )
            repository.createSession(
                NewTrackingSession(
                    id = "plug-done",
                    name = "Done",
                    status = TrackingSessionStatus.COMPLETED,
                    source = TrackingSessionSource.GPS,
                    providerKind = TrackingServiceController.NATIVE_PROVIDER_KIND,
                    createdAt = now - 50_000L,
                    startedAt = now - 50_000L,
                    endedAt = now - 10_000L,
                    durationMs = 40_000L
                )
            )
            repository.createSession(
                NewTrackingSession(
                    id = "plug-prev-int",
                    name = "Prev Interrupted",
                    status = TrackingSessionStatus.INTERRUPTED,
                    source = TrackingSessionSource.GPS,
                    providerKind = TrackingServiceController.NATIVE_PROVIDER_KIND,
                    createdAt = now - 80_000L,
                    startedAt = now - 80_000L,
                    endedAt = now - 60_000L,
                    durationMs = 20_000L
                )
            )

            // Start active foreground service session
            assertTrue(
                controller.startSession(
                    TrackingStartRequest(sessionId = "plug-active", sessionName = "Live Active")
                ) is SessionStartOutcome.Started
            )

            // Discover all sessions -> plug-active has isActiveInService=true
            val allSessionsCall = AwaitingPluginCall("getSessions")
            plugin.getSessions(allSessionsCall)
            val allRes = allSessionsCall.awaitResolved()
            assertEquals(7, allRes.getInt("count"))
            val allArray = allRes.getJSONArray("sessions")
            val byId = LinkedHashMap<String, JSONObject>()
            for (i in 0 until allArray.length()) {
                val obj = allArray.getJSONObject(i)
                byId[obj.getString("sessionId")] = obj
            }
            assertEquals(true, byId["plug-active"]!!.getBoolean("isActiveInService"))
            assertEquals(false, byId["plug-orphan-samples"]!!.getBoolean("isActiveInService"))
            assertEquals(1, byId["plug-orphan-samples"]!!.getInt("sampleCount"))
            assertEquals(now + 25_000L, byId["plug-orphan-samples"]!!.getLong("checkpointCaptureAt"))
            assertTrue(byId["plug-orphan-samples"]!!.isNull("endedAt"))

            // Filtered getSessions(statuses = ["completed", "interrupted"])
            val filteredCall = AwaitingPluginCall(
                "getSessions",
                JSObject().put(
                    "statuses",
                    com.getcapacitor.JSArray().put("completed").put("interrupted")
                )
            )
            plugin.getSessions(filteredCall)
            val filteredRes = filteredCall.awaitResolved()
            assertEquals(2, filteredRes.getInt("count"))

            // Advance wall clock by 2 hours
            now += 7_200_000L

            // Simulate DB write failure during reconciliation -> rejects PERSISTENCE_FAILURE and preserves configStore
            failingStore.failFinalize = TrackingDatabaseException("Simulated Room finalize failure")
            val failedReconcileCall = AwaitingPluginCall("reconcileOrphanedSessions")
            plugin.reconcileOrphanedSessions(failedReconcileCall)
            val failedReconcileRejection = failedReconcileCall.awaitRejected()
            assertEquals(WaylineTrackingBridgeMapper.ERROR_PERSISTENCE_FAILURE, failedReconcileRejection.first)
            assertEquals(savedConfig, configStore.loadConfig("plug-orphan-samples"))
            assertEquals(TrackingSessionStatus.RECORDING, repository.getSession("plug-orphan-samples")!!.status)

            // Retry after clearing transient failure -> reconciles only orphaned native sessions
            failingStore.failFinalize = null
            val reconcileCall = AwaitingPluginCall("reconcileOrphanedSessions")
            plugin.reconcileOrphanedSessions(reconcileCall)
            val reconcileRes = reconcileCall.awaitResolved()
            assertEquals(2, reconcileRes.getInt("reconciledCount"))
            assertEquals("plug-active", reconcileRes.getString("activeSessionId"))

            val reconciledSamples = repository.getSession("plug-orphan-samples")!!
            assertEquals(TrackingSessionStatus.INTERRUPTED, reconciledSamples.status)
            assertEquals(1_760_000_025_000L, reconciledSamples.endedAt)
            assertEquals(25_000L, reconciledSamples.durationMs)
            assertNull(configStore.loadConfig("plug-orphan-samples"))

            val reconciledEmpty = repository.getSession("plug-orphan-empty")!!
            assertEquals(TrackingSessionStatus.INTERRUPTED, reconciledEmpty.status)
            assertEquals(1_760_000_002_000L, reconciledEmpty.endedAt)
            assertEquals(0L, reconciledEmpty.durationMs)
            assertNull(configStore.loadConfig("plug-orphan-empty"))

            // Pending start, active live session, GPX, completed, and previous interrupted remain intact
            assertEquals(TrackingSessionStatus.RECORDING, repository.getSession("plug-pending-start")!!.status)
            assertEquals(TrackingSessionStatus.RECORDING, repository.getSession("plug-active")!!.status)
            assertEquals(TrackingSessionStatus.RECORDING, repository.getSession("plug-gpx")!!.status)
            assertEquals(40_000L, repository.getSession("plug-done")!!.durationMs)
            assertEquals(20_000L, repository.getSession("plug-prev-int")!!.durationMs)

            // Reconcile again while plug-pending-start is still protected -> 0
            val idempotentCall = AwaitingPluginCall("reconcileOrphanedSessions")
            plugin.reconcileOrphanedSessions(idempotentCall)
            val idempotentRes = idempotentCall.awaitResolved()
            assertEquals(0, idempotentRes.getInt("reconciledCount"))

            coordinator.clearPendingStartDispatch("plug-pending-start", dispatchToken)
        } finally {
            plugin.destroyForTest()
            controllerScope.cancel()
            configStore.clearAll()
            database.close()
        }
    }

    private class RecordingWaylineTrackingPlugin : WaylineTrackingPlugin() {
        val notifiedEvents = mutableListOf<Pair<String, JSObject>>()

        fun startObserverForTest(dispatcher: kotlinx.coroutines.CoroutineDispatcher) {
            initializeStateObserver(dispatcher)
        }

        fun destroyForTest() {
            handleOnDestroy()
        }

        override fun notifyListeners(eventName: String, data: JSObject, retainUntilConsumed: Boolean) {
            notifiedEvents += eventName to data
            super.notifyListeners(eventName, data, retainUntilConsumed)
        }
    }

    private class RecordingListenerCall(
        callbackId: String,
        eventName: String
    ) : PluginCall(
        null,
        WaylineTrackingBridgeMapper.PLUGIN_NAME,
        callbackId,
        "addListener",
        JSObject().put("eventName", eventName)
    ) {
        val deliveredEvents = mutableListOf<JSObject>()
        var emptyResolveCount = 0

        override fun resolve(data: JSObject) {
            deliveredEvents += data
        }

        override fun resolve() {
            emptyResolveCount += 1
        }

        @Suppress("DEPRECATION")
        fun isReleasedCompat(): Boolean = isReleased
    }

    private class AwaitingPluginCall(
        methodName: String,
        data: JSObject = JSObject()
    ) : PluginCall(
        null,
        WaylineTrackingBridgeMapper.PLUGIN_NAME,
        "cb-$methodName",
        methodName,
        data
    ) {
        private val resolved = CompletableDeferred<JSObject>()
        private val rejected = CompletableDeferred<Pair<String?, String?>>()

        override fun resolve(data: JSObject) {
            resolved.complete(data)
        }

        override fun reject(msg: String?, code: String?, ex: Exception?, data: JSObject?) {
            rejected.complete(code to msg)
        }

        suspend fun awaitResolved(): JSObject = withTimeout(5_000L) { resolved.await() }
        suspend fun awaitRejected(): Pair<String?, String?> = withTimeout(5_000L) { rejected.await() }
    }

    private class AwaitingSamplesCall(
        data: JSObject
    ) : PluginCall(
        null,
        WaylineTrackingBridgeMapper.PLUGIN_NAME,
        "cb-samples",
        "getSamples",
        data
    ) {
        private val resolved = CompletableDeferred<JSObject>()
        private val rejected = CompletableDeferred<Pair<String?, String?>>()

        override fun resolve(data: JSObject) {
            resolved.complete(data)
        }

        override fun reject(msg: String?, code: String?, ex: Exception?, data: JSObject?) {
            rejected.complete(code to msg)
        }

        suspend fun awaitResolved(): JSObject = withTimeout(5_000L) { resolved.await() }
        suspend fun awaitRejected(): Pair<String?, String?> = withTimeout(5_000L) { rejected.await() }
    }

    private class FailingFinalizeLocalStore(
        private val delegate: TrackingLocalStore
    ) : TrackingLocalStore {
        @Volatile
        var failFinalize: TrackingDatabaseException? = null

        override suspend fun createSession(input: NewTrackingSession): TrackingSession =
            delegate.createSession(input)

        override suspend fun getSession(sessionId: String): TrackingSession? =
            delegate.getSession(sessionId)

        override suspend fun getSessionsByStatuses(statuses: List<TrackingSessionStatus>): List<TrackingSession> =
            delegate.getSessionsByStatuses(statuses)

        override suspend fun getAllSessions(): List<TrackingSession> =
            delegate.getAllSessions()

        override suspend fun getSessionSnapshot(sessionId: String): TrackingSessionSnapshot? =
            delegate.getSessionSnapshot(sessionId)

        override suspend fun updateSessionStatus(
            sessionId: String,
            status: TrackingSessionStatus,
            endedAt: Long?,
            clearEndedAt: Boolean,
            finalizationToken: String?,
            clearFinalizationToken: Boolean,
            finalizationBoundary: Long?,
            updatedAt: Long
        ): TrackingSession = delegate.updateSessionStatus(
            sessionId,
            status,
            endedAt,
            clearEndedAt,
            finalizationToken,
            clearFinalizationToken,
            finalizationBoundary,
            updatedAt
        )

        override suspend fun finalizeSession(
            sessionId: String,
            status: TrackingSessionStatus,
            endedAt: Long,
            startedAtHintMs: Long?,
            updatedAt: Long
        ): TrackingSession {
            failFinalize?.let { throw it }
            return delegate.finalizeSession(sessionId, status, endedAt, startedAtHintMs, updatedAt)
        }

        override suspend fun updateSessionMetadata(
            sessionId: String,
            update: TrackingSessionMetadataUpdate,
            defaultUpdatedAt: Long
        ): TrackingSession = delegate.updateSessionMetadata(sessionId, update, defaultUpdatedAt)

        override suspend fun appendSamples(
            sessionId: String,
            samples: List<NewGpsSample>,
            updatedAt: Long
        ): BatchSampleInsertResult = delegate.appendSamples(sessionId, samples, updatedAt)

        override suspend fun getSamplesForSessionChronological(sessionId: String): List<GpsSampleRecord> =
            delegate.getSamplesForSessionChronological(sessionId)

        override suspend fun getSamplesForSessionAfterId(
            sessionId: String,
            afterSampleId: Long
        ): List<GpsSampleRecord> = delegate.getSamplesForSessionAfterId(sessionId, afterSampleId)

        override suspend fun getSamplesPageForSession(
            sessionId: String,
            afterSampleId: Long,
            limit: Int
        ): GpsSamplePage = delegate.getSamplesPageForSession(sessionId, afterSampleId, limit)

        override suspend fun getSamplesForSessionInTimeRange(
            sessionId: String,
            fromTimestampMs: Long,
            toTimestampMs: Long
        ): List<GpsSampleRecord> =
            delegate.getSamplesForSessionInTimeRange(sessionId, fromTimestampMs, toTimestampMs)

        override suspend fun getSampleCountForSession(sessionId: String): Int =
            delegate.getSampleCountForSession(sessionId)

        override suspend fun getLatestSampleForSession(sessionId: String): GpsSampleRecord? =
            delegate.getLatestSampleForSession(sessionId)

        override suspend fun deleteSession(sessionId: String, allowActive: Boolean): Boolean =
            delegate.deleteSession(sessionId, allowActive)
    }

    private class TestLocationGateway : LocationClientGateway {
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
                    override fun unregister() {}
                }
            )
        }

        fun emit(measurement: NativeLocationMeasurement) {
            onLocationsCb?.invoke(listOf(measurement))
        }
    }
}
