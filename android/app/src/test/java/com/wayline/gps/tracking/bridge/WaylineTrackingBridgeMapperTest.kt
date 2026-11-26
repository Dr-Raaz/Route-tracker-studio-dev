package com.wayline.gps.tracking.bridge

import com.google.android.gms.location.Priority
import com.wayline.gps.tracking.db.GpsSamplePage
import com.wayline.gps.tracking.db.GpsSampleRecord
import com.wayline.gps.tracking.db.InvalidTrackingDataException
import com.wayline.gps.tracking.db.SessionNotFoundException
import com.wayline.gps.tracking.db.TrackingDatabaseException
import com.wayline.gps.tracking.db.TrackingSession
import com.wayline.gps.tracking.db.TrackingSessionSource
import com.wayline.gps.tracking.db.TrackingSessionStatus
import com.wayline.gps.tracking.location.LocationEngineConfig
import com.wayline.gps.tracking.service.OrphanReconciliationResult
import com.wayline.gps.tracking.service.ServiceStartOutcome
import com.wayline.gps.tracking.service.ServiceStopOutcome
import com.wayline.gps.tracking.service.TrackingServiceController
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

    @Test
    fun parseGetSamplesRequestValidatesBoundsDefaultsAndInvalidInputs() {
        val validDefault = WaylineTrackingBridgeMapper.parseGetSamplesRequest(
            mapOf("sessionId" to "  jrn-1  ")
        ) as WaylineTrackingBridgeMapper.GetSamplesRequestParseResult.Valid
        assertEquals("jrn-1", validDefault.request.sessionId)
        assertEquals(0L, validDefault.request.afterSampleId)
        assertEquals(WaylineTrackingBridgeMapper.DEFAULT_SAMPLES_LIMIT, validDefault.request.limit)

        val validCustom = WaylineTrackingBridgeMapper.parseGetSamplesRequest(
            mapOf(
                "sessionId" to "jrn-2",
                "afterSampleId" to 42.0,
                "limit" to WaylineTrackingBridgeMapper.MAX_SAMPLES_LIMIT
            )
        ) as WaylineTrackingBridgeMapper.GetSamplesRequestParseResult.Valid
        assertEquals("jrn-2", validCustom.request.sessionId)
        assertEquals(42L, validCustom.request.afterSampleId)
        assertEquals(WaylineTrackingBridgeMapper.MAX_SAMPLES_LIMIT, validCustom.request.limit)

        val invalidPayloads: List<Map<String, Any?>?> = listOf(
            null,
            emptyMap(),
            mapOf("sessionId" to "  "),
            mapOf("sessionId" to 42),
            mapOf("sessionId" to "jrn-1", "afterSampleId" to -1),
            mapOf("sessionId" to "jrn-1", "afterSampleId" to 12.5),
            mapOf("sessionId" to "jrn-1", "afterSampleId" to "5"),
            mapOf("sessionId" to "jrn-1", "limit" to 0),
            mapOf("sessionId" to "jrn-1", "limit" to -10),
            mapOf("sessionId" to "jrn-1", "limit" to WaylineTrackingBridgeMapper.MAX_SAMPLES_LIMIT + 1),
            mapOf("sessionId" to "jrn-1", "limit" to 10.25),
            mapOf("sessionId" to "jrn-1", "limit" to "10")
        )
        for (payload in invalidPayloads) {
            val result = WaylineTrackingBridgeMapper.parseGetSamplesRequest(payload)
            assertTrue("Expected Invalid for $payload", result is WaylineTrackingBridgeMapper.GetSamplesRequestParseResult.Invalid)
            assertEquals(
                WaylineTrackingBridgeMapper.ERROR_INVALID_SAMPLES_REQUEST,
                (result as WaylineTrackingBridgeMapper.GetSamplesRequestParseResult.Invalid).code
            )
        }
    }

    @Test
    fun serializeSamplePagePreservesAllMetadataAndMapsErrorsCleanly() {
        val sample = GpsSampleRecord(
            id = 17L,
            sessionId = "jrn-meta",
            ordinal = 3,
            sampleKey = "journey:jrn-meta:3",
            latitude = 37.8049,
            longitude = -122.444,
            timestamp = 1_760_000_010_000L,
            capturedAt = 1_760_000_010_250L,
            elapsedRealtimeNanos = 999_888_777L,
            accuracyMeters = 4.5,
            altitudeMeters = 18.2,
            verticalAccuracyMeters = 2.1,
            speedMps = 3.2,
            speedAccuracyMps = 0.4,
            bearingDegrees = 270.0,
            bearingAccuracyDegrees = 6.0,
            provider = "fused",
            source = "gps",
            isMock = true
        )
        val page = GpsSamplePage(
            sessionId = "jrn-meta",
            afterSampleId = 10L,
            nextAfterSampleId = 17L,
            hasMore = true,
            samples = listOf(sample)
        )

        val serialized = WaylineTrackingBridgeMapper.serializeSamplePage(page)
        assertEquals("jrn-meta", serialized["sessionId"])
        assertEquals(10L, serialized["afterSampleId"])
        assertEquals(17L, serialized["nextAfterSampleId"])
        assertEquals(true, serialized["hasMore"])
        assertEquals(1, serialized["count"])

        @Suppress("UNCHECKED_CAST")
        val serializedSamples = serialized["samples"] as List<Map<String, Any?>>
        assertEquals(1, serializedSamples.size)
        val item = serializedSamples.single()
        assertEquals(17L, item["id"])
        assertEquals("jrn-meta", item["sessionId"])
        assertEquals(3, item["ordinal"])
        assertEquals("journey:jrn-meta:3", item["sampleKey"])
        assertEquals(37.8049, item["latitude"])
        assertEquals(-122.444, item["longitude"])
        assertEquals(1_760_000_010_000L, item["timestamp"])
        assertEquals(1_760_000_010_250L, item["capturedAt"])
        assertEquals(999_888_777L, item["elapsedRealtimeNanos"])
        assertEquals(4.5, item["accuracy"])
        assertEquals(18.2, item["altitude"])
        assertEquals(2.1, item["verticalAccuracy"])
        assertEquals(3.2, item["speed"])
        assertEquals(0.4, item["speedAccuracy"])
        assertEquals(270.0, item["bearing"])
        assertEquals(6.0, item["bearingAccuracy"])
        assertEquals("fused", item["provider"])
        assertEquals("gps", item["source"])
        assertEquals(true, item["isMock"])

        val notFound = WaylineTrackingBridgeMapper.mapGetSamplesFailure(SessionNotFoundException("jrn-missing"))
        assertEquals(WaylineTrackingBridgeMapper.ERROR_SESSION_NOT_FOUND, notFound.code)

        val invalid = WaylineTrackingBridgeMapper.mapGetSamplesFailure(InvalidTrackingDataException("bad cursor"))
        assertEquals(WaylineTrackingBridgeMapper.ERROR_INVALID_SAMPLES_REQUEST, invalid.code)

        val dbError = WaylineTrackingBridgeMapper.mapGetSamplesFailure(
            TrackingDatabaseException("SQLite error\n\tat trace")
        )
        assertEquals(WaylineTrackingBridgeMapper.ERROR_PERSISTENCE_FAILURE, dbError.code)
        assertEquals("SQLite error", dbError.message)
    }

    @Test
    fun parseGetSessionsRequestHandlesDefaultsStatusFiltersAndRejectsInvalidInputs() {
        val defaultNull = WaylineTrackingBridgeMapper.parseGetSessionsRequest(null)
            as WaylineTrackingBridgeMapper.GetSessionsRequestParseResult.Valid
        assertNull(defaultNull.request.statuses)

        val defaultEmptyObj = WaylineTrackingBridgeMapper.parseGetSessionsRequest(emptyMap())
            as WaylineTrackingBridgeMapper.GetSessionsRequestParseResult.Valid
        assertNull(defaultEmptyObj.request.statuses)

        val validFilter = WaylineTrackingBridgeMapper.parseGetSessionsRequest(
            mapOf("statuses" to listOf("recording", "interrupted", "recording", "completed"))
        ) as WaylineTrackingBridgeMapper.GetSessionsRequestParseResult.Valid
        assertEquals(
            listOf(
                TrackingSessionStatus.RECORDING,
                TrackingSessionStatus.INTERRUPTED,
                TrackingSessionStatus.COMPLETED
            ),
            validFilter.request.statuses
        )

        val emptyFilter = WaylineTrackingBridgeMapper.parseGetSessionsRequest(
            mapOf("statuses" to emptyList<String>())
        ) as WaylineTrackingBridgeMapper.GetSessionsRequestParseResult.Valid
        assertEquals(emptyList<TrackingSessionStatus>(), emptyFilter.request.statuses)

        val invalidPayloads = listOf(
            mapOf("statuses" to "recording"),
            mapOf("statuses" to 123),
            mapOf("statuses" to listOf("recording", null)),
            mapOf("statuses" to listOf("recording", 42)),
            mapOf("statuses" to listOf("paused"))
        )
        for (payload in invalidPayloads) {
            val result = WaylineTrackingBridgeMapper.parseGetSessionsRequest(payload)
            assertTrue("Expected Invalid for $payload", result is WaylineTrackingBridgeMapper.GetSessionsRequestParseResult.Invalid)
            assertEquals(
                WaylineTrackingBridgeMapper.ERROR_INVALID_SESSIONS_REQUEST,
                (result as WaylineTrackingBridgeMapper.GetSessionsRequestParseResult.Invalid).code
            )
        }
    }

    @Test
    fun serializeSessionsResponseAndReconciliationResultIncludeAllFieldsAndActiveOwnership() {
        val activeRecording = TrackingSession(
            id = "s-active",
            name = "Morning Trail",
            status = TrackingSessionStatus.RECORDING,
            source = TrackingSessionSource.GPS,
            providerKind = TrackingServiceController.NATIVE_PROVIDER_KIND,
            createdAt = 1_760_000_000_000L,
            startedAt = 1_760_000_000_000L,
            endedAt = null,
            updatedAt = 1_760_000_012_000L,
            durationMs = 0L,
            distanceMeters = 0.0,
            averageSpeedMps = null,
            maxSpeedMps = null,
            sampleCount = 4,
            filteredPointCount = 0,
            startLocation = null,
            endLocation = null,
            startLabel = null,
            endLabel = null,
            previewCoordinatesJson = "[]",
            sampleRevision = 4,
            statisticsVersion = 1,
            finalizationToken = null,
            checkpointCaptureAt = 1_760_000_012_000L,
            finalizationBoundary = null
        )
        val orphanedInterrupted = activeRecording.copy(
            id = "s-orphan",
            name = "Interrupted Trail",
            status = TrackingSessionStatus.INTERRUPTED,
            startedAt = 1_759_990_000_000L,
            endedAt = 1_759_990_060_000L,
            durationMs = 60_000L,
            checkpointCaptureAt = 1_759_990_060_000L,
            updatedAt = 1_760_000_020_000L,
            sampleCount = 12,
            sampleRevision = 12
        )

        val activeState = TrackingServiceSnapshotState(
            phase = TrackingServicePhase.RECORDING,
            activeSessionId = "s-active",
            sampleCount = 4,
            lastSampleTimestampMs = 1_760_000_012_000L,
            isLocationAvailable = true
        )

        val response = WaylineTrackingBridgeMapper.serializeSessionsResponse(
            sessions = listOf(activeRecording, orphanedInterrupted),
            currentState = activeState
        )
        assertEquals(2, response["count"])
        @Suppress("UNCHECKED_CAST")
        val serializedSessions = response["sessions"] as List<Map<String, Any?>>
        assertEquals(2, serializedSessions.size)
        assertEquals("s-active", serializedSessions[0]["sessionId"])
        assertEquals("recording", serializedSessions[0]["status"])
        assertEquals("gps", serializedSessions[0]["source"])
        assertEquals(TrackingServiceController.NATIVE_PROVIDER_KIND, serializedSessions[0]["providerKind"])
        assertEquals(true, serializedSessions[0]["isActiveInService"])
        assertNull(serializedSessions[0]["endedAt"])
        assertEquals(1_760_000_012_000L, serializedSessions[0]["checkpointCaptureAt"])
        assertEquals(4, serializedSessions[0]["sampleCount"])
        assertEquals(4, serializedSessions[0]["sampleRevision"])

        assertEquals("s-orphan", serializedSessions[1]["sessionId"])
        assertEquals("interrupted", serializedSessions[1]["status"])
        assertEquals(false, serializedSessions[1]["isActiveInService"])
        assertEquals(60_000L, serializedSessions[1]["durationMs"])
        assertEquals(1_759_990_060_000L, serializedSessions[1]["endedAt"])

        val reconcileResult = OrphanReconciliationResult(
            reconciledSessions = listOf(orphanedInterrupted),
            activeSessionId = "s-active"
        )
        val serializedReconcile = WaylineTrackingBridgeMapper.serializeReconciliationResult(
            result = reconcileResult,
            currentState = activeState
        )
        assertEquals(1, serializedReconcile["reconciledCount"])
        assertEquals(listOf("s-orphan"), serializedReconcile["reconciledSessionIds"])
        assertEquals("s-active", serializedReconcile["activeSessionId"])
        @Suppress("UNCHECKED_CAST")
        val reconciledList = serializedReconcile["reconciledSessions"] as List<Map<String, Any?>>
        assertEquals(1, reconciledList.size)
        assertEquals("interrupted", reconciledList.single()["status"])
        assertEquals(false, reconciledList.single()["isActiveInService"])

        val invalidSessionsErr = WaylineTrackingBridgeMapper.mapGetSessionsFailure(InvalidTrackingDataException("bad filter"))
        assertEquals(WaylineTrackingBridgeMapper.ERROR_INVALID_SESSIONS_REQUEST, invalidSessionsErr.code)

        val reconcileStorageErr = WaylineTrackingBridgeMapper.mapReconcileFailure(
            TrackingDatabaseException("SQLite locked\n\tat trace")
        )
        assertEquals(WaylineTrackingBridgeMapper.ERROR_PERSISTENCE_FAILURE, reconcileStorageErr.code)
        assertEquals("SQLite locked", reconcileStorageErr.message)
    }
}
