package com.wayline.gps.tracking.bridge

import com.google.android.gms.location.Priority
import com.wayline.gps.tracking.db.GpsSamplePage
import com.wayline.gps.tracking.db.GpsSampleRecord
import com.wayline.gps.tracking.db.GroupRideRecord
import com.wayline.gps.tracking.db.GroupRideSamplePage
import com.wayline.gps.tracking.db.GroupRideSampleRecord
import com.wayline.gps.tracking.db.InvalidTrackingDataException
import com.wayline.gps.tracking.db.SessionNotFoundException
import com.wayline.gps.tracking.db.TrackingRepository
import com.wayline.gps.tracking.db.TrackingSession
import com.wayline.gps.tracking.db.TrackingSessionSource
import com.wayline.gps.tracking.db.TrackingSessionStatus
import com.wayline.gps.tracking.db.TrackingStorageException
import com.wayline.gps.tracking.location.LocationEngineConfig
import com.wayline.gps.tracking.service.OrphanReconciliationResult
import com.wayline.gps.tracking.service.ServiceStartOutcome
import com.wayline.gps.tracking.service.ServiceStopOutcome
import com.wayline.gps.tracking.service.TrackingLifecycleCoordinator
import com.wayline.gps.tracking.service.TrackingServiceError
import com.wayline.gps.tracking.service.TrackingServicePhase
import com.wayline.gps.tracking.service.TrackingServiceSnapshotState
import com.wayline.gps.tracking.service.TrackingStartRequest
import kotlin.math.floor

/**
 * Pure Kotlin contract mapper, validator, permission-state evaluator, and serializer
 * for the [WaylineTrackingPlugin] Capacitor bridge.
 *
 * Intentionally free of Android framework UI and org.json/JSObject types so all validation,
 * version-specific permission semantics, and error/state serialization are deterministic and
 * testable on the JVM.
 */
object WaylineTrackingBridgeMapper {

    const val PLUGIN_NAME = "WaylineTracking"

    const val EVENT_TRACKING_STATE_CHANGED = "trackingStateChanged"
    const val EVENT_TRACKING_ERROR = "trackingError"
    const val EVENT_LIVE_SHARE_STATUS_CHANGED = "liveShareStatusChanged"
    const val EVENT_LIVE_SHARE_CREDENTIALS_ROTATED = "liveShareCredentialsRotated"

    const val PERMISSION_ALIAS_LOCATION = "location"
    const val PERMISSION_ALIAS_FINE_LOCATION = "fineLocation"
    const val PERMISSION_ALIAS_COARSE_LOCATION = "coarseLocation"
    const val PERMISSION_ALIAS_NOTIFICATIONS = "notifications"

    const val PERMISSION_STATE_GRANTED = "granted"
    const val PERMISSION_STATE_DENIED = "denied"
    const val PERMISSION_STATE_PROMPT = "prompt"
    const val PERMISSION_STATE_PROMPT_WITH_RATIONALE = "prompt-with-rationale"

    const val ERROR_PERMISSION_MISSING = "PERMISSION_MISSING"
    const val ERROR_FOREGROUND_START_NOT_ALLOWED = "FOREGROUND_START_NOT_ALLOWED"
    const val ERROR_INVALID_START_REQUEST = "INVALID_START_REQUEST"
    const val ERROR_SESSION_CONFLICT = "SESSION_CONFLICT"
    const val ERROR_LOCATION_ENGINE_FAILURE = "LOCATION_ENGINE_FAILURE"
    const val ERROR_PERSISTENCE_FAILURE = "PERSISTENCE_FAILURE"
    const val ERROR_SERVICE_START_FAILED = "SERVICE_START_FAILED"
    const val ERROR_SERVICE_STOP_FAILED = "SERVICE_STOP_FAILED"
    const val ERROR_INVALID_PERMISSION_ALIAS = "INVALID_PERMISSION_ALIAS"
    const val ERROR_PERMISSION_REQUEST_IN_PROGRESS = "PERMISSION_REQUEST_IN_PROGRESS"
    const val ERROR_INVALID_SAMPLES_REQUEST = "INVALID_SAMPLES_REQUEST"
    const val ERROR_INVALID_SESSIONS_REQUEST = "INVALID_SESSIONS_REQUEST"
    const val ERROR_SESSION_NOT_FOUND = "SESSION_NOT_FOUND"
    const val ERROR_UNAVAILABLE = "UNAVAILABLE"

    const val ANDROID_API_TIRAMISU = 33
    const val DEFAULT_SAMPLES_LIMIT = TrackingRepository.DEFAULT_SAMPLE_PAGE_LIMIT
    const val MAX_SAMPLES_LIMIT = TrackingRepository.MAX_SAMPLE_PAGE_LIMIT

    val SUPPORTED_PERMISSION_ALIASES: Set<String> = setOf(
        PERMISSION_ALIAS_LOCATION,
        PERMISSION_ALIAS_FINE_LOCATION,
        PERMISSION_ALIAS_COARSE_LOCATION,
        PERMISSION_ALIAS_NOTIFICATIONS
    )

    data class PermissionEvaluationInput(
        val sdkInt: Int,
        val fineLocationGranted: Boolean,
        val coarseLocationGranted: Boolean,
        val fineShouldShowRationale: Boolean = false,
        val coarseShouldShowRationale: Boolean = false,
        val fineCachedDenialState: String? = null,
        val coarseCachedDenialState: String? = null,
        val notificationPermissionGranted: Boolean = false,
        val notificationShouldShowRationale: Boolean = false,
        val notificationCachedDenialState: String? = null,
        val notificationsEnabledCompat: Boolean = true,
        val locationServicesEnabled: Boolean = true
    )

    data class PermissionStatusSnapshot(
        val fineLocation: String,
        val coarseLocation: String,
        val locationGranted: Boolean,
        val notifications: String,
        val notificationsRequiredByPlatform: Boolean,
        val locationServicesEnabled: Boolean
    )

    data class RequestedPermissionScopes(
        val requestFineLocation: Boolean,
        val requestCoarseLocation: Boolean,
        val requestNotifications: Boolean
    )

    sealed class PermissionAliasParseResult {
        data class Valid(val scopes: RequestedPermissionScopes) : PermissionAliasParseResult()
        data class Invalid(val code: String, val message: String) : PermissionAliasParseResult()
    }

    sealed class StartRequestParseResult {
        data class Valid(val request: TrackingStartRequest) : StartRequestParseResult()
        data class Invalid(val code: String, val message: String) : StartRequestParseResult()
    }

    data class GetSamplesRequest(
        val sessionId: String,
        val afterSampleId: Long = 0L,
        val limit: Int = DEFAULT_SAMPLES_LIMIT
    )

    sealed class GetSamplesRequestParseResult {
        data class Valid(val request: GetSamplesRequest) : GetSamplesRequestParseResult()
        data class Invalid(val code: String, val message: String) : GetSamplesRequestParseResult()
    }

    data class GetSessionsRequest(
        val statuses: List<TrackingSessionStatus>? = null
    )

    sealed class GetSessionsRequestParseResult {
        data class Valid(val request: GetSessionsRequest) : GetSessionsRequestParseResult()
        data class Invalid(val code: String, val message: String) : GetSessionsRequestParseResult()
    }

    sealed class BridgedCallOutcome {
        data class Resolve(val payload: Map<String, Any?>) : BridgedCallOutcome()
        data class Reject(
            val code: String,
            val message: String,
            val data: Map<String, Any?>? = null
        ) : BridgedCallOutcome()
    }

    fun evaluatePermissionStatus(input: PermissionEvaluationInput): PermissionStatusSnapshot {
        val fineState = resolveRuntimePermissionState(
            granted = input.fineLocationGranted,
            shouldShowRationale = input.fineShouldShowRationale,
            cachedDenialState = input.fineCachedDenialState
        )
        val coarseState = resolveRuntimePermissionState(
            granted = input.coarseLocationGranted,
            shouldShowRationale = input.coarseShouldShowRationale,
            cachedDenialState = input.coarseCachedDenialState
        )
        val notificationsRequired = input.sdkInt >= ANDROID_API_TIRAMISU
        val notificationState = if (notificationsRequired) {
            resolveRuntimePermissionState(
                granted = input.notificationPermissionGranted,
                shouldShowRationale = input.notificationShouldShowRationale,
                cachedDenialState = input.notificationCachedDenialState
            )
        } else {
            if (input.notificationsEnabledCompat) PERMISSION_STATE_GRANTED else PERMISSION_STATE_DENIED
        }

        return PermissionStatusSnapshot(
            fineLocation = fineState,
            coarseLocation = coarseState,
            locationGranted = fineState == PERMISSION_STATE_GRANTED || coarseState == PERMISSION_STATE_GRANTED,
            notifications = notificationState,
            notificationsRequiredByPlatform = notificationsRequired,
            locationServicesEnabled = input.locationServicesEnabled
        )
    }

    fun resolveRuntimePermissionState(
        granted: Boolean,
        shouldShowRationale: Boolean,
        cachedDenialState: String?
    ): String {
        if (granted) return PERMISSION_STATE_GRANTED
        if (shouldShowRationale) return PERMISSION_STATE_PROMPT_WITH_RATIONALE
        if (cachedDenialState == PERMISSION_STATE_DENIED) return PERMISSION_STATE_DENIED
        return PERMISSION_STATE_PROMPT
    }

    fun serializePermissionStatus(status: PermissionStatusSnapshot): Map<String, Any?> {
        return linkedMapOf(
            "fineLocation" to status.fineLocation,
            "coarseLocation" to status.coarseLocation,
            "locationGranted" to status.locationGranted,
            "notifications" to status.notifications,
            "notificationsRequiredByPlatform" to status.notificationsRequiredByPlatform,
            "locationServicesEnabled" to status.locationServicesEnabled
        )
    }

    fun parseRequestedPermissionAliases(rawAliases: List<Any?>?): PermissionAliasParseResult {
        if (rawAliases == null || rawAliases.isEmpty()) {
            return PermissionAliasParseResult.Valid(
                RequestedPermissionScopes(
                    requestFineLocation = true,
                    requestCoarseLocation = true,
                    requestNotifications = true
                )
            )
        }

        var requestFine = false
        var requestCoarse = false
        var requestNotifications = false

        for (item in rawAliases) {
            val alias = (item as? String)?.trim()
                ?: return PermissionAliasParseResult.Invalid(
                    code = ERROR_INVALID_PERMISSION_ALIAS,
                    message = "Permission aliases must be non-empty strings."
                )
            when (alias) {
                PERMISSION_ALIAS_LOCATION -> {
                    requestFine = true
                    requestCoarse = true
                }
                PERMISSION_ALIAS_FINE_LOCATION -> {
                    requestFine = true
                    // Android 12+ requires COARSE when requesting FINE in the runtime sheet
                    requestCoarse = true
                }
                PERMISSION_ALIAS_COARSE_LOCATION -> {
                    requestCoarse = true
                }
                PERMISSION_ALIAS_NOTIFICATIONS -> {
                    requestNotifications = true
                }
                else -> {
                    return PermissionAliasParseResult.Invalid(
                        code = ERROR_INVALID_PERMISSION_ALIAS,
                        message = "Unsupported permission alias '$alias'. Allowed: location, fineLocation, coarseLocation, notifications."
                    )
                }
            }
        }

        return PermissionAliasParseResult.Valid(
            RequestedPermissionScopes(
                requestFineLocation = requestFine,
                requestCoarseLocation = requestCoarse,
                requestNotifications = requestNotifications
            )
        )
    }

    fun parseStartRequest(options: Map<String, Any?>?): StartRequestParseResult {
        if (options == null) {
            return StartRequestParseResult.Invalid(
                code = ERROR_INVALID_START_REQUEST,
                message = "Tracking start options with a non-blank sessionId are required."
            )
        }

        val rawSessionId = options["sessionId"]
        if (rawSessionId !is String || rawSessionId.trim().isEmpty()) {
            return StartRequestParseResult.Invalid(
                code = ERROR_INVALID_START_REQUEST,
                message = "Tracking start option 'sessionId' must be a non-blank string."
            )
        }
        val sessionId = rawSessionId.trim()

        val rawSessionName = options["sessionName"]
        val sessionName = when {
            !options.containsKey("sessionName") || rawSessionName == null -> {
                TrackingStartRequest.DEFAULT_SESSION_NAME
            }
            rawSessionName is String && rawSessionName.trim().isNotEmpty() -> {
                rawSessionName.trim()
            }
            else -> {
                return StartRequestParseResult.Invalid(
                    code = ERROR_INVALID_START_REQUEST,
                    message = "Tracking start option 'sessionName' must be a non-blank string when provided."
                )
            }
        }

        val rawSource = options["source"]
        val source = when {
            !options.containsKey("source") || rawSource == null -> TrackingSessionSource.GPS
            rawSource is String && rawSource.trim() == TrackingSessionSource.GPS.wireValue -> TrackingSessionSource.GPS
            else -> {
                return StartRequestParseResult.Invalid(
                    code = ERROR_INVALID_START_REQUEST,
                    message = "Native foreground tracking only supports source '${TrackingSessionSource.GPS.wireValue}'."
                )
            }
        }

        val createdAtMs = if (options.containsKey("createdAtMs") && options["createdAtMs"] != null) {
            val parsed = parseStrictLong(options["createdAtMs"], "createdAtMs")
                ?: return StartRequestParseResult.Invalid(
                    code = ERROR_INVALID_START_REQUEST,
                    message = "Tracking start option 'createdAtMs' must be an integer timestamp in milliseconds."
                )
            if (parsed <= 0L) {
                return StartRequestParseResult.Invalid(
                    code = ERROR_INVALID_START_REQUEST,
                    message = "Tracking start option 'createdAtMs' must be greater than zero."
                )
            }
            parsed
        } else {
            null
        }

        val configSource: Map<String, Any?> = when {
            options.containsKey("locationConfig") && options["locationConfig"] != null -> {
                @Suppress("UNCHECKED_CAST")
                val nested = options["locationConfig"] as? Map<String, Any?>
                    ?: return StartRequestParseResult.Invalid(
                        code = ERROR_INVALID_START_REQUEST,
                        message = "Tracking start option 'locationConfig' must be an object."
                    )
                nested
            }
            else -> options
        }

        val intervalMillis = if (hasNonNullValue(configSource, "intervalMillis")) {
            parseStrictLong(configSource["intervalMillis"], "intervalMillis")
                ?: return StartRequestParseResult.Invalid(
                    code = ERROR_INVALID_START_REQUEST,
                    message = "Location config 'intervalMillis' must be a positive integer."
                )
        } else {
            LocationEngineConfig.DEFAULT_INTERVAL_MILLIS
        }

        val minUpdateIntervalMillis = if (hasNonNullValue(configSource, "minUpdateIntervalMillis")) {
            parseStrictLong(configSource["minUpdateIntervalMillis"], "minUpdateIntervalMillis")
                ?: return StartRequestParseResult.Invalid(
                    code = ERROR_INVALID_START_REQUEST,
                    message = "Location config 'minUpdateIntervalMillis' must be a positive integer."
                )
        } else {
            minOf(LocationEngineConfig.DEFAULT_MIN_UPDATE_INTERVAL_MILLIS, intervalMillis)
        }

        val maxUpdateDelayMillis = if (hasNonNullValue(configSource, "maxUpdateDelayMillis")) {
            parseStrictLong(configSource["maxUpdateDelayMillis"], "maxUpdateDelayMillis")
                ?: return StartRequestParseResult.Invalid(
                    code = ERROR_INVALID_START_REQUEST,
                    message = "Location config 'maxUpdateDelayMillis' must be a non-negative integer."
                )
        } else {
            0L
        }

        val minUpdateDistanceMeters = if (hasNonNullValue(configSource, "minUpdateDistanceMeters")) {
            parseStrictFloat(configSource["minUpdateDistanceMeters"])
                ?: return StartRequestParseResult.Invalid(
                    code = ERROR_INVALID_START_REQUEST,
                    message = "Location config 'minUpdateDistanceMeters' must be a finite non-negative number."
                )
        } else {
            LocationEngineConfig.DEFAULT_MIN_DISTANCE_METERS
        }

        val priority = if (hasNonNullValue(configSource, "priority")) {
            parsePriority(configSource["priority"])
                ?: return StartRequestParseResult.Invalid(
                    code = ERROR_INVALID_START_REQUEST,
                    message = "Location config 'priority' must be one of highAccuracy, balancedPower, lowPower, passive, or a supported FusedLocation Priority constant."
                )
        } else {
            Priority.PRIORITY_HIGH_ACCURACY
        }

        val waitForAccurateLocation = if (hasNonNullValue(configSource, "waitForAccurateLocation")) {
            configSource["waitForAccurateLocation"] as? Boolean
                ?: return StartRequestParseResult.Invalid(
                    code = ERROR_INVALID_START_REQUEST,
                    message = "Location config 'waitForAccurateLocation' must be a boolean."
                )
        } else {
            false
        }

        val candidate = TrackingStartRequest(
            sessionId = sessionId,
            sessionName = sessionName,
            source = source,
            locationConfig = LocationEngineConfig(
                intervalMillis = intervalMillis,
                minUpdateIntervalMillis = minUpdateIntervalMillis,
                maxUpdateDelayMillis = maxUpdateDelayMillis,
                minUpdateDistanceMeters = minUpdateDistanceMeters,
                priority = priority,
                waitForAccurateLocation = waitForAccurateLocation
            ),
            createdAtMs = createdAtMs
        )

        return try {
            StartRequestParseResult.Valid(candidate.validate())
        } catch (invalid: IllegalArgumentException) {
            StartRequestParseResult.Invalid(
                code = ERROR_INVALID_START_REQUEST,
                message = sanitizeErrorMessage(invalid.message, "Invalid tracking start configuration.")
            )
        }
    }

    fun parseGetSamplesRequest(options: Map<String, Any?>?): GetSamplesRequestParseResult {
        if (options == null) {
            return GetSamplesRequestParseResult.Invalid(
                code = ERROR_INVALID_SAMPLES_REQUEST,
                message = "getSamples options with a non-blank sessionId are required."
            )
        }

        val rawSessionId = options["sessionId"]
        if (rawSessionId !is String || rawSessionId.trim().isEmpty()) {
            return GetSamplesRequestParseResult.Invalid(
                code = ERROR_INVALID_SAMPLES_REQUEST,
                message = "getSamples option 'sessionId' must be a non-blank string."
            )
        }
        val sessionId = rawSessionId.trim()

        val afterSampleId = if (hasNonNullValue(options, "afterSampleId")) {
            val parsed = parseStrictLong(options["afterSampleId"], "afterSampleId")
                ?: return GetSamplesRequestParseResult.Invalid(
                    code = ERROR_INVALID_SAMPLES_REQUEST,
                    message = "getSamples option 'afterSampleId' must be a non-negative integer."
                )
            if (parsed < 0L) {
                return GetSamplesRequestParseResult.Invalid(
                    code = ERROR_INVALID_SAMPLES_REQUEST,
                    message = "getSamples option 'afterSampleId' must be non-negative."
                )
            }
            parsed
        } else {
            0L
        }

        val limit = if (hasNonNullValue(options, "limit")) {
            val parsed = parseStrictLong(options["limit"], "limit")
                ?: return GetSamplesRequestParseResult.Invalid(
                    code = ERROR_INVALID_SAMPLES_REQUEST,
                    message = "getSamples option 'limit' must be an integer between 1 and $MAX_SAMPLES_LIMIT."
                )
            if (parsed < 1L || parsed > MAX_SAMPLES_LIMIT.toLong()) {
                return GetSamplesRequestParseResult.Invalid(
                    code = ERROR_INVALID_SAMPLES_REQUEST,
                    message = "getSamples option 'limit' must be between 1 and $MAX_SAMPLES_LIMIT."
                )
            }
            parsed.toInt()
        } else {
            DEFAULT_SAMPLES_LIMIT
        }

        return GetSamplesRequestParseResult.Valid(
            GetSamplesRequest(
                sessionId = sessionId,
                afterSampleId = afterSampleId,
                limit = limit
            )
        )
    }

    fun serializeSample(record: GpsSampleRecord): Map<String, Any?> {
        return linkedMapOf(
            "id" to record.id,
            "sessionId" to record.sessionId,
            "ordinal" to record.ordinal,
            "sampleKey" to record.sampleKey,
            "latitude" to record.latitude,
            "longitude" to record.longitude,
            "timestamp" to record.timestamp,
            "capturedAt" to record.capturedAt,
            "elapsedRealtimeNanos" to record.elapsedRealtimeNanos,
            "accuracy" to record.accuracyMeters,
            "altitude" to record.altitudeMeters,
            "verticalAccuracy" to record.verticalAccuracyMeters,
            "speed" to record.speedMps,
            "speedAccuracy" to record.speedAccuracyMps,
            "bearing" to record.bearingDegrees,
            "bearingAccuracy" to record.bearingAccuracyDegrees,
            "provider" to record.provider,
            "source" to record.source,
            "isMock" to record.isMock
        )
    }

    fun serializeSamplePage(page: GpsSamplePage): Map<String, Any?> {
        return linkedMapOf(
            "sessionId" to page.sessionId,
            "afterSampleId" to page.afterSampleId,
            "nextAfterSampleId" to page.nextAfterSampleId,
            "hasMore" to page.hasMore,
            "count" to page.samples.size,
            "samples" to page.samples.map(::serializeSample)
        )
    }

    fun serializeGroupRideSample(record: GroupRideSampleRecord): Map<String, Any?> {
        return linkedMapOf(
            "id" to record.id,
            "localRecordId" to record.localRecordId,
            "rideId" to record.rideId,
            "trackingSessionId" to record.trackingSessionId,
            "ordinal" to record.ordinal,
            "sampleKey" to record.sampleKey,
            "latitude" to record.latitude,
            "longitude" to record.longitude,
            "timestamp" to record.timestamp,
            "capturedAt" to record.capturedAt,
            "elapsedRealtimeNanos" to record.elapsedRealtimeNanos,
            "accuracy" to record.accuracyMeters,
            "altitude" to record.altitudeMeters,
            "verticalAccuracy" to record.verticalAccuracyMeters,
            "speed" to record.speedMps,
            "speedAccuracy" to record.speedAccuracyMps,
            "bearing" to record.bearingDegrees,
            "bearingAccuracy" to record.bearingAccuracyDegrees,
            "provider" to record.provider,
            "source" to record.source,
            "isMock" to record.isMock
        )
    }

    fun serializeGroupRideSamplePage(page: GroupRideSamplePage): Map<String, Any?> {
        return linkedMapOf(
            "localRecordId" to page.localRecordId,
            "rideId" to page.rideId,
            "afterSampleId" to page.afterSampleId,
            "nextAfterSampleId" to page.nextAfterSampleId,
            "hasMore" to page.hasMore,
            "count" to page.samples.size,
            "samples" to page.samples.map(::serializeGroupRideSample)
        )
    }

    fun serializeGroupRideRecord(record: GroupRideRecord): Map<String, Any?> {
        return linkedMapOf(
            "localRecordId" to record.localRecordId,
            "rideId" to record.rideId,
            "participantUserId" to record.participantUserId,
            "trackingSessionId" to record.trackingSessionId,
            "name" to record.name,
            "groupUsername" to record.groupUsername,
            "destination" to record.destination,
            "transportCategory" to record.transportCategory,
            "role" to record.role,
            "status" to record.status.wireValue,
            "participantCount" to record.participantCount,
            "participantNamesJson" to record.participantNamesJson,
            "createdAt" to record.createdAt,
            "startedAt" to record.startedAt,
            "endedAt" to record.endedAt,
            "updatedAt" to record.updatedAt,
            "durationMs" to record.durationMs,
            "distanceMeters" to record.distanceMeters,
            "averageSpeedMps" to record.averageSpeedMps,
            "maxSpeedMps" to record.maxSpeedMps,
            "sampleCount" to record.sampleCount,
            "startLocation" to record.startLocation?.let {
                linkedMapOf("latitude" to it.latitude, "longitude" to it.longitude)
            },
            "endLocation" to record.endLocation?.let {
                linkedMapOf("latitude" to it.latitude, "longitude" to it.longitude)
            },
            "previewCoordinatesJson" to record.previewCoordinatesJson,
            "checkpointCaptureAt" to record.checkpointCaptureAt
        )
    }

    fun serializeGroupRideRecordsResponse(records: List<GroupRideRecord>): Map<String, Any?> {
        return linkedMapOf(
            "count" to records.size,
            "records" to records.map(::serializeGroupRideRecord)
        )
    }

    fun mapGetSamplesFailure(error: Throwable): BridgedCallOutcome.Reject {
        return when (error) {
            is SessionNotFoundException -> {
                val message = sanitizeErrorMessage(
                    error.message,
                    "Tracking session '${error.sessionId}' does not exist."
                )
                BridgedCallOutcome.Reject(
                    code = ERROR_SESSION_NOT_FOUND,
                    message = message,
                    data = linkedMapOf(
                        "sessionId" to error.sessionId,
                        "error" to linkedMapOf(
                            "code" to ERROR_SESSION_NOT_FOUND,
                            "message" to message
                        )
                    )
                )
            }
            is InvalidTrackingDataException -> {
                val message = sanitizeErrorMessage(
                    error.message,
                    "Invalid sample query parameters."
                )
                BridgedCallOutcome.Reject(
                    code = ERROR_INVALID_SAMPLES_REQUEST,
                    message = message,
                    data = linkedMapOf(
                        "error" to linkedMapOf(
                            "code" to ERROR_INVALID_SAMPLES_REQUEST,
                            "message" to message
                        )
                    )
                )
            }
            is TrackingStorageException -> {
                val message = sanitizeErrorMessage(
                    error.message,
                    defaultMessageForErrorCode(ERROR_PERSISTENCE_FAILURE)
                )
                BridgedCallOutcome.Reject(
                    code = ERROR_PERSISTENCE_FAILURE,
                    message = message,
                    data = linkedMapOf(
                        "error" to linkedMapOf(
                            "code" to ERROR_PERSISTENCE_FAILURE,
                            "message" to message
                        )
                    )
                )
            }
            else -> {
                val message = sanitizeErrorMessage(
                    error.message,
                    defaultMessageForErrorCode(ERROR_PERSISTENCE_FAILURE)
                )
                BridgedCallOutcome.Reject(
                    code = ERROR_PERSISTENCE_FAILURE,
                    message = message,
                    data = linkedMapOf(
                        "error" to linkedMapOf(
                            "code" to ERROR_PERSISTENCE_FAILURE,
                            "message" to message
                        )
                    )
                )
            }
        }
    }

    fun parseGetSessionsRequest(options: Map<String, Any?>?): GetSessionsRequestParseResult {
        if (options == null || !hasNonNullValue(options, "statuses")) {
            return GetSessionsRequestParseResult.Valid(GetSessionsRequest(statuses = null))
        }
        val rawStatuses = options["statuses"] as? List<*>
            ?: return GetSessionsRequestParseResult.Invalid(
                code = ERROR_INVALID_SESSIONS_REQUEST,
                message = "getSessions option 'statuses' must be an array of session status strings."
            )

        val parsedStatuses = ArrayList<TrackingSessionStatus>(rawStatuses.size)
        for (item in rawStatuses) {
            val rawWire = (item as? String)?.trim()
                ?: return GetSessionsRequestParseResult.Invalid(
                    code = ERROR_INVALID_SESSIONS_REQUEST,
                    message = "getSessions option 'statuses' entries must be valid session status strings."
                )
            val status = try {
                TrackingSessionStatus.fromWireValue(rawWire)
            } catch (_: IllegalArgumentException) {
                return GetSessionsRequestParseResult.Invalid(
                    code = ERROR_INVALID_SESSIONS_REQUEST,
                    message = "Unsupported session status filter '$rawWire'. Allowed: recording, finalizing, completed, interrupted."
                )
            }
            if (!parsedStatuses.contains(status)) {
                parsedStatuses.add(status)
            }
        }

        return GetSessionsRequestParseResult.Valid(GetSessionsRequest(statuses = parsedStatuses))
    }

    fun serializeSession(
        session: TrackingSession,
        isActiveInService: Boolean
    ): Map<String, Any?> {
        return linkedMapOf(
            "sessionId" to session.id,
            "name" to session.name,
            "status" to session.status.wireValue,
            "source" to session.source.wireValue,
            "providerKind" to session.providerKind,
            "createdAt" to session.createdAt,
            "startedAt" to session.startedAt,
            "endedAt" to session.endedAt,
            "durationMs" to session.durationMs,
            "checkpointCaptureAt" to session.checkpointCaptureAt,
            "updatedAt" to session.updatedAt,
            "sampleCount" to session.sampleCount,
            "sampleRevision" to session.sampleRevision,
            "isActiveInService" to isActiveInService
        )
    }

    fun serializeSessionsResponse(
        sessions: List<TrackingSession>,
        currentState: TrackingServiceSnapshotState
    ): Map<String, Any?> {
        val serializedSessions = sessions.map { session ->
            serializeSession(
                session = session,
                isActiveInService = TrackingLifecycleCoordinator.isSessionOwnedByActiveService(
                    state = currentState,
                    sessionId = session.id
                )
            )
        }
        return linkedMapOf(
            "count" to serializedSessions.size,
            "sessions" to serializedSessions,
            "state" to serializeTrackingState(currentState)
        )
    }

    fun serializeReconciliationResult(
        result: OrphanReconciliationResult,
        currentState: TrackingServiceSnapshotState
    ): Map<String, Any?> {
        val serializedSessions = result.reconciledSessions.map { session ->
            serializeSession(
                session = session,
                isActiveInService = TrackingLifecycleCoordinator.isSessionOwnedByActiveService(
                    state = currentState,
                    sessionId = session.id
                )
            )
        }
        return linkedMapOf(
            "reconciledCount" to result.reconciledCount,
            "reconciledSessionIds" to result.reconciledSessionIds,
            "reconciledSessions" to serializedSessions,
            "activeSessionId" to result.activeSessionId,
            "state" to serializeTrackingState(currentState)
        )
    }

    fun mapGetSessionsFailure(error: Throwable): BridgedCallOutcome.Reject {
        return when (error) {
            is InvalidTrackingDataException -> {
                val message = sanitizeErrorMessage(
                    error.message,
                    "Invalid session discovery query parameters."
                )
                BridgedCallOutcome.Reject(
                    code = ERROR_INVALID_SESSIONS_REQUEST,
                    message = message,
                    data = linkedMapOf(
                        "error" to linkedMapOf(
                            "code" to ERROR_INVALID_SESSIONS_REQUEST,
                            "message" to message
                        )
                    )
                )
            }
            else -> mapPersistenceFailure(error)
        }
    }

    fun mapReconcileFailure(error: Throwable): BridgedCallOutcome.Reject {
        return mapPersistenceFailure(error)
    }

    private fun mapPersistenceFailure(error: Throwable): BridgedCallOutcome.Reject {
        val message = sanitizeErrorMessage(
            error.message,
            defaultMessageForErrorCode(ERROR_PERSISTENCE_FAILURE)
        )
        return BridgedCallOutcome.Reject(
            code = ERROR_PERSISTENCE_FAILURE,
            message = message,
            data = linkedMapOf(
                "error" to linkedMapOf(
                    "code" to ERROR_PERSISTENCE_FAILURE,
                    "message" to message
                )
            )
        )
    }

    fun mapStartOutcome(
        outcome: ServiceStartOutcome,
        requestedSessionId: String,
        currentState: TrackingServiceSnapshotState
    ): BridgedCallOutcome {
        val serializedState = serializeTrackingState(currentState)
        return when (outcome) {
            is ServiceStartOutcome.Dispatched -> {
                val isConfirmedStarted = isSessionActiveInState(
                    state = currentState,
                    sessionId = outcome.request.sessionId
                )
                BridgedCallOutcome.Resolve(
                    linkedMapOf(
                        "dispatched" to true,
                        "started" to isConfirmedStarted,
                        "alreadyActive" to false,
                        "outcome" to "dispatched",
                        "sessionId" to outcome.request.sessionId,
                        "sessionName" to outcome.request.sessionName,
                        "state" to serializedState
                    )
                )
            }
            is ServiceStartOutcome.AlreadyActive -> {
                if (outcome.activeSessionId == requestedSessionId) {
                    if (isSessionActiveInState(currentState, outcome.activeSessionId)) {
                        BridgedCallOutcome.Resolve(
                            linkedMapOf(
                                "dispatched" to false,
                                "started" to true,
                                "alreadyActive" to true,
                                "outcome" to "already_active",
                                "sessionId" to outcome.activeSessionId,
                                "activeSessionId" to outcome.activeSessionId,
                                "state" to serializedState
                            )
                        )
                    } else if (
                        isAnySessionActiveInState(currentState) &&
                        currentState.activeSessionId != requestedSessionId
                    ) {
                        val conflictingId = currentState.activeSessionId!!
                        val message = "Tracking session '$conflictingId' is already active."
                        BridgedCallOutcome.Reject(
                            code = ERROR_SESSION_CONFLICT,
                            message = message,
                            data = linkedMapOf(
                                "outcome" to "session_conflict",
                                "activeSessionId" to conflictingId,
                                "requestedSessionId" to requestedSessionId,
                                "error" to linkedMapOf(
                                    "code" to ERROR_SESSION_CONFLICT,
                                    "message" to message
                                ),
                                "state" to serializedState
                            )
                        )
                    } else {
                        BridgedCallOutcome.Resolve(
                            linkedMapOf(
                                "dispatched" to false,
                                "started" to false,
                                "alreadyActive" to false,
                                "outcome" to "not_active",
                                "sessionId" to requestedSessionId,
                                "activeSessionId" to currentState.activeSessionId,
                                "state" to serializedState
                            )
                        )
                    }
                } else {
                    val conflictingId = if (
                        isAnySessionActiveInState(currentState) &&
                        currentState.activeSessionId != null
                    ) {
                        currentState.activeSessionId!!
                    } else {
                        outcome.activeSessionId
                    }
                    val message = "Tracking session '$conflictingId' is already active."
                    BridgedCallOutcome.Reject(
                        code = ERROR_SESSION_CONFLICT,
                        message = message,
                        data = linkedMapOf(
                            "outcome" to "session_conflict",
                            "activeSessionId" to conflictingId,
                            "requestedSessionId" to requestedSessionId,
                            "error" to linkedMapOf(
                                "code" to ERROR_SESSION_CONFLICT,
                                "message" to message
                            ),
                            "state" to serializedState
                        )
                    )
                }
            }
            is ServiceStartOutcome.PermissionMissing -> {
                val serializedError = serializeTrackingError(outcome.error)
                BridgedCallOutcome.Reject(
                    code = ERROR_PERMISSION_MISSING,
                    message = serializedError["message"] as String,
                    data = linkedMapOf(
                        "outcome" to "permission_missing",
                        "error" to serializedError,
                        "state" to serializedState
                    )
                )
            }
            is ServiceStartOutcome.BackgroundStartRestricted -> {
                val serializedError = serializeTrackingError(outcome.error)
                BridgedCallOutcome.Reject(
                    code = ERROR_FOREGROUND_START_NOT_ALLOWED,
                    message = serializedError["message"] as String,
                    data = linkedMapOf(
                        "outcome" to "background_start_restricted",
                        "error" to serializedError,
                        "state" to serializedState
                    )
                )
            }
            is ServiceStartOutcome.InvalidRequest -> {
                val serializedError = serializeTrackingError(outcome.error)
                BridgedCallOutcome.Reject(
                    code = ERROR_INVALID_START_REQUEST,
                    message = serializedError["message"] as String,
                    data = linkedMapOf(
                        "outcome" to "invalid_request",
                        "error" to serializedError,
                        "state" to serializedState
                    )
                )
            }
            is ServiceStartOutcome.Failed -> {
                val serializedError = serializeTrackingError(outcome.error)
                val code = serializedError["code"] as String
                BridgedCallOutcome.Reject(
                    code = code,
                    message = serializedError["message"] as String,
                    data = linkedMapOf(
                        "outcome" to "failed",
                        "error" to serializedError,
                        "state" to serializedState
                    )
                )
            }
        }
    }

    fun mapStopOutcome(
        outcome: ServiceStopOutcome,
        currentState: TrackingServiceSnapshotState
    ): BridgedCallOutcome {
        val serializedState = serializeTrackingState(currentState)
        return when (outcome) {
            is ServiceStopOutcome.Dispatched -> BridgedCallOutcome.Resolve(
                linkedMapOf(
                    "stopped" to true,
                    "outcome" to "dispatched",
                    "state" to serializedState
                )
            )
            is ServiceStopOutcome.ServiceNotRunning -> BridgedCallOutcome.Resolve(
                linkedMapOf(
                    "stopped" to false,
                    "outcome" to "service_not_running",
                    "state" to serializedState
                )
            )
            is ServiceStopOutcome.Failed -> {
                val serializedError = serializeTrackingError(outcome.error)
                val code = serializedError["code"] as? String ?: ERROR_SERVICE_STOP_FAILED
                BridgedCallOutcome.Reject(
                    code = code,
                    message = serializedError["message"] as String,
                    data = linkedMapOf(
                        "outcome" to "failed",
                        "error" to serializedError,
                        "state" to serializedState
                    )
                )
            }
        }
    }

    fun serializeTrackingState(snapshot: TrackingServiceSnapshotState): Map<String, Any?> {
        return linkedMapOf(
            "phase" to serializePhase(snapshot.phase),
            "activeSessionId" to snapshot.activeSessionId,
            "sampleCount" to snapshot.sampleCount,
            "lastSampleTimestampMs" to snapshot.lastSampleTimestampMs,
            "isLocationAvailable" to snapshot.isLocationAvailable,
            "lastError" to snapshot.lastError?.let(::serializeTrackingError)
        )
    }

    fun serializePhase(phase: TrackingServicePhase): String {
        return when (phase) {
            TrackingServicePhase.IDLE -> "idle"
            TrackingServicePhase.STARTING -> "starting"
            TrackingServicePhase.RECORDING -> "recording"
            TrackingServicePhase.STOPPING -> "stopping"
            TrackingServicePhase.ERROR -> "error"
        }
    }

    fun serializeTrackingError(error: TrackingServiceError): Map<String, Any?> {
        val code = when (error) {
            is TrackingServiceError.PermissionMissing -> ERROR_PERMISSION_MISSING
            is TrackingServiceError.ForegroundStartNotAllowed -> ERROR_FOREGROUND_START_NOT_ALLOWED
            is TrackingServiceError.InvalidStartRequest -> ERROR_INVALID_START_REQUEST
            is TrackingServiceError.SessionConflict -> ERROR_SESSION_CONFLICT
            is TrackingServiceError.LocationEngineFailure -> ERROR_LOCATION_ENGINE_FAILURE
            is TrackingServiceError.PersistenceFailure -> ERROR_PERSISTENCE_FAILURE
        }
        return linkedMapOf(
            "code" to code,
            "message" to sanitizeErrorMessage(error.message, defaultMessageForErrorCode(code))
        )
    }

    fun serializeErrorEvent(error: TrackingServiceError, snapshot: TrackingServiceSnapshotState): Map<String, Any?> {
        val serialized = LinkedHashMap<String, Any?>(serializeTrackingError(error))
        serialized["phase"] = serializePhase(snapshot.phase)
        serialized["activeSessionId"] = snapshot.activeSessionId
        return serialized
    }

    private fun isSessionActiveInState(
        state: TrackingServiceSnapshotState,
        sessionId: String
    ): Boolean {
        return isAnySessionActiveInState(state) && state.activeSessionId == sessionId
    }

    private fun isAnySessionActiveInState(state: TrackingServiceSnapshotState): Boolean {
        return (state.phase == TrackingServicePhase.STARTING ||
            state.phase == TrackingServicePhase.RECORDING) &&
            state.activeSessionId != null
    }

    private fun defaultMessageForErrorCode(code: String): String {
        return when (code) {
            ERROR_PERMISSION_MISSING -> "Location permission is required for tracking."
            ERROR_FOREGROUND_START_NOT_ALLOWED -> "Foreground location service start is restricted by Android policy."
            ERROR_INVALID_START_REQUEST -> "Invalid tracking start request."
            ERROR_SESSION_CONFLICT -> "Another tracking session is already active."
            ERROR_LOCATION_ENGINE_FAILURE -> "Native location engine error occurred."
            ERROR_PERSISTENCE_FAILURE -> "Failed to persist tracking data."
            else -> "Tracking operation failed."
        }
    }

    private fun sanitizeErrorMessage(raw: String?, fallback: String): String {
        val singleLine = raw
            ?.lineSequence()
            ?.firstOrNull()
            ?.trim()
            ?.takeIf { it.isNotEmpty() }
            ?: return fallback
        return singleLine.take(280)
    }

    private fun hasNonNullValue(map: Map<String, Any?>, key: String): Boolean {
        return map.containsKey(key) && map[key] != null
    }

    private fun parseStrictLong(value: Any?, @Suppress("UNUSED_PARAMETER") fieldName: String): Long? {
        return when (value) {
            is Byte -> value.toLong()
            is Short -> value.toLong()
            is Int -> value.toLong()
            is Long -> value
            is Float -> parseFiniteIntegralLong(value.toDouble())
            is Double -> parseFiniteIntegralLong(value)
            else -> null
        }
    }

    private fun parseFiniteIntegralLong(number: Double): Long? {
        if (!number.isFinite()) return null
        if (floor(number) != number) return null
        if (number < Long.MIN_VALUE.toDouble() || number > Long.MAX_VALUE.toDouble()) return null
        return number.toLong()
    }

    private fun parseStrictFloat(value: Any?): Float? {
        val asDouble = when (value) {
            is Byte -> value.toDouble()
            is Short -> value.toDouble()
            is Int -> value.toDouble()
            is Long -> value.toDouble()
            is Float -> value.toDouble()
            is Double -> value
            else -> return null
        }
        if (!asDouble.isFinite()) return null
        val asFloat = asDouble.toFloat()
        return if (asFloat.isFinite()) asFloat else null
    }

    private fun parsePriority(value: Any?): Int? {
        return when (value) {
            is String -> when (value.trim().lowercase()) {
                "highaccuracy", "high_accuracy", "high-accuracy", "priority_high_accuracy" ->
                    Priority.PRIORITY_HIGH_ACCURACY
                "balancedpower", "balanced_power", "balanced-power", "balanced", "priority_balanced_power_accuracy" ->
                    Priority.PRIORITY_BALANCED_POWER_ACCURACY
                "lowpower", "low_power", "low-power", "priority_low_power" ->
                    Priority.PRIORITY_LOW_POWER
                "passive", "priority_passive" ->
                    Priority.PRIORITY_PASSIVE
                else -> null
            }
            is Number -> {
                val asInt = parseStrictLong(value, "priority")?.let {
                    if (it in Int.MIN_VALUE.toLong()..Int.MAX_VALUE.toLong()) it.toInt() else null
                } ?: return null
                if (asInt in LocationEngineConfig.SUPPORTED_PRIORITIES) asInt else null
            }
            else -> null
        }
    }
}
