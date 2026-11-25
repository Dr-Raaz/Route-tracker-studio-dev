package com.wayline.gps.tracking.bridge

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.wayline.gps.tracking.location.LocationEngineConfig
import com.wayline.gps.tracking.location.LocationPermissionChecker
import com.wayline.gps.tracking.service.ServiceStopOutcome
import com.wayline.gps.tracking.service.TrackingServiceError
import com.wayline.gps.tracking.service.TrackingServiceLauncher
import com.wayline.gps.tracking.service.TrackingServicePhase
import com.wayline.gps.tracking.service.TrackingServiceSnapshotState
import com.wayline.gps.tracking.service.TrackingServiceStateRegistry
import com.wayline.gps.tracking.service.TrackingStartRequest
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class WaylineTrackingPluginIntegrationTest {

    @Before
    fun setUp() {
        TrackingServiceStateRegistry.resetForTesting()
    }

    @After
    fun tearDown() {
        TrackingServiceStateRegistry.resetForTesting()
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
    fun launcherIntegrationMapsPermissionDenialAndStopOutcomeCleanly() {
        val context = ApplicationProvider.getApplicationContext<Context>()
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
}
