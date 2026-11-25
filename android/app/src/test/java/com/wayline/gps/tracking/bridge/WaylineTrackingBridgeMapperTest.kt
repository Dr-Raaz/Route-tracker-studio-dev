package com.wayline.gps.tracking.bridge

import com.google.android.gms.location.Priority
import com.wayline.gps.tracking.location.LocationEngineConfig
import com.wayline.gps.tracking.service.ServiceStartOutcome
import com.wayline.gps.tracking.service.ServiceStopOutcome
import com.wayline.gps.tracking.service.TrackingServiceError
import com.wayline.gps.tracking.service.TrackingServicePhase
import com.wayline.gps.tracking.service.TrackingServiceSnapshotState
import com.wayline.gps.tracking.service.TrackingStartRequest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WaylineTrackingBridgeMapperTest {

    @Test
    fun parseStartRequestAppliesDefaultsAndTrimsIdentifiers() {
        val result = WaylineTrackingBridgeMapper.parseStartRequest(
            mapOf("sessionId" to "  trk-001  ")
        )

        assertTrue(result is WaylineTrackingBridgeMapper.StartRequestParseResult.Valid)
        val request = (result as WaylineTrackingBridgeMapper.StartRequestParseResult.Valid).request
        assertEquals("trk-001", request.sessionId)
        assertEquals(TrackingStartRequest.DEFAULT_SESSION_NAME, request.sessionName)
        assertEquals(LocationEngineConfig.DEFAULT_INTERVAL_MILLIS, request.locationConfig.intervalMillis)
        assertEquals(LocationEngineConfig.DEFAULT_MIN_UPDATE_INTERVAL_MILLIS, request.locationConfig.minUpdateIntervalMillis)
        assertEquals(0L, request.locationConfig.maxUpdateDelayMillis)
        assertEquals(0f, request.locationConfig.minUpdateDistanceMeters)
        assertEquals(Priority.PRIORITY_HIGH_ACCURACY, request.locationConfig.priority)
        assertFalse(request.locationConfig.waitForAccurateLocation)
        assertNull(request.createdAtMs)
    }

    @Test
    fun parseStartRequestAcceptsNestedLocationConfigAndClampsDefaultMinInterval() {
        val result = WaylineTrackingBridgeMapper.parseStartRequest(
            mapOf(
                "sessionId" to "trk-002",
                "sessionName" to "  Ridge Walk  ",
                "source" to "gps",
                "createdAtMs" to 1_760_000_000_000.0,
                "locationConfig" to mapOf(
                    "intervalMillis" to 1_000,
                    "maxUpdateDelayMillis" to 3_000L,
                    "minUpdateDistanceMeters" to 4.5,
                    "priority" to "balancedPower",
                    "waitForAccurateLocation" to true
                )
            )
        )

        assertTrue(result is WaylineTrackingBridgeMapper.StartRequestParseResult.Valid)
        val request = (result as WaylineTrackingBridgeMapper.StartRequestParseResult.Valid).request
        assertEquals("trk-002", request.sessionId)
        assertEquals("Ridge Walk", request.sessionName)
        assertEquals(1_760_000_000_000L, request.createdAtMs)
        assertEquals(1_000L, request.locationConfig.intervalMillis)
        assertEquals(1_000L, request.locationConfig.minUpdateIntervalMillis)
        assertEquals(3_000L, request.locationConfig.maxUpdateDelayMillis)
        assertEquals(4.5f, request.locationConfig.minUpdateDistanceMeters)
        assertEquals(Priority.PRIORITY_BALANCED_POWER_ACCURACY, request.locationConfig.priority)
        assertTrue(request.locationConfig.waitForAccurateLocation)
    }

    @Test
    fun parseStartRequestSupportsNumericAndStringPriorities() {
        val cases = listOf(
            "highAccuracy" to Priority.PRIORITY_HIGH_ACCURACY,
            "balanced_power" to Priority.PRIORITY_BALANCED_POWER_ACCURACY,
            "low-power" to Priority.PRIORITY_LOW_POWER,
            "passive" to Priority.PRIORITY_PASSIVE,
            Priority.PRIORITY_HIGH_ACCURACY to Priority.PRIORITY_HIGH_ACCURACY,
            Priority.PRIORITY_BALANCED_POWER_ACCURACY to Priority.PRIORITY_BALANCED_POWER_ACCURACY,
            Priority.PRIORITY_LOW_POWER to Priority.PRIORITY_LOW_POWER,
            Priority.PRIORITY_PASSIVE to Priority.PRIORITY_PASSIVE
        )

        for ((rawPriority, expectedPriority) in cases) {
            val result = WaylineTrackingBridgeMapper.parseStartRequest(
                mapOf(
                    "sessionId" to "trk-prio",
                    "locationConfig" to mapOf("priority" to rawPriority)
                )
            )
            assertTrue("Expected valid priority for $rawPriority", result is WaylineTrackingBridgeMapper.StartRequestParseResult.Valid)
            val request = (result as WaylineTrackingBridgeMapper.StartRequestParseResult.Valid).request
            assertEquals(expectedPriority, request.locationConfig.priority)
        }
    }

    @Test
    fun parseStartRequestRejectsInvalidInputsAndBounds() {
        val invalidPayloads: List<Map<String, Any?>?> = listOf(
            null,
            emptyMap(),
            mapOf("sessionId" to "   "),
            mapOf("sessionId" to 123),
            mapOf("sessionId" to "ok", "sessionName" to "   "),
            mapOf("sessionId" to "ok", "source" to "gpx"),
            mapOf("sessionId" to "ok", "createdAtMs" to 0),
            mapOf("sessionId" to "ok", "createdAtMs" to 123.5),
            mapOf("sessionId" to "ok", "locationConfig" to "not-an-object"),
            mapOf("sessionId" to "ok", "locationConfig" to mapOf("intervalMillis" to 0)),
            mapOf("sessionId" to "ok", "locationConfig" to mapOf("intervalMillis" to 1500.5)),
            mapOf("sessionId" to "ok", "locationConfig" to mapOf("intervalMillis" to 1_000, "minUpdateIntervalMillis" to 2_000)),
            mapOf("sessionId" to "ok", "locationConfig" to mapOf("maxUpdateDelayMillis" to -1)),
            mapOf("sessionId" to "ok", "locationConfig" to mapOf("minUpdateDistanceMeters" to -0.5)),
            mapOf("sessionId" to "ok", "locationConfig" to mapOf("minUpdateDistanceMeters" to Double.NaN)),
            mapOf("sessionId" to "ok", "locationConfig" to mapOf("minUpdateDistanceMeters" to Double.POSITIVE_INFINITY)),
            mapOf("sessionId" to "ok", "locationConfig" to mapOf("priority" to "ultra")),
            mapOf("sessionId" to "ok", "locationConfig" to mapOf("priority" to 999)),
            mapOf("sessionId" to "ok", "locationConfig" to mapOf("waitForAccurateLocation" to "true"))
        )

        for (payload in invalidPayloads) {
            val result = WaylineTrackingBridgeMapper.parseStartRequest(payload)
            assertTrue("Expected Invalid for $payload", result is WaylineTrackingBridgeMapper.StartRequestParseResult.Invalid)
            val invalid = result as WaylineTrackingBridgeMapper.StartRequestParseResult.Invalid
            assertEquals(WaylineTrackingBridgeMapper.ERROR_INVALID_START_REQUEST, invalid.code)
        }
    }

    @Test
    fun evaluatePermissionStatusHandlesPreTiramisuAndPostTiramisuNotifications() {
        val preTiramisuEnabled = WaylineTrackingBridgeMapper.evaluatePermissionStatus(
            WaylineTrackingBridgeMapper.PermissionEvaluationInput(
                sdkInt = 31,
                fineLocationGranted = true,
                coarseLocationGranted = true,
                notificationsEnabledCompat = true,
                locationServicesEnabled = true
            )
        )
        assertEquals(WaylineTrackingBridgeMapper.PERMISSION_STATE_GRANTED, preTiramisuEnabled.fineLocation)
        assertEquals(WaylineTrackingBridgeMapper.PERMISSION_STATE_GRANTED, preTiramisuEnabled.coarseLocation)
        assertTrue(preTiramisuEnabled.locationGranted)
        assertEquals(WaylineTrackingBridgeMapper.PERMISSION_STATE_GRANTED, preTiramisuEnabled.notifications)
        assertFalse(preTiramisuEnabled.notificationsRequiredByPlatform)
        assertTrue(preTiramisuEnabled.locationServicesEnabled)

        val preTiramisuBlockedInSettings = WaylineTrackingBridgeMapper.evaluatePermissionStatus(
            WaylineTrackingBridgeMapper.PermissionEvaluationInput(
                sdkInt = 29,
                fineLocationGranted = false,
                coarseLocationGranted = false,
                notificationsEnabledCompat = false,
                locationServicesEnabled = false
            )
        )
        assertEquals(WaylineTrackingBridgeMapper.PERMISSION_STATE_PROMPT, preTiramisuBlockedInSettings.fineLocation)
        assertEquals(WaylineTrackingBridgeMapper.PERMISSION_STATE_PROMPT, preTiramisuBlockedInSettings.coarseLocation)
        assertFalse(preTiramisuBlockedInSettings.locationGranted)
        assertEquals(WaylineTrackingBridgeMapper.PERMISSION_STATE_DENIED, preTiramisuBlockedInSettings.notifications)
        assertFalse(preTiramisuBlockedInSettings.notificationsRequiredByPlatform)
        assertFalse(preTiramisuBlockedInSettings.locationServicesEnabled)

        // Android 13+: notification denial does not negate locationGranted
        val api33NotificationDenied = WaylineTrackingBridgeMapper.evaluatePermissionStatus(
            WaylineTrackingBridgeMapper.PermissionEvaluationInput(
                sdkInt = 34,
                fineLocationGranted = true,
                coarseLocationGranted = true,
                notificationPermissionGranted = false,
                notificationShouldShowRationale = false,
                notificationCachedDenialState = WaylineTrackingBridgeMapper.PERMISSION_STATE_DENIED,
                notificationsEnabledCompat = false
            )
        )
        assertTrue(api33NotificationDenied.locationGranted)
        assertTrue(api33NotificationDenied.notificationsRequiredByPlatform)
        assertEquals(WaylineTrackingBridgeMapper.PERMISSION_STATE_DENIED, api33NotificationDenied.notifications)
    }

    @Test
    fun evaluatePermissionStatusCapturesCoarseOnlyAndRationaleAndPermanentDenialStates() {
        val approximateOnly = WaylineTrackingBridgeMapper.evaluatePermissionStatus(
            WaylineTrackingBridgeMapper.PermissionEvaluationInput(
                sdkInt = 33,
                fineLocationGranted = false,
                coarseLocationGranted = true,
                fineShouldShowRationale = true,
                notificationPermissionGranted = false
            )
        )
        assertEquals(WaylineTrackingBridgeMapper.PERMISSION_STATE_PROMPT_WITH_RATIONALE, approximateOnly.fineLocation)
        assertEquals(WaylineTrackingBridgeMapper.PERMISSION_STATE_GRANTED, approximateOnly.coarseLocation)
        assertTrue(approximateOnly.locationGranted)
        assertEquals(WaylineTrackingBridgeMapper.PERMISSION_STATE_PROMPT, approximateOnly.notifications)

        val permanentlyDenied = WaylineTrackingBridgeMapper.evaluatePermissionStatus(
            WaylineTrackingBridgeMapper.PermissionEvaluationInput(
                sdkInt = 35,
                fineLocationGranted = false,
                coarseLocationGranted = false,
                fineShouldShowRationale = false,
                coarseShouldShowRationale = false,
                fineCachedDenialState = WaylineTrackingBridgeMapper.PERMISSION_STATE_DENIED,
                coarseCachedDenialState = WaylineTrackingBridgeMapper.PERMISSION_STATE_DENIED,
                notificationPermissionGranted = true
            )
        )
        assertEquals(WaylineTrackingBridgeMapper.PERMISSION_STATE_DENIED, permanentlyDenied.fineLocation)
        assertEquals(WaylineTrackingBridgeMapper.PERMISSION_STATE_DENIED, permanentlyDenied.coarseLocation)
        assertFalse(permanentlyDenied.locationGranted)
        assertEquals(WaylineTrackingBridgeMapper.PERMISSION_STATE_GRANTED, permanentlyDenied.notifications)
    }

    @Test
    fun parseRequestedPermissionAliasesValidatesAliasesAndExpandsFineLocation() {
        val defaultAll = WaylineTrackingBridgeMapper.parseRequestedPermissionAliases(null)
        assertEquals(
            WaylineTrackingBridgeMapper.PermissionAliasParseResult.Valid(
                WaylineTrackingBridgeMapper.RequestedPermissionScopes(
                    requestFineLocation = true,
                    requestCoarseLocation = true,
                    requestNotifications = true
                )
            ),
            defaultAll
        )

        val fineOnlyAlias = WaylineTrackingBridgeMapper.parseRequestedPermissionAliases(listOf("fineLocation"))
        assertEquals(
            WaylineTrackingBridgeMapper.PermissionAliasParseResult.Valid(
                WaylineTrackingBridgeMapper.RequestedPermissionScopes(
                    requestFineLocation = true,
                    requestCoarseLocation = true,
                    requestNotifications = false
                )
            ),
            fineOnlyAlias
        )

        val notificationsOnly = WaylineTrackingBridgeMapper.parseRequestedPermissionAliases(listOf("notifications"))
        assertEquals(
            WaylineTrackingBridgeMapper.PermissionAliasParseResult.Valid(
                WaylineTrackingBridgeMapper.RequestedPermissionScopes(
                    requestFineLocation = false,
                    requestCoarseLocation = false,
                    requestNotifications = true
                )
            ),
            notificationsOnly
        )

        val invalidAlias = WaylineTrackingBridgeMapper.parseRequestedPermissionAliases(listOf("backgroundLocation"))
        assertTrue(invalidAlias is WaylineTrackingBridgeMapper.PermissionAliasParseResult.Invalid)
        assertEquals(
            WaylineTrackingBridgeMapper.ERROR_INVALID_PERMISSION_ALIAS,
            (invalidAlias as WaylineTrackingBridgeMapper.PermissionAliasParseResult.Invalid).code
        )
    }

    @Test
    fun mapStartOutcomeAndStopOutcomeCoverAllServiceVariants() {
        val request = TrackingStartRequest(sessionId = "trk-10", sessionName = "Harbor Loop")
        val idleSnapshot = TrackingServiceSnapshotState(
            phase = TrackingServicePhase.IDLE,
            activeSessionId = null,
            sampleCount = 0,
            lastSampleTimestampMs = null,
            isLocationAvailable = true
        )
        val startingSnapshot = TrackingServiceSnapshotState(
            phase = TrackingServicePhase.STARTING,
            activeSessionId = "trk-10",
            sampleCount = 0,
            lastSampleTimestampMs = null,
            isLocationAvailable = true
        )
        val recordingSnapshot = TrackingServiceSnapshotState(
            phase = TrackingServicePhase.RECORDING,
            activeSessionId = "trk-10",
            sampleCount = 4,
            lastSampleTimestampMs = 1_760_000_000_500L,
            isLocationAvailable = true
        )

        // Normal async dispatch while registry is still IDLE must report dispatched=true, started=false
        val dispatchedWhileIdle = WaylineTrackingBridgeMapper.mapStartOutcome(
            ServiceStartOutcome.Dispatched(request),
            requestedSessionId = "trk-10",
            currentState = idleSnapshot
        ) as WaylineTrackingBridgeMapper.BridgedCallOutcome.Resolve
        assertEquals(true, dispatchedWhileIdle.payload["dispatched"])
        assertEquals(false, dispatchedWhileIdle.payload["started"])
        assertEquals(false, dispatchedWhileIdle.payload["alreadyActive"])
        assertEquals("dispatched", dispatchedWhileIdle.payload["outcome"])
        assertEquals("trk-10", dispatchedWhileIdle.payload["sessionId"])
        assertEquals("Harbor Loop", dispatchedWhileIdle.payload["sessionName"])
        @Suppress("UNCHECKED_CAST")
        assertEquals("idle", (dispatchedWhileIdle.payload["state"] as Map<String, Any?>)["phase"])

        // Dispatched reports started=true only if registry already transitioned to STARTING/RECORDING for that session
        val dispatchedWhileStarting = WaylineTrackingBridgeMapper.mapStartOutcome(
            ServiceStartOutcome.Dispatched(request),
            requestedSessionId = "trk-10",
            currentState = startingSnapshot
        ) as WaylineTrackingBridgeMapper.BridgedCallOutcome.Resolve
        assertEquals(true, dispatchedWhileStarting.payload["dispatched"])
        assertEquals(true, dispatchedWhileStarting.payload["started"])
        assertEquals(false, dispatchedWhileStarting.payload["alreadyActive"])

        // AlreadyActive reports started=true when registry confirms STARTING or RECORDING for the same session
        val sameActiveStarting = WaylineTrackingBridgeMapper.mapStartOutcome(
            ServiceStartOutcome.AlreadyActive("trk-10"),
            requestedSessionId = "trk-10",
            currentState = startingSnapshot
        ) as WaylineTrackingBridgeMapper.BridgedCallOutcome.Resolve
        assertEquals(false, sameActiveStarting.payload["dispatched"])
        assertEquals(true, sameActiveStarting.payload["started"])
        assertEquals(true, sameActiveStarting.payload["alreadyActive"])
        assertEquals("already_active", sameActiveStarting.payload["outcome"])

        val sameActiveRecording = WaylineTrackingBridgeMapper.mapStartOutcome(
            ServiceStartOutcome.AlreadyActive("trk-10"),
            requestedSessionId = "trk-10",
            currentState = recordingSnapshot
        ) as WaylineTrackingBridgeMapper.BridgedCallOutcome.Resolve
        assertEquals(false, sameActiveRecording.payload["dispatched"])
        assertEquals(true, sameActiveRecording.payload["started"])
        assertEquals(true, sameActiveRecording.payload["alreadyActive"])
        assertEquals("trk-10", sameActiveRecording.payload["activeSessionId"])

        // Stale AlreadyActive (registry is IDLE, STOPPING, ERROR, or mismatched) must NOT report started=true
        val staleSameActiveIdle = WaylineTrackingBridgeMapper.mapStartOutcome(
            ServiceStartOutcome.AlreadyActive("trk-10"),
            requestedSessionId = "trk-10",
            currentState = idleSnapshot
        ) as WaylineTrackingBridgeMapper.BridgedCallOutcome.Resolve
        assertEquals(false, staleSameActiveIdle.payload["dispatched"])
        assertEquals(false, staleSameActiveIdle.payload["started"])
        assertEquals(false, staleSameActiveIdle.payload["alreadyActive"])
        assertEquals("not_active", staleSameActiveIdle.payload["outcome"])

        val staleSameActiveStopping = WaylineTrackingBridgeMapper.mapStartOutcome(
            ServiceStartOutcome.AlreadyActive("trk-10"),
            requestedSessionId = "trk-10",
            currentState = recordingSnapshot.copy(phase = TrackingServicePhase.STOPPING)
        ) as WaylineTrackingBridgeMapper.BridgedCallOutcome.Resolve
        assertEquals(false, staleSameActiveStopping.payload["started"])
        assertEquals(false, staleSameActiveStopping.payload["alreadyActive"])
        assertEquals("not_active", staleSameActiveStopping.payload["outcome"])

        val staleSwitchedSession = WaylineTrackingBridgeMapper.mapStartOutcome(
            ServiceStartOutcome.AlreadyActive("trk-10"),
            requestedSessionId = "trk-10",
            currentState = recordingSnapshot.copy(activeSessionId = "trk-other")
        ) as WaylineTrackingBridgeMapper.BridgedCallOutcome.Reject
        assertEquals(WaylineTrackingBridgeMapper.ERROR_SESSION_CONFLICT, staleSwitchedSession.code)

        val conflict = WaylineTrackingBridgeMapper.mapStartOutcome(
            ServiceStartOutcome.AlreadyActive("trk-10"),
            requestedSessionId = "trk-99",
            currentState = recordingSnapshot
        ) as WaylineTrackingBridgeMapper.BridgedCallOutcome.Reject
        assertEquals(WaylineTrackingBridgeMapper.ERROR_SESSION_CONFLICT, conflict.code)

        val permMissing = WaylineTrackingBridgeMapper.mapStartOutcome(
            ServiceStartOutcome.PermissionMissing(TrackingServiceError.PermissionMissing("No permission")),
            requestedSessionId = "trk-99",
            currentState = recordingSnapshot
        ) as WaylineTrackingBridgeMapper.BridgedCallOutcome.Reject
        assertEquals(WaylineTrackingBridgeMapper.ERROR_PERMISSION_MISSING, permMissing.code)

        val fgsRestricted = WaylineTrackingBridgeMapper.mapStartOutcome(
            ServiceStartOutcome.BackgroundStartRestricted(TrackingServiceError.ForegroundStartNotAllowed("Blocked")),
            requestedSessionId = "trk-99",
            currentState = recordingSnapshot
        ) as WaylineTrackingBridgeMapper.BridgedCallOutcome.Reject
        assertEquals(WaylineTrackingBridgeMapper.ERROR_FOREGROUND_START_NOT_ALLOWED, fgsRestricted.code)

        val invalidReq = WaylineTrackingBridgeMapper.mapStartOutcome(
            ServiceStartOutcome.InvalidRequest(TrackingServiceError.InvalidStartRequest("Invalid")),
            requestedSessionId = "trk-99",
            currentState = recordingSnapshot
        ) as WaylineTrackingBridgeMapper.BridgedCallOutcome.Reject
        assertEquals(WaylineTrackingBridgeMapper.ERROR_INVALID_START_REQUEST, invalidReq.code)

        val failedStart = WaylineTrackingBridgeMapper.mapStartOutcome(
            ServiceStartOutcome.Failed(TrackingServiceError.PersistenceFailure("DB locked")),
            requestedSessionId = "trk-99",
            currentState = recordingSnapshot
        ) as WaylineTrackingBridgeMapper.BridgedCallOutcome.Reject
        assertEquals(WaylineTrackingBridgeMapper.ERROR_PERSISTENCE_FAILURE, failedStart.code)

        val stopDispatched = WaylineTrackingBridgeMapper.mapStopOutcome(
            ServiceStopOutcome.Dispatched,
            recordingSnapshot
        ) as WaylineTrackingBridgeMapper.BridgedCallOutcome.Resolve
        assertEquals(true, stopDispatched.payload["stopped"])
        assertEquals("dispatched", stopDispatched.payload["outcome"])

        val stopIdle = WaylineTrackingBridgeMapper.mapStopOutcome(
            ServiceStopOutcome.ServiceNotRunning,
            idleSnapshot
        ) as WaylineTrackingBridgeMapper.BridgedCallOutcome.Resolve
        assertEquals(false, stopIdle.payload["stopped"])
        assertEquals("service_not_running", stopIdle.payload["outcome"])

        val stopFailed = WaylineTrackingBridgeMapper.mapStopOutcome(
            ServiceStopOutcome.Failed(TrackingServiceError.LocationEngineFailure("Binder failure")),
            recordingSnapshot
        ) as WaylineTrackingBridgeMapper.BridgedCallOutcome.Reject
        assertEquals(WaylineTrackingBridgeMapper.ERROR_LOCATION_ENGINE_FAILURE, stopFailed.code)
    }

    @Test
    fun serializeTrackingErrorSanitizesMultilineMessagesAndOmitsStackTraces() {
        val rawCause = IllegalStateException("internal stack detail\n\tat com.example.Secret")
        val serialized = WaylineTrackingBridgeMapper.serializeTrackingError(
            TrackingServiceError.LocationEngineFailure(
                message = "Provider unavailable\n\tat internal.Trace:42",
                cause = rawCause
            )
        )

        assertEquals(WaylineTrackingBridgeMapper.ERROR_LOCATION_ENGINE_FAILURE, serialized["code"])
        assertEquals("Provider unavailable", serialized["message"])
        assertFalse(serialized.containsKey("cause"))
        assertFalse(serialized.containsKey("stackTrace"))
    }
}
