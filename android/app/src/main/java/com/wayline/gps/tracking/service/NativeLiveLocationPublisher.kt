package com.wayline.gps.tracking.service

import android.os.SystemClock
import android.util.Log
import com.wayline.gps.tracking.location.LocationAvailabilityStatus
import com.wayline.gps.tracking.location.LocationEngineError
import com.wayline.gps.tracking.location.LocationEngineListener
import com.wayline.gps.tracking.location.NativeLocationMeasurement
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

internal data class LiveSharePayload(
    val latitude: Double,
    val longitude: Double,
    val accuracyMeters: Double?,
    val headingDegrees: Double?,
    val speedMps: Double?,
    val capturedAtIso: String
)

internal data class LiveLocationPublishOutcome(
    val httpStatus: Int,
    val errorCode: String? = null,
    val errorMessage: String? = null,
    val failureKind: String? = null
) {
    val isSuccess: Boolean get() = httpStatus in 200..299
    val isUnauthorized: Boolean get() = httpStatus == 401
    val isTransient: Boolean
        get() = httpStatus == 0 || httpStatus == 408 || httpStatus == 429 || httpStatus >= 500
}

internal sealed class TokenRefreshOutcome {
    data class Success(
        val accessToken: String,
        val refreshToken: String
    ) : TokenRefreshOutcome()

    data class InvalidGrant(
        val httpStatus: Int,
        val errorMessage: String? = null
    ) : TokenRefreshOutcome()

    data class TransientError(
        val httpStatus: Int,
        val errorMessage: String? = null
    ) : TokenRefreshOutcome()
}

internal interface LiveLocationTransport {
    fun publishChatLocation(
        supabaseUrl: String,
        publishableKey: String,
        accessToken: String,
        sessionId: String,
        payload: LiveSharePayload
    ): LiveLocationPublishOutcome

    fun publishFamilyLocation(
        supabaseUrl: String,
        publishableKey: String,
        accessToken: String,
        payload: LiveSharePayload
    ): LiveLocationPublishOutcome

    fun publishGroupRideLocation(
        supabaseUrl: String,
        publishableKey: String,
        accessToken: String,
        rideId: String,
        payload: LiveSharePayload
    ): LiveLocationPublishOutcome = LiveLocationPublishOutcome(
        httpStatus = 0,
        errorMessage = "Group Ride location publishing not implemented."
    )

    fun refreshSessionTokens(
        supabaseUrl: String,
        publishableKey: String,
        refreshToken: String
    ): TokenRefreshOutcome
}

internal class HttpUrlConnectionLiveLocationTransport : LiveLocationTransport {
    override fun publishChatLocation(
        supabaseUrl: String,
        publishableKey: String,
        accessToken: String,
        sessionId: String,
        payload: LiveSharePayload
    ): LiveLocationPublishOutcome {
        val body = JSONObject()
            .put("session_id", sessionId)
            .put("latitude", payload.latitude)
            .put("longitude", payload.longitude)
            .put("accuracy_m", payload.accuracyMeters?.takeIf { it.isFinite() } ?: JSONObject.NULL)
            .put("heading", payload.headingDegrees?.takeIf { it.isFinite() } ?: JSONObject.NULL)
            .put("speed", payload.speedMps?.takeIf { it.isFinite() } ?: JSONObject.NULL)
            .put("captured_at", payload.capturedAtIso)
        return postRpc(
            endpoint = "${supabaseUrl.trimEnd('/')}/rest/v1/rpc/publish_live_location",
            publishableKey = publishableKey,
            accessToken = accessToken,
            bodyJson = body.toString()
        )
    }

    override fun publishFamilyLocation(
        supabaseUrl: String,
        publishableKey: String,
        accessToken: String,
        payload: LiveSharePayload
    ): LiveLocationPublishOutcome {
        val body = JSONObject()
            .put("latitude", payload.latitude)
            .put("longitude", payload.longitude)
            .put("accuracy_m", payload.accuracyMeters?.takeIf { it.isFinite() } ?: JSONObject.NULL)
            .put("heading", payload.headingDegrees?.takeIf { it.isFinite() } ?: JSONObject.NULL)
            .put("speed", payload.speedMps?.takeIf { it.isFinite() } ?: JSONObject.NULL)
            .put("captured_at", payload.capturedAtIso)
        return postRpc(
            endpoint = "${supabaseUrl.trimEnd('/')}/rest/v1/rpc/publish_family_live_location",
            publishableKey = publishableKey,
            accessToken = accessToken,
            bodyJson = body.toString()
        )
    }

    override fun publishGroupRideLocation(
        supabaseUrl: String,
        publishableKey: String,
        accessToken: String,
        rideId: String,
        payload: LiveSharePayload
    ): LiveLocationPublishOutcome {
        val body = JSONObject()
            .put("p_ride_id", rideId)
            .put("p_latitude", payload.latitude)
            .put("p_longitude", payload.longitude)
            .put("p_accuracy_m", payload.accuracyMeters?.takeIf { it.isFinite() } ?: JSONObject.NULL)
            .put("p_heading", payload.headingDegrees?.takeIf { it.isFinite() } ?: JSONObject.NULL)
            .put("p_speed", payload.speedMps?.takeIf { it.isFinite() } ?: JSONObject.NULL)
            .put("p_captured_at", payload.capturedAtIso)
        return postRpc(
            endpoint = "${supabaseUrl.trimEnd('/')}/rest/v1/rpc/publish_group_ride_location",
            publishableKey = publishableKey,
            accessToken = accessToken,
            bodyJson = body.toString()
        )
    }

    override fun refreshSessionTokens(
        supabaseUrl: String,
        publishableKey: String,
        refreshToken: String
    ): TokenRefreshOutcome {
        val endpoint = "${supabaseUrl.trimEnd('/')}/auth/v1/token?grant_type=refresh_token"
        val body = JSONObject().put("refresh_token", refreshToken)
        var connection: HttpURLConnection? = null
        return try {
            connection = (URL(endpoint).openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                connectTimeout = 10_000
                readTimeout = 10_000
                doOutput = true
                setRequestProperty("Content-Type", "application/json")
                setRequestProperty("apikey", publishableKey)
            }
            connection.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
            val status = connection.responseCode
            val responseText = (if (status in 200..299) connection.inputStream else connection.errorStream)
                ?.bufferedReader()
                ?.use { it.readText() }
                .orEmpty()
            if (status in 200..299) {
                val json = JSONObject(responseText)
                val newAccess = json.optString("access_token").trim()
                val newRefresh = json.optString("refresh_token").trim()
                if (newAccess.isBlank() || newRefresh.isBlank()) {
                    TokenRefreshOutcome.TransientError(status, "Token refresh returned blank credentials.")
                } else {
                    TokenRefreshOutcome.Success(newAccess, newRefresh)
                }
            } else {
                val parsedMessage = parseErrorMessage(responseText)
                if (status in 400..499 && status != 408 && status != 429) {
                    TokenRefreshOutcome.InvalidGrant(status, parsedMessage)
                } else {
                    TokenRefreshOutcome.TransientError(status, parsedMessage)
                }
            }
        } catch (failure: Exception) {
            TokenRefreshOutcome.TransientError(0, failure.message)
        } finally {
            connection?.disconnect()
        }
    }

    private fun parseErrorMessage(responseText: String): String? {
        if (responseText.isBlank()) return null
        return runCatching {
            val json = JSONObject(responseText)
            listOf("msg", "message", "error_description", "error")
                .firstNotNullOfOrNull { key -> json.optString(key).takeIf { it.isNotBlank() } }
        }.getOrNull()
    }

    private fun postRpc(
        endpoint: String,
        publishableKey: String,
        accessToken: String,
        bodyJson: String
    ): LiveLocationPublishOutcome {
        var connection: HttpURLConnection? = null
        return try {
            connection = (URL(endpoint).openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                connectTimeout = 10_000
                readTimeout = 10_000
                doOutput = true
                setRequestProperty("Content-Type", "application/json")
                setRequestProperty("apikey", publishableKey)
                setRequestProperty("Authorization", "Bearer $accessToken")
            }
            connection.outputStream.use { it.write(bodyJson.toByteArray(Charsets.UTF_8)) }
            val status = connection.responseCode
            val responseText = (if (status in 200..299) connection.inputStream else connection.errorStream)
                ?.bufferedReader()
                ?.use { it.readText() }
                .orEmpty()
            if (status in 200..299) {
                LiveLocationPublishOutcome(httpStatus = status)
            } else {
                var parsedCode: String? = null
                var parsedMessage: String? = null
                if (responseText.isNotBlank()) {
                    runCatching {
                        val json = JSONObject(responseText)
                        parsedCode = json.optString("code").takeIf { it.isNotBlank() }
                        parsedMessage = json.optString("message").takeIf { it.isNotBlank() }
                    }
                }
                LiveLocationPublishOutcome(
                    httpStatus = status,
                    errorCode = parsedCode,
                    errorMessage = parsedMessage
                )
            }
        } catch (failure: Exception) {
            LiveLocationPublishOutcome(
                httpStatus = 0,
                errorMessage = failure.message,
                failureKind = failure.javaClass.simpleName
            )
        } finally {
            connection?.disconnect()
        }
    }
}

/**
 * Unified foreground-service publisher receiving measurements from the single [FusedLocationEngine]
 * and dispatching validated updates independently to active Chat (`publish_live_location`) and
 * Family (`publish_family_live_location`) targets.
 *
 * Only retains the latest validated GPS fix (no stale backlog), prevents multi-target starvation,
 * enforces monotonic timestamps and accuracy caps, serializes 401 refresh-token rotation across
 * targets, and emits real publishing/GPS stage snapshots.
 */
internal class NativeLiveLocationPublisher(
    supabaseUrl: String,
    publishableKey: String,
    accessToken: String,
    refreshToken: String,
    initialChatSessionIds: Set<String> = emptySet(),
    initialFamilyEnabled: Boolean = false,
    initialGroupRideIds: Set<String> = emptySet(),
    private val scope: CoroutineScope,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val clockMs: () -> Long = { System.currentTimeMillis() },
    private val elapsedNanosClock: () -> Long = { SystemClock.elapsedRealtimeNanos() },
    private val transport: LiveLocationTransport = HttpUrlConnectionLiveLocationTransport(),
    private val logger: (String, Throwable?) -> Unit = { message, error ->
        if (error != null) Log.w(TAG, message, error) else Log.w(TAG, message)
    },
    private val onStatusChanged: (LiveShareStatusSnapshot) -> Unit = { snapshot ->
        NativeLiveShareStatusRegistry.update { snapshot }
    },
    private val onTokensRotated: (String, String) -> Unit = { _, _ -> },
    private val onChatSessionRevoked: (String) -> Unit = {},
    private val onFamilyAuthorizationRevoked: () -> Unit = {},
    private val onGroupRideRevoked: (String) -> Unit = {},
    private val onSessionAuthRevoked: () -> Unit = {},
    private val settingsInspector: () -> Boolean = { true },
    private val permissionChecker: () -> Boolean = { true },
    private val precisionProvider: () -> String = { LiveShareStatusSnapshot.PRECISION_FINE }
) : LocationEngineListener, AutoCloseable {

    private val lock = Any()
    private val publishMutex = Mutex()
    private val refreshMutex = Mutex()

    private var supabaseUrlValue = supabaseUrl.trim()
    private var publishableKeyValue = publishableKey.trim()
    private var accessTokenValue = accessToken.trim()
    private var refreshTokenValue = refreshToken.trim()

    private var chatSessionIdsValue: Set<String> = initialChatSessionIds.map(String::trim).filter(String::isNotEmpty).toSet()
    private var familyEnabledValue: Boolean = initialFamilyEnabled
    private var groupRideIdsValue: Set<String> = initialGroupRideIds.map(String::trim).filter(String::isNotEmpty).toSet()

    private val chatTrackers = LinkedHashMap<String, LiveLocationSampleValidator.TargetPublishTracker>()
    private val groupRideTrackers = LinkedHashMap<String, LiveLocationSampleValidator.TargetPublishTracker>()
    private val familyTracker = LiveLocationSampleValidator.TargetPublishTracker()
    private val kinematicFilter = LiveLocationKinematicFilter()
    private val revokedChatSessionIds = HashSet<String>()
    private val revokedGroupRideIds = HashSet<String>()
    private val failedChatSessionErrors = HashMap<String, String>()
    private val retryingChatSessionIds = HashSet<String>()
    private var familyRevoked: Boolean = false
    private var familyRetryingValue: Boolean = false
    private var authRevoked: Boolean = false

    private var latestValidatedSample: LiveLocationSampleValidator.ValidatedLiveSample? = null
    private var latestFixSequence: Long = 0L
    private var targetVersion: Long = 0L

    private var locationServicesEnabled: Boolean = settingsInspector()
    private var locationPrecision: String = precisionProvider()
    private var chatStoppedByUserValue: Boolean = false
    private var chatStoppedSessionIdsValue: List<String> = emptyList()

    private var gpsStage: String = when {
        !permissionChecker() -> LiveShareStatusSnapshot.GPS_STAGE_PERMISSION_DENIED
        chatSessionIdsValue.isEmpty() && !familyEnabledValue && groupRideIdsValue.isEmpty() -> LiveShareStatusSnapshot.GPS_STAGE_IDLE
        !locationServicesEnabled -> LiveShareStatusSnapshot.GPS_STAGE_LOCATION_SERVICES_DISABLED
        else -> LiveShareStatusSnapshot.GPS_STAGE_ACQUIRING
    }
    private var gpsError: String? = when (gpsStage) {
        LiveShareStatusSnapshot.GPS_STAGE_PERMISSION_DENIED ->
            "Location permission is required for background sharing."
        LiveShareStatusSnapshot.GPS_STAGE_LOCATION_SERVICES_DISABLED ->
            "Device location services are turned off. Enable Location in system settings."
        else -> null
    }
    private var locationAvailable: Boolean =
        gpsStage != LiveShareStatusSnapshot.GPS_STAGE_PERMISSION_DENIED &&
            gpsStage != LiveShareStatusSnapshot.GPS_STAGE_LOCATION_SERVICES_DISABLED

    private var chatPublishStage: String = if (chatSessionIdsValue.isNotEmpty()) {
        LiveShareStatusSnapshot.PUBLISH_STAGE_WAITING_FOR_GPS
    } else {
        LiveShareStatusSnapshot.PUBLISH_STAGE_IDLE
    }
    private var chatLastPublishedAt: String? = null
    private var chatError: String? = null

    private var familyPublishStage: String = if (familyEnabledValue) {
        LiveShareStatusSnapshot.PUBLISH_STAGE_WAITING_FOR_GPS
    } else {
        LiveShareStatusSnapshot.PUBLISH_STAGE_IDLE
    }
    private var familyLastPublishedAt: String? = null
    private var familyError: String? = null

    private var lastEmittedSnapshot: LiveShareStatusSnapshot? = null
    private var worker: Job? = null
    private var wakeupJob: Job? = null
    @Volatile
    private var closed = false

    init {
        chatSessionIdsValue.forEach { sessionId ->
            chatTrackers[sessionId] = LiveLocationSampleValidator.TargetPublishTracker()
        }
        groupRideIdsValue.forEach { rideId ->
            groupRideTrackers[rideId] = LiveLocationSampleValidator.TargetPublishTracker()
        }
        emitStatusLockedSnapshot()
    }

    fun updateGroupRideTargets(rideIds: Set<String>) {
        val cleanedRides = rideIds.map(String::trim).filter(String::isNotEmpty).toSet()
        synchronized(lock) {
            if (closed) return
            val prevRides = groupRideIdsValue
            groupRideIdsValue = cleanedRides
            groupRideTrackers.keys.retainAll(cleanedRides)
            revokedGroupRideIds.retainAll(cleanedRides)
            for (rideId in cleanedRides) {
                val tracker = groupRideTrackers[rideId]
                if (tracker == null) {
                    groupRideTrackers[rideId] = LiveLocationSampleValidator.TargetPublishTracker()
                } else if (rideId !in prevRides) {
                    revokedGroupRideIds.remove(rideId)
                    tracker.resetTimingForResume()
                }
            }
            if (cleanedRides != prevRides) {
                groupRideTrackers.values.forEach { it.clearBackoff() }
            }
            targetVersion += 1L
            kickWorkerIfNeededLocked()
        }
    }

    fun hasActiveGroupRideTargets(): Boolean = synchronized(lock) {
        groupRideIdsValue.any { it !in revokedGroupRideIds }
    }

    fun updateTargets(
        chatSessionIds: Set<String>,
        familyEnabled: Boolean
    ) {
        val cleanedSessions = chatSessionIds.map(String::trim).filter(String::isNotEmpty).toSet()
        synchronized(lock) {
            if (closed) return
            val prevSessions = chatSessionIdsValue
            val prevFamily = familyEnabledValue
            chatSessionIdsValue = cleanedSessions
            familyEnabledValue = familyEnabled

            chatTrackers.keys.retainAll(cleanedSessions)
            revokedChatSessionIds.retainAll(cleanedSessions)
            failedChatSessionErrors.keys.retainAll(cleanedSessions)
            retryingChatSessionIds.retainAll(cleanedSessions)
            for (sessionId in cleanedSessions) {
                val tracker = chatTrackers[sessionId]
                if (tracker == null) {
                    chatTrackers[sessionId] = LiveLocationSampleValidator.TargetPublishTracker()
                } else if (sessionId !in prevSessions) {
                    revokedChatSessionIds.remove(sessionId)
                    tracker.resetTimingForResume()
                }
            }
            if (cleanedSessions != prevSessions) {
                chatTrackers.values.forEach { it.clearBackoff() }
            }

            if (!prevFamily && familyEnabled) {
                familyRevoked = false
                familyTracker.resetTimingForResume()
            } else if (familyEnabled) {
                familyTracker.clearBackoff()
            } else {
                familyRevoked = false
            }

            locationServicesEnabled = settingsInspector()
            locationPrecision = precisionProvider()

            if (cleanedSessions.isEmpty()) {
                retryingChatSessionIds.clear()
                chatPublishStage = LiveShareStatusSnapshot.PUBLISH_STAGE_IDLE
                chatError = null
            } else if (prevSessions.isEmpty() || chatPublishStage == LiveShareStatusSnapshot.PUBLISH_STAGE_IDLE) {
                chatPublishStage = if (latestValidatedSample != null) {
                    LiveShareStatusSnapshot.PUBLISH_STAGE_PUBLISHING
                } else {
                    LiveShareStatusSnapshot.PUBLISH_STAGE_WAITING_FOR_GPS
                }
                chatError = null
            }

            if (!familyEnabled) {
                familyRetryingValue = false
                familyPublishStage = LiveShareStatusSnapshot.PUBLISH_STAGE_IDLE
                familyError = null
            } else if (!prevFamily || familyPublishStage == LiveShareStatusSnapshot.PUBLISH_STAGE_IDLE) {
                familyPublishStage = if (latestValidatedSample != null) {
                    LiveShareStatusSnapshot.PUBLISH_STAGE_PUBLISHING
                } else {
                    LiveShareStatusSnapshot.PUBLISH_STAGE_WAITING_FOR_GPS
                }
                familyError = null
            }

            if (cleanedSessions.isEmpty() && !familyEnabled && groupRideIdsValue.isEmpty()) {
                gpsStage = LiveShareStatusSnapshot.GPS_STAGE_IDLE
                gpsError = null
                locationAvailable = locationServicesEnabled
            } else if (!permissionChecker()) {
                gpsStage = LiveShareStatusSnapshot.GPS_STAGE_PERMISSION_DENIED
                gpsError = "Location permission is required for background sharing."
                locationAvailable = false
            } else if (!locationServicesEnabled) {
                gpsStage = LiveShareStatusSnapshot.GPS_STAGE_LOCATION_SERVICES_DISABLED
                gpsError = "Device location services are turned off. Enable Location in system settings."
                locationAvailable = false
            } else if (gpsStage == LiveShareStatusSnapshot.GPS_STAGE_IDLE ||
                gpsStage == LiveShareStatusSnapshot.GPS_STAGE_PERMISSION_DENIED ||
                gpsStage == LiveShareStatusSnapshot.GPS_STAGE_LOCATION_SERVICES_DISABLED
            ) {
                gpsError = null
                locationAvailable = true
                gpsStage = if (latestValidatedSample != null) {
                    LiveShareStatusSnapshot.GPS_STAGE_ACTIVE
                } else {
                    LiveShareStatusSnapshot.GPS_STAGE_ACQUIRING
                }
            }

            targetVersion += 1L
            kickWorkerIfNeededLocked()
        }
        emitStatus()
    }

    fun syncEnvironmentState(
        locationServicesEnabled: Boolean = settingsInspector(),
        locationPrecision: String = precisionProvider(),
        chatStoppedByUser: Boolean? = null,
        chatStoppedSessionIds: Set<String>? = null
    ) {
        val permGranted = permissionChecker()
        synchronized(lock) {
            if (closed) return
            this.locationServicesEnabled = locationServicesEnabled
            this.locationPrecision = locationPrecision
            if (chatStoppedByUser != null) {
                this.chatStoppedByUserValue = chatStoppedByUser
            }
            if (chatStoppedSessionIds != null) {
                this.chatStoppedSessionIdsValue = chatStoppedSessionIds.map(String::trim).filter(String::isNotEmpty).sorted()
            }

            val hasTargets = chatSessionIdsValue.isNotEmpty() || familyEnabledValue || groupRideIdsValue.isNotEmpty()
            if (!hasTargets) {
                gpsStage = LiveShareStatusSnapshot.GPS_STAGE_IDLE
                gpsError = null
                locationAvailable = locationServicesEnabled
            } else if (!permGranted) {
                gpsStage = LiveShareStatusSnapshot.GPS_STAGE_PERMISSION_DENIED
                gpsError = "Location permission is required for background sharing."
                locationAvailable = false
            } else if (!locationServicesEnabled) {
                gpsStage = LiveShareStatusSnapshot.GPS_STAGE_LOCATION_SERVICES_DISABLED
                gpsError = "Device location services are turned off. Enable Location in system settings."
                locationAvailable = false
            } else if (gpsStage == LiveShareStatusSnapshot.GPS_STAGE_LOCATION_SERVICES_DISABLED ||
                gpsStage == LiveShareStatusSnapshot.GPS_STAGE_PERMISSION_DENIED
            ) {
                val existing = latestValidatedSample
                val sampleFresh = existing != null &&
                    LiveLocationSampleValidator.isSampleFreshForPublish(existing, clockMs(), elapsedNanosClock())
                gpsError = null
                locationAvailable = true
                gpsStage = if (sampleFresh) {
                    LiveShareStatusSnapshot.GPS_STAGE_ACTIVE
                } else {
                    latestValidatedSample = null
                    LiveShareStatusSnapshot.GPS_STAGE_ACQUIRING
                }
                kickWorkerIfNeededLocked()
            }
        }
        emitStatus()
    }

    fun updateSessions(sessionIds: Set<String>) {
        val currentFamily = synchronized(lock) { familyEnabledValue }
        updateTargets(chatSessionIds = sessionIds, familyEnabled = currentFamily)
    }

    fun currentAccessToken(): String = synchronized(lock) { accessTokenValue }

    fun updateAuth(
        supabaseUrl: String? = null,
        publishableKey: String? = null,
        accessToken: String,
        refreshToken: String
    ) {
        val nextAccess = accessToken.trim()
        val nextRefresh = refreshToken.trim()
        if (nextAccess.isBlank() || nextRefresh.isBlank()) return
        var identityChanged = false
        synchronized(lock) {
            if (closed) return
            when (LiveLocationSampleValidator.evaluateTokenUpdate(accessTokenValue, nextAccess)) {
                LiveLocationSampleValidator.TokenUpdateDecision.REJECT_STALE_OR_INVALID -> return
                LiveLocationSampleValidator.TokenUpdateDecision.ACCEPT_IDENTITY_CHANGED -> {
                    identityChanged = true
                    if (!supabaseUrl.isNullOrBlank()) supabaseUrlValue = supabaseUrl.trim()
                    if (!publishableKey.isNullOrBlank()) publishableKeyValue = publishableKey.trim()
                    accessTokenValue = nextAccess
                    refreshTokenValue = nextRefresh
                    chatSessionIdsValue = emptySet()
                    familyEnabledValue = false
                    groupRideIdsValue = emptySet()
                    chatTrackers.clear()
                    groupRideTrackers.clear()
                    revokedChatSessionIds.clear()
                    revokedGroupRideIds.clear()
                    failedChatSessionErrors.clear()
                    retryingChatSessionIds.clear()
                    familyRevoked = false
                    familyRetryingValue = false
                    authRevoked = false
                    chatStoppedByUserValue = false
                    chatStoppedSessionIdsValue = emptyList()
                    latestValidatedSample = null
                    kinematicFilter.reset()
                    gpsStage = LiveShareStatusSnapshot.GPS_STAGE_IDLE
                    gpsError = null
                    chatPublishStage = LiveShareStatusSnapshot.PUBLISH_STAGE_IDLE
                    chatLastPublishedAt = null
                    chatError = null
                    familyPublishStage = LiveShareStatusSnapshot.PUBLISH_STAGE_IDLE
                    familyLastPublishedAt = null
                    familyError = null
                    targetVersion += 1L
                    wakeupJob?.cancel()
                    wakeupJob = null
                }
                LiveLocationSampleValidator.TokenUpdateDecision.ACCEPT_SAME_IDENTITY -> {
                    val credentialsChanged = nextAccess != accessTokenValue || nextRefresh != refreshTokenValue
                    if (!supabaseUrl.isNullOrBlank()) supabaseUrlValue = supabaseUrl.trim()
                    if (!publishableKey.isNullOrBlank()) publishableKeyValue = publishableKey.trim()
                    accessTokenValue = nextAccess
                    refreshTokenValue = nextRefresh
                    if (credentialsChanged) {
                        // Allow recovery from prior 401/InvalidGrant auth revocation,
                        // but NEVER clear session/family revocations on a same-user token refresh.
                        authRevoked = false
                    }
                    targetVersion += 1L
                    chatTrackers.values.forEach { it.clearBackoff() }
                    groupRideTrackers.values.forEach { it.clearBackoff() }
                    familyTracker.clearBackoff()
                    kickWorkerIfNeededLocked()
                }
            }
        }
        if (identityChanged) {
            emitStatus()
        }
    }

    fun triggerRetry() {
        synchronized(lock) {
            if (closed || authRevoked) return
            targetVersion += 1L
            chatTrackers.values.forEach { it.clearBackoff() }
            groupRideTrackers.values.forEach { it.clearBackoff() }
            familyTracker.clearBackoff()
            kickWorkerIfNeededLocked()
        }
    }

    fun currentStatus(): LiveShareStatusSnapshot = synchronized(lock) {
        buildStatusLocked()
    }

    override fun onLocationMeasurement(measurement: NativeLocationMeasurement) {
        if (closed) return
        val nowWall = clockMs()
        val nowElapsed = elapsedNanosClock()
        when (val validation = LiveLocationSampleValidator.validateMeasurement(measurement, nowWall, nowElapsed)) {
            is LiveLocationSampleValidator.ValidationResult.Invalid -> {
                val settingsEnabled = settingsInspector()
                val precision = precisionProvider()
                synchronized(lock) {
                    if (closed) return
                    locationServicesEnabled = settingsEnabled
                    locationPrecision = precision
                    locationAvailable = false
                    gpsStage = if (!settingsEnabled) {
                        LiveShareStatusSnapshot.GPS_STAGE_LOCATION_SERVICES_DISABLED
                    } else {
                        LiveShareStatusSnapshot.GPS_STAGE_SIGNAL_UNAVAILABLE
                    }
                    gpsError = if (!settingsEnabled) {
                        "Device location services are turned off. Enable Location in system settings."
                    } else {
                        validation.message
                    }
                }
                emitStatus()
                return
            }

            is LiveLocationSampleValidator.ValidationResult.Valid -> {
                val filteredSample = when (val filterDecision = kinematicFilter.evaluate(validation.sample)) {
                    is LiveLocationKinematicFilter.FilterDecision.Accept -> filterDecision.sample
                    is LiveLocationKinematicFilter.FilterDecision.Reject -> {
                        if (filterDecision.reason != LiveLocationKinematicFilter.RejectReason.DUPLICATE_OR_OUT_OF_ORDER) {
                            logger("Filtered live GPS sample (${filterDecision.reason}): ${filterDecision.message}", null)
                        }
                        return
                    }
                }
                val precision = precisionProvider()
                synchronized(lock) {
                    if (closed) return
                    latestValidatedSample = filteredSample
                    latestFixSequence += 1L
                    gpsStage = LiveShareStatusSnapshot.GPS_STAGE_ACTIVE
                    gpsError = null
                    locationAvailable = true
                    locationServicesEnabled = true
                    locationPrecision = precision
                    if (chatSessionIdsValue.isNotEmpty() && chatPublishStage == LiveShareStatusSnapshot.PUBLISH_STAGE_WAITING_FOR_GPS) {
                        chatPublishStage = LiveShareStatusSnapshot.PUBLISH_STAGE_PUBLISHING
                    }
                    if (familyEnabledValue && familyPublishStage == LiveShareStatusSnapshot.PUBLISH_STAGE_WAITING_FOR_GPS) {
                        familyPublishStage = LiveShareStatusSnapshot.PUBLISH_STAGE_PUBLISHING
                    }
                    kickWorkerIfNeededLocked()
                }
                emitStatus()
            }
        }
    }

    override fun onAvailabilityChanged(status: LocationAvailabilityStatus) {
        val currentSettingsEnabled = settingsInspector()
        val currentPrecision = precisionProvider()
        synchronized(lock) {
            if (closed) return
            locationServicesEnabled = currentSettingsEnabled
            locationPrecision = currentPrecision
            locationAvailable = status.isLocationAvailable && currentSettingsEnabled
            if (gpsStage == LiveShareStatusSnapshot.GPS_STAGE_PERMISSION_DENIED) {
                // Stay in permission_denied until OS permission is restored.
            } else if (!currentSettingsEnabled) {
                gpsStage = LiveShareStatusSnapshot.GPS_STAGE_LOCATION_SERVICES_DISABLED
                gpsError = "Device location services are turned off. Enable Location in system settings."
            } else if (!status.isLocationAvailable) {
                gpsStage = LiveShareStatusSnapshot.GPS_STAGE_SIGNAL_UNAVAILABLE
                if (gpsError == null || gpsError?.contains("location services", ignoreCase = true) == true) {
                    gpsError = "Waiting for GPS signal."
                }
            } else if (
                gpsStage == LiveShareStatusSnapshot.GPS_STAGE_LOCATION_SERVICES_DISABLED ||
                gpsStage == LiveShareStatusSnapshot.GPS_STAGE_SIGNAL_UNAVAILABLE ||
                gpsStage == LiveShareStatusSnapshot.GPS_STAGE_ACQUIRING
            ) {
                val existing = latestValidatedSample
                val sampleFresh = existing != null &&
                    LiveLocationSampleValidator.isSampleFreshForPublish(existing, clockMs(), elapsedNanosClock())
                gpsError = null
                gpsStage = when {
                    chatSessionIdsValue.isEmpty() && !familyEnabledValue && groupRideIdsValue.isEmpty() -> LiveShareStatusSnapshot.GPS_STAGE_IDLE
                    sampleFresh -> LiveShareStatusSnapshot.GPS_STAGE_ACTIVE
                    else -> {
                        latestValidatedSample = null
                        LiveShareStatusSnapshot.GPS_STAGE_ACQUIRING
                    }
                }
                kickWorkerIfNeededLocked()
            }
        }
        emitStatus()
    }

    override fun onError(error: LocationEngineError) {
        logger("Fused location observer error: ${error.message}", error.cause)
        val currentSettingsEnabled = settingsInspector()
        val currentPrecision = precisionProvider()
        synchronized(lock) {
            if (closed) return
            locationPrecision = currentPrecision
            when (error) {
                is LocationEngineError.PermissionDenied -> {
                    locationAvailable = false
                    locationServicesEnabled = currentSettingsEnabled
                    gpsStage = LiveShareStatusSnapshot.GPS_STAGE_PERMISSION_DENIED
                    gpsError = error.message
                }
                is LocationEngineError.LocationServicesDisabled -> {
                    locationAvailable = false
                    locationServicesEnabled = false
                    gpsStage = LiveShareStatusSnapshot.GPS_STAGE_LOCATION_SERVICES_DISABLED
                    gpsError = error.message
                }
                else -> {
                    locationAvailable = false
                    locationServicesEnabled = currentSettingsEnabled
                    gpsStage = if (!currentSettingsEnabled) {
                        LiveShareStatusSnapshot.GPS_STAGE_LOCATION_SERVICES_DISABLED
                    } else {
                        LiveShareStatusSnapshot.GPS_STAGE_SIGNAL_UNAVAILABLE
                    }
                    gpsError = error.message
                }
            }
        }
        emitStatus()
    }

    private fun kickWorkerIfNeededLocked() {
        if (closed || authRevoked) return
        val hasSample = latestValidatedSample != null
        val hasTargets = chatSessionIdsValue.any { it !in revokedChatSessionIds } ||
            (familyEnabledValue && !familyRevoked) ||
            groupRideIdsValue.any { it !in revokedGroupRideIds }
        if (!hasSample || !hasTargets) return
        wakeupJob?.cancel()
        wakeupJob = null
        if (worker?.isActive == true) return
        worker = scope.launch(ioDispatcher) { drainLatestFixes() }
    }

    private fun dropExpiredSampleIfMatching(sample: LiveLocationSampleValidator.ValidatedLiveSample): Boolean {
        synchronized(lock) {
            if (closed || latestValidatedSample !== sample) {
                return false
            }
            latestValidatedSample = null
            locationAvailable = false
            retryingChatSessionIds.clear()
            familyRetryingValue = false
            gpsStage = LiveShareStatusSnapshot.GPS_STAGE_SIGNAL_UNAVAILABLE
            gpsError = "GPS signal lost. Waiting for a fresh location."
            if (chatSessionIdsValue.isNotEmpty()) {
                chatPublishStage = LiveShareStatusSnapshot.PUBLISH_STAGE_WAITING_FOR_GPS
            }
            if (familyEnabledValue) {
                familyPublishStage = LiveShareStatusSnapshot.PUBLISH_STAGE_WAITING_FOR_GPS
            }
            return true
        }
    }

    private suspend fun drainLatestFixes() {
        var earliestWakeupMs: Long = Long.MAX_VALUE
        var processedSequence = -1L
        var processedTargetVersion = -1L
        try {
            publishMutex.withLock {
                while (!closed && !authRevoked) {
                    val snapshot = synchronized(lock) {
                        DrainInput(
                            sequence = latestFixSequence,
                            targetVersion = targetVersion,
                            sample = latestValidatedSample,
                            chatSessions = chatSessionIdsValue.filter { it !in revokedChatSessionIds },
                            familyEnabled = familyEnabledValue && !familyRevoked,
                            groupRideIds = groupRideIdsValue.filter { it !in revokedGroupRideIds }
                        )
                    }
                    if (snapshot.sample == null || (snapshot.chatSessions.isEmpty() && !snapshot.familyEnabled && snapshot.groupRideIds.isEmpty())) {
                        break
                    }
                    if (snapshot.sequence == processedSequence && snapshot.targetVersion == processedTargetVersion) {
                        break
                    }
                    processedSequence = snapshot.sequence
                    processedTargetVersion = snapshot.targetVersion

                    earliestWakeupMs = Long.MAX_VALUE
                    var sampleExpiredDuringPass = false

                    for (sessionId in snapshot.chatSessions) {
                        if (closed || authRevoked) break
                        val stillEnabled = synchronized(lock) {
                            !closed && !authRevoked && sessionId in chatSessionIdsValue && sessionId !in revokedChatSessionIds
                        }
                        if (!stillEnabled) continue

                        // Pick the freshest validated fix right before each target so a newer fix never starves Session #2 or Family.
                        var currentSample = synchronized(lock) { latestValidatedSample } ?: snapshot.sample
                        var nowElapsed = elapsedNanosClock()
                        var nowWall = clockMs()
                        if (!LiveLocationSampleValidator.isSampleFreshForPublish(currentSample, nowWall, nowElapsed)) {
                            if (dropExpiredSampleIfMatching(currentSample)) {
                                earliestWakeupMs = Long.MAX_VALUE
                                sampleExpiredDuringPass = true
                                emitStatus()
                                break
                            }
                            currentSample = synchronized(lock) { latestValidatedSample } ?: break
                            nowElapsed = elapsedNanosClock()
                            nowWall = clockMs()
                            if (!LiveLocationSampleValidator.isSampleFreshForPublish(currentSample, nowWall, nowElapsed)) {
                                if (dropExpiredSampleIfMatching(currentSample)) {
                                    earliestWakeupMs = Long.MAX_VALUE
                                    sampleExpiredDuringPass = true
                                    emitStatus()
                                }
                                break
                            }
                        }

                        val tracker = synchronized(lock) { chatTrackers[sessionId] } ?: continue
                        val nowMono = toMonotonicMs(nowElapsed, nowWall)

                        when (val decision = tracker.evaluate(currentSample, nowMono, nowWall, CHAT_PUBLISH_INTERVAL_MS)) {
                            is LiveLocationSampleValidator.TargetPublishDecision.Publish -> {
                                val nextWait = executeChatPublish(sessionId, currentSample, decision.publishTimestampMs, tracker)
                                if (nextWait != null) {
                                    earliestWakeupMs = minOf(earliestWakeupMs, nextWait)
                                }
                            }
                            is LiveLocationSampleValidator.TargetPublishDecision.Drop -> {
                                if (
                                    (decision.reason == LiveLocationSampleValidator.DropReason.THROTTLED ||
                                        decision.reason == LiveLocationSampleValidator.DropReason.BACKOFF) &&
                                    decision.retryAfterMs > 0L
                                ) {
                                    earliestWakeupMs = minOf(earliestWakeupMs, decision.retryAfterMs)
                                }
                            }
                        }
                    }

                    if (sampleExpiredDuringPass) {
                        break
                    }

                    val shouldPublishFamily = synchronized(lock) { !closed && !authRevoked && familyEnabledValue && !familyRevoked }
                    if (shouldPublishFamily) {
                        var currentSample = synchronized(lock) { latestValidatedSample } ?: snapshot.sample
                        var nowElapsed = elapsedNanosClock()
                        var nowWall = clockMs()
                        var freshSampleAvailable = LiveLocationSampleValidator.isSampleFreshForPublish(currentSample, nowWall, nowElapsed)
                        if (!freshSampleAvailable) {
                            if (dropExpiredSampleIfMatching(currentSample)) {
                                earliestWakeupMs = Long.MAX_VALUE
                                emitStatus()
                                break
                            }
                            val replacement = synchronized(lock) { latestValidatedSample }
                            if (replacement == null) {
                                break
                            }
                            currentSample = replacement
                            nowElapsed = elapsedNanosClock()
                            nowWall = clockMs()
                            freshSampleAvailable = LiveLocationSampleValidator.isSampleFreshForPublish(currentSample, nowWall, nowElapsed)
                            if (!freshSampleAvailable) {
                                if (dropExpiredSampleIfMatching(currentSample)) {
                                    earliestWakeupMs = Long.MAX_VALUE
                                    emitStatus()
                                }
                                break
                            }
                        }

                        val nowMono = toMonotonicMs(nowElapsed, nowWall)

                        when (val decision = familyTracker.evaluate(currentSample, nowMono, nowWall, FAMILY_PUBLISH_INTERVAL_MS)) {
                            is LiveLocationSampleValidator.TargetPublishDecision.Publish -> {
                                val nextWait = executeFamilyPublish(currentSample, decision.publishTimestampMs)
                                if (nextWait != null) {
                                    earliestWakeupMs = minOf(earliestWakeupMs, nextWait)
                                }
                            }
                            is LiveLocationSampleValidator.TargetPublishDecision.Drop -> {
                                if (
                                    (decision.reason == LiveLocationSampleValidator.DropReason.THROTTLED ||
                                        decision.reason == LiveLocationSampleValidator.DropReason.BACKOFF) &&
                                    decision.retryAfterMs > 0L
                                ) {
                                    earliestWakeupMs = minOf(earliestWakeupMs, decision.retryAfterMs)
                                }
                            }
                        }
                    }

                    for (rideId in snapshot.groupRideIds) {
                        if (closed || authRevoked) break
                        val stillEnabled = synchronized(lock) {
                            !closed && !authRevoked && rideId in groupRideIdsValue && rideId !in revokedGroupRideIds
                        }
                        if (!stillEnabled) continue

                        val currentSample = synchronized(lock) { latestValidatedSample } ?: break
                        val nowElapsed = elapsedNanosClock()
                        val nowWall = clockMs()
                        if (!LiveLocationSampleValidator.isSampleFreshForPublish(currentSample, nowWall, nowElapsed)) {
                            break
                        }

                        val tracker = synchronized(lock) { groupRideTrackers[rideId] } ?: continue
                        val nowMono = toMonotonicMs(nowElapsed, nowWall)

                        when (val decision = tracker.evaluate(currentSample, nowMono, nowWall, GROUP_RIDE_PUBLISH_INTERVAL_MS)) {
                            is LiveLocationSampleValidator.TargetPublishDecision.Publish -> {
                                val nextWait = executeGroupRidePublish(rideId, currentSample, decision.publishTimestampMs, tracker)
                                if (nextWait != null) {
                                    earliestWakeupMs = minOf(earliestWakeupMs, nextWait)
                                }
                            }
                            is LiveLocationSampleValidator.TargetPublishDecision.Drop -> {
                                if (
                                    (decision.reason == LiveLocationSampleValidator.DropReason.THROTTLED ||
                                        decision.reason == LiveLocationSampleValidator.DropReason.BACKOFF) &&
                                    decision.retryAfterMs > 0L
                                ) {
                                    earliestWakeupMs = minOf(earliestWakeupMs, decision.retryAfterMs)
                                }
                            }
                        }
                    }

                    emitStatus()
                }
            }
        } finally {
            var scheduleDelayMs: Long? = null
            synchronized(lock) {
                worker = null
                val hasTargets = chatSessionIdsValue.any { it !in revokedChatSessionIds } ||
                    (familyEnabledValue && !familyRevoked) ||
                    groupRideIdsValue.any { it !in revokedGroupRideIds }
                if (!closed && !authRevoked && hasTargets && latestValidatedSample != null) {
                    if (latestFixSequence != processedSequence || targetVersion != processedTargetVersion) {
                        worker = scope.launch(ioDispatcher) { drainLatestFixes() }
                    } else if (earliestWakeupMs in 1L until Long.MAX_VALUE) {
                        scheduleDelayMs = earliestWakeupMs.coerceIn(250L, LiveLocationSampleValidator.MAX_RETRY_BACKOFF_MS)
                    }
                }
            }
            scheduleDelayMs?.let { waitMs ->
                scheduleDelayedRetry(waitMs)
            }
        }
    }

    private fun scheduleDelayedRetry(waitMs: Long) {
        synchronized(lock) {
            if (closed || authRevoked) return
            wakeupJob?.cancel()
            wakeupJob = scope.launch(ioDispatcher) {
                delay(waitMs)
                synchronized(lock) {
                    if (closed || authRevoked) return@launch
                    kickWorkerIfNeededLocked()
                }
            }
        }
    }

    private suspend fun executeChatPublish(
        sessionId: String,
        sample: LiveLocationSampleValidator.ValidatedLiveSample,
        publishTimestampMs: Long,
        tracker: LiveLocationSampleValidator.TargetPublishTracker
    ): Long? {
        val capturedAtIso = LiveLocationSampleValidator.formatIsoTimestamp(publishTimestampMs)
        val payload = sample.toLiveSharePayload(capturedAtIso)
        val (url, key, initialAccessToken) = synchronized(lock) {
            Triple(supabaseUrlValue, publishableKeyValue, accessTokenValue)
        }
        if (url.isBlank() || key.isBlank() || initialAccessToken.isBlank()) {
            synchronized(lock) {
                retryingChatSessionIds.remove(sessionId)
                if (sessionId in chatSessionIdsValue) {
                    chatPublishStage = LiveShareStatusSnapshot.PUBLISH_STAGE_FAILED
                    chatError = "Sign in again to continue sharing your location."
                }
            }
            return null
        }

        var outcome = transport.publishChatLocation(url, key, initialAccessToken, sessionId, payload)
        if (outcome.isUnauthorized) {
            when (val refresh = refreshAccessTokenIfNeeded(initialAccessToken)) {
                is RefreshAttemptResult.Refreshed -> {
                    outcome = transport.publishChatLocation(url, key, refresh.accessToken, sessionId, payload)
                }
                RefreshAttemptResult.InvalidGrant -> {
                    synchronized(lock) {
                        retryingChatSessionIds.remove(sessionId)
                        if (sessionId in chatSessionIdsValue) {
                            chatPublishStage = LiveShareStatusSnapshot.PUBLISH_STAGE_FAILED
                            chatError = formatUserFacingPublishError(outcome, isFamily = false)
                        }
                    }
                    return null
                }
                RefreshAttemptResult.TransientFailure -> Unit
            }
        }

        val afterMono = toMonotonicMs(elapsedNanosClock(), clockMs())
        return if (outcome.isSuccess) {
            synchronized(lock) {
                tracker.recordSuccess(sample, publishTimestampMs, afterMono)
                failedChatSessionErrors.remove(sessionId)
                retryingChatSessionIds.remove(sessionId)
                if (sessionId in chatSessionIdsValue) {
                    chatLastPublishedAt = capturedAtIso
                    if (failedChatSessionErrors.isEmpty()) {
                        chatPublishStage = LiveShareStatusSnapshot.PUBLISH_STAGE_SUCCEEDED
                        chatError = null
                    } else {
                        chatPublishStage = LiveShareStatusSnapshot.PUBLISH_STAGE_FAILED
                        chatError = failedChatSessionErrors.values.firstOrNull()
                    }
                }
            }
            null
        } else {
            val terminalRevocation = isTerminalChatRevocation(outcome)
            val formattedError = formatUserFacingPublishError(outcome, isFamily = false)
            logger(
                "Chat live-share RPC failed for session '$sessionId': status=${outcome.httpStatus}, code=${outcome.errorCode}, kind=${outcome.failureKind}, terminal=$terminalRevocation",
                null
            )
            synchronized(lock) {
                if (terminalRevocation) {
                    revokedChatSessionIds.add(sessionId)
                    failedChatSessionErrors.remove(sessionId)
                    retryingChatSessionIds.remove(sessionId)
                } else if (sessionId in chatSessionIdsValue) {
                    failedChatSessionErrors[sessionId] = formattedError
                    retryingChatSessionIds.add(sessionId)
                }
                if (sessionId in chatSessionIdsValue) {
                    if (!terminalRevocation || chatSessionIdsValue.none { it !in revokedChatSessionIds }) {
                        chatPublishStage = LiveShareStatusSnapshot.PUBLISH_STAGE_FAILED
                        chatError = formattedError
                    }
                }
            }
            if (terminalRevocation) {
                onChatSessionRevoked(sessionId)
                null
            } else {
                val backoffMs = if (outcome.isTransient || outcome.isUnauthorized) {
                    tracker.recordTransientFailure(afterMono)
                } else {
                    tracker.recordTransientFailure(afterMono).coerceAtLeast(15_000L)
                }
                backoffMs
            }
        }
    }

    private suspend fun executeFamilyPublish(
        sample: LiveLocationSampleValidator.ValidatedLiveSample,
        publishTimestampMs: Long
    ): Long? {
        val capturedAtIso = LiveLocationSampleValidator.formatIsoTimestamp(publishTimestampMs)
        val payload = sample.toLiveSharePayload(capturedAtIso)
        val (url, key, initialAccessToken) = synchronized(lock) {
            Triple(supabaseUrlValue, publishableKeyValue, accessTokenValue)
        }
        if (url.isBlank() || key.isBlank() || initialAccessToken.isBlank()) {
            synchronized(lock) {
                familyRetryingValue = false
                if (familyEnabledValue) {
                    familyPublishStage = LiveShareStatusSnapshot.PUBLISH_STAGE_FAILED
                    familyError = "Sign in again to continue updating your Family location."
                }
            }
            return null
        }

        var outcome = transport.publishFamilyLocation(url, key, initialAccessToken, payload)
        if (outcome.isUnauthorized) {
            when (val refresh = refreshAccessTokenIfNeeded(initialAccessToken)) {
                is RefreshAttemptResult.Refreshed -> {
                    outcome = transport.publishFamilyLocation(url, key, refresh.accessToken, payload)
                }
                RefreshAttemptResult.InvalidGrant -> {
                    synchronized(lock) {
                        familyRetryingValue = false
                        if (familyEnabledValue) {
                            familyPublishStage = LiveShareStatusSnapshot.PUBLISH_STAGE_FAILED
                            familyError = formatUserFacingPublishError(outcome, isFamily = true)
                        }
                    }
                    return null
                }
                RefreshAttemptResult.TransientFailure -> Unit
            }
        }

        val afterMono = toMonotonicMs(elapsedNanosClock(), clockMs())
        return if (outcome.isSuccess) {
            synchronized(lock) {
                familyTracker.recordSuccess(sample, publishTimestampMs, afterMono)
                familyRetryingValue = false
                if (familyEnabledValue) {
                    familyPublishStage = LiveShareStatusSnapshot.PUBLISH_STAGE_SUCCEEDED
                    familyLastPublishedAt = capturedAtIso
                    familyError = null
                }
            }
            null
        } else {
            val terminalRevocation = isTerminalFamilyRevocation(outcome)
            logger(
                "Family live-share RPC failed: status=${outcome.httpStatus}, code=${outcome.errorCode}, kind=${outcome.failureKind}, terminal=$terminalRevocation",
                null
            )
            synchronized(lock) {
                if (terminalRevocation) {
                    familyRevoked = true
                    familyRetryingValue = false
                } else if (familyEnabledValue) {
                    familyRetryingValue = true
                }
                if (familyEnabledValue) {
                    familyPublishStage = LiveShareStatusSnapshot.PUBLISH_STAGE_FAILED
                    familyError = formatUserFacingPublishError(outcome, isFamily = true)
                }
            }
            if (terminalRevocation) {
                onFamilyAuthorizationRevoked()
                null
            } else {
                val backoffMs = if (outcome.isTransient || outcome.isUnauthorized) {
                    familyTracker.recordTransientFailure(afterMono)
                } else {
                    familyTracker.recordTransientFailure(afterMono).coerceAtLeast(15_000L)
                }
                backoffMs
            }
        }
    }

    private suspend fun executeGroupRidePublish(
        rideId: String,
        sample: LiveLocationSampleValidator.ValidatedLiveSample,
        publishTimestampMs: Long,
        tracker: LiveLocationSampleValidator.TargetPublishTracker
    ): Long? {
        val capturedAtIso = LiveLocationSampleValidator.formatIsoTimestamp(publishTimestampMs)
        val payload = sample.toLiveSharePayload(capturedAtIso)
        val (url, key, initialAccessToken) = synchronized(lock) {
            Triple(supabaseUrlValue, publishableKeyValue, accessTokenValue)
        }
        if (url.isBlank() || key.isBlank() || initialAccessToken.isBlank()) {
            return null
        }

        var outcome = transport.publishGroupRideLocation(url, key, initialAccessToken, rideId, payload)
        if (outcome.isUnauthorized) {
            when (val refresh = refreshAccessTokenIfNeeded(initialAccessToken)) {
                is RefreshAttemptResult.Refreshed -> {
                    outcome = transport.publishGroupRideLocation(url, key, refresh.accessToken, rideId, payload)
                }
                RefreshAttemptResult.InvalidGrant -> return null
                RefreshAttemptResult.TransientFailure -> Unit
            }
        }

        val afterMono = toMonotonicMs(elapsedNanosClock(), clockMs())
        return if (outcome.isSuccess) {
            synchronized(lock) {
                tracker.recordSuccess(sample, publishTimestampMs, afterMono)
            }
            null
        } else {
            val terminalRevocation = isTerminalGroupRideRevocation(outcome)
            logger(
                "Group Ride live-location RPC failed for ride '$rideId': status=${outcome.httpStatus}, code=${outcome.errorCode}, terminal=$terminalRevocation",
                null
            )
            if (terminalRevocation) {
                synchronized(lock) {
                    revokedGroupRideIds.add(rideId)
                }
                onGroupRideRevoked(rideId)
                null
            } else {
                if (outcome.isTransient || outcome.isUnauthorized) {
                    tracker.recordTransientFailure(afterMono)
                } else {
                    tracker.recordTransientFailure(afterMono).coerceAtLeast(15_000L)
                }
            }
        }
    }

    private suspend fun refreshAccessTokenIfNeeded(failedToken: String): RefreshAttemptResult {
        var notifySessionRevoked = false
        val result = refreshMutex.withLock {
            val isAlreadyRevoked = synchronized(lock) { authRevoked }
            if (isAlreadyRevoked) {
                return@withLock RefreshAttemptResult.InvalidGrant
            }
            val latestToken = synchronized(lock) { accessTokenValue }
            if (latestToken != failedToken && latestToken.isNotBlank()) {
                return@withLock RefreshAttemptResult.Refreshed(latestToken)
            }
            val (url, key, currentRefresh) = synchronized(lock) {
                Triple(supabaseUrlValue, publishableKeyValue, refreshTokenValue)
            }
            if (url.isBlank() || key.isBlank() || currentRefresh.isBlank()) {
                return@withLock RefreshAttemptResult.TransientFailure
            }
            when (val refreshed = transport.refreshSessionTokens(url, key, currentRefresh)) {
                is TokenRefreshOutcome.Success -> {
                    val outcome = synchronized(lock) {
                        if (closed) {
                            RefreshAttemptResult.TransientFailure
                        } else if (
                            LiveLocationSampleValidator.evaluateTokenUpdate(
                                accessTokenValue,
                                refreshed.accessToken
                            ) != LiveLocationSampleValidator.TokenUpdateDecision.ACCEPT_SAME_IDENTITY
                        ) {
                            RefreshAttemptResult.TransientFailure
                        } else {
                            accessTokenValue = refreshed.accessToken
                            refreshTokenValue = refreshed.refreshToken
                            authRevoked = false
                            RefreshAttemptResult.Refreshed(refreshed.accessToken)
                        }
                    }
                    if (outcome is RefreshAttemptResult.Refreshed) {
                        onTokensRotated(refreshed.accessToken, refreshed.refreshToken)
                        NativeLiveShareStatusRegistry.emitRotatedCredentials(
                            accessToken = refreshed.accessToken,
                            refreshToken = refreshed.refreshToken
                        )
                    }
                    outcome
                }
                is TokenRefreshOutcome.InvalidGrant -> {
                    logger(
                        "Supabase refresh token permanently rejected during background live sharing: status=${refreshed.httpStatus}",
                        null
                    )
                    synchronized(lock) {
                        retryingChatSessionIds.clear()
                        familyRetryingValue = false
                        if (chatSessionIdsValue.any { it !in revokedChatSessionIds }) {
                            chatPublishStage = LiveShareStatusSnapshot.PUBLISH_STAGE_FAILED
                            if (chatError.isNullOrBlank()) {
                                chatError = "Session expired. Reopen ChaTrack to resume live location sharing."
                            }
                        }
                        if (familyEnabledValue && !familyRevoked) {
                            familyPublishStage = LiveShareStatusSnapshot.PUBLISH_STAGE_FAILED
                            if (familyError.isNullOrBlank()) {
                                familyError = "Session expired. Reopen ChaTrack to resume Family location updates."
                            }
                        }
                        if (!authRevoked) {
                            authRevoked = true
                            notifySessionRevoked = true
                        }
                    }
                    RefreshAttemptResult.InvalidGrant
                }
                is TokenRefreshOutcome.TransientError -> {
                    logger(
                        "Supabase token refresh failed transiently during background live sharing: status=${refreshed.httpStatus}",
                        null
                    )
                    RefreshAttemptResult.TransientFailure
                }
            }
        }
        if (notifySessionRevoked) {
            onSessionAuthRevoked()
        }
        return result
    }

    private fun emitStatus() {
        val snapshot = synchronized(lock) {
            val next = buildStatusLocked()
            if (next == lastEmittedSnapshot) return
            lastEmittedSnapshot = next
            next
        }
        onStatusChanged(snapshot)
    }

    private fun emitStatusLockedSnapshot() {
        val snapshot = synchronized(lock) {
            buildStatusLocked().also { lastEmittedSnapshot = it }
        }
        onStatusChanged(snapshot)
    }

    private fun buildStatusLocked(): LiveShareStatusSnapshot {
        val activeSessions = chatSessionIdsValue.sorted()
        val hasRetryingChat = retryingChatSessionIds.any {
            it in chatSessionIdsValue && it !in revokedChatSessionIds
        }
        val hasRetryingFamily = familyRetryingValue && familyEnabledValue && !familyRevoked
        return LiveShareStatusSnapshot(
            gpsStage = gpsStage,
            gpsError = gpsError,
            locationAvailable = locationAvailable,
            locationServicesEnabled = locationServicesEnabled,
            locationPrecision = locationPrecision,
            chatSessionCount = activeSessions.size,
            chatPublishStage = chatPublishStage,
            chatLastPublishedAt = chatLastPublishedAt,
            chatError = chatError,
            chatStoppedByUser = chatStoppedByUserValue,
            chatStoppedSessionIds = chatStoppedSessionIdsValue,
            familyEnabled = familyEnabledValue,
            familyPublishStage = familyPublishStage,
            familyLastPublishedAt = familyLastPublishedAt,
            familyError = familyError,
            activeChatSessionIds = activeSessions,
            chatRetrying = hasRetryingChat,
            familyRetrying = hasRetryingFamily
        )
    }

    override fun close() {
        close(preservePermissionDenied = true, preserveSignalUnavailable = false)
    }

    fun close(preservePermissionDenied: Boolean, preserveSignalUnavailable: Boolean = false) {
        val resetSnapshot: LiveShareStatusSnapshot
        synchronized(lock) {
            if (closed) return
            closed = true
            val keepPermissionDenied = preservePermissionDenied &&
                gpsStage == LiveShareStatusSnapshot.GPS_STAGE_PERMISSION_DENIED
            val keepSignalUnavailable = preserveSignalUnavailable &&
                !keepPermissionDenied &&
                gpsStage == LiveShareStatusSnapshot.GPS_STAGE_SIGNAL_UNAVAILABLE
            latestValidatedSample = null
            kinematicFilter.reset()
            chatSessionIdsValue = emptySet()
            familyEnabledValue = false
            groupRideIdsValue = emptySet()
            chatTrackers.clear()
            groupRideTrackers.clear()
            revokedGroupRideIds.clear()
            failedChatSessionErrors.clear()
            retryingChatSessionIds.clear()
            familyRetryingValue = false
            when {
                keepPermissionDenied -> {
                    gpsStage = LiveShareStatusSnapshot.GPS_STAGE_PERMISSION_DENIED
                    gpsError = gpsError ?: "Location permission is required for background sharing."
                    locationAvailable = false
                }
                keepSignalUnavailable -> {
                    gpsStage = LiveShareStatusSnapshot.GPS_STAGE_SIGNAL_UNAVAILABLE
                    gpsError = gpsError ?: "Location provider failed during background sharing."
                    locationAvailable = false
                }
                else -> {
                    gpsStage = LiveShareStatusSnapshot.GPS_STAGE_IDLE
                    gpsError = null
                }
            }
            chatPublishStage = LiveShareStatusSnapshot.PUBLISH_STAGE_IDLE
            chatError = null
            familyPublishStage = LiveShareStatusSnapshot.PUBLISH_STAGE_IDLE
            familyError = null
            worker?.cancel()
            worker = null
            wakeupJob?.cancel()
            wakeupJob = null
            resetSnapshot = buildStatusLocked()
            lastEmittedSnapshot = resetSnapshot
        }
        onStatusChanged(resetSnapshot)
    }

    private sealed class RefreshAttemptResult {
        data class Refreshed(val accessToken: String) : RefreshAttemptResult()
        object InvalidGrant : RefreshAttemptResult()
        object TransientFailure : RefreshAttemptResult()
    }

    private data class DrainInput(
        val sequence: Long,
        val targetVersion: Long,
        val sample: LiveLocationSampleValidator.ValidatedLiveSample?,
        val chatSessions: List<String>,
        val familyEnabled: Boolean,
        val groupRideIds: List<String> = emptyList()
    )

    companion object {
        private const val TAG = "WaylineLiveShare"
        const val CHAT_PUBLISH_INTERVAL_MS = 5_000L
        const val FAMILY_PUBLISH_INTERVAL_MS = 8_000L
        const val GROUP_RIDE_PUBLISH_INTERVAL_MS = 4_000L

        internal fun isTerminalChatRevocation(outcome: LiveLocationPublishOutcome): Boolean {
            if (outcome.httpStatus == 404 || outcome.errorCode == "P0002" || outcome.errorCode == "P0001") {
                return true
            }
            if (outcome.httpStatus == 403 || outcome.errorCode == "42501") {
                val msg = outcome.errorMessage.orEmpty()
                return !msg.contains("captured before", ignoreCase = true)
            }
            return false
        }

        internal fun isTerminalFamilyRevocation(outcome: LiveLocationPublishOutcome): Boolean {
            return outcome.httpStatus == 403 || outcome.errorCode == "42501"
        }

        internal fun isTerminalGroupRideRevocation(outcome: LiveLocationPublishOutcome): Boolean {
            return outcome.httpStatus == 404 ||
                outcome.httpStatus == 403 ||
                outcome.errorCode == "P0002" ||
                outcome.errorCode == "P0001" ||
                outcome.errorCode == "42501"
        }

        private fun toMonotonicMs(elapsedNanos: Long, fallbackWallMs: Long): Long {
            return if (elapsedNanos > 0L) elapsedNanos / 1_000_000L else fallbackWallMs
        }

        private fun LiveLocationSampleValidator.ValidatedLiveSample.toLiveSharePayload(
            capturedAtIso: String
        ): LiveSharePayload {
            return LiveSharePayload(
                latitude = measurement.latitude,
                longitude = measurement.longitude,
                accuracyMeters = measurement.accuracyMeters.takeIf { it.isFinite() },
                headingDegrees = measurement.bearingDegrees?.takeIf { it.isFinite() },
                speedMps = measurement.speedMps?.takeIf { it.isFinite() },
                capturedAtIso = capturedAtIso
            )
        }

        private fun formatUserFacingPublishError(
            outcome: LiveLocationPublishOutcome,
            isFamily: Boolean
        ): String {
            if (outcome.isUnauthorized) {
                return if (isFamily) {
                    "Session expired. Reopen ChaTrack to resume Family location updates."
                } else {
                    "Session expired. Reopen ChaTrack to resume live location sharing."
                }
            }
            if (outcome.httpStatus == 403 || outcome.httpStatus == 404) {
                return outcome.errorMessage?.takeIf { it.isNotBlank() }
                    ?: if (isFamily) {
                        "Family location sharing is no longer active or authorized."
                    } else {
                        "This live location session is no longer active."
                    }
            }
            if (outcome.httpStatus == 0) {
                return if (isFamily) {
                    "Offline — Family location updates will resume when connection returns."
                } else {
                    "Offline — live location updates will resume when connection returns."
                }
            }
            return outcome.errorMessage?.takeIf { it.isNotBlank() }
                ?: "Temporary server error (HTTP ${outcome.httpStatus}). Retrying automatically."
        }
    }
}
