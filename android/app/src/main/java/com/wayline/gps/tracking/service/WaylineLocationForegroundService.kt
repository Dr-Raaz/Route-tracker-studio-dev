package com.wayline.gps.tracking.service

import android.app.ForegroundServiceStartNotAllowedException
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.util.Log
import androidx.core.app.ServiceCompat
import com.wayline.gps.tracking.db.TrackingRepository
import com.wayline.gps.tracking.db.TrackingSessionSource
import com.wayline.gps.tracking.db.TrackingSessionStatus
import com.wayline.gps.tracking.location.AndroidLocationPermissionChecker
import com.wayline.gps.tracking.location.FusedLocationEngine
import com.wayline.gps.tracking.location.LocationEngineConfig
import com.wayline.gps.tracking.location.LocationPermissionChecker
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/**
 * Android Foreground Service owning the unified native FusedLocationProvider GPS engine
 * and persisting fixes to Room independently of the Capacitor WebView.
 *
 * Returns [START_STICKY] only as a best-effort recovery aid after process termination;
 * OS delivery and restart guarantees are never assumed.
 */
class WaylineLocationForegroundService : Service() {

    private val mainHandler = Handler(Looper.getMainLooper())
    private val commandCoordinator = ForegroundServiceCommandCoordinator()

    private lateinit var serviceScope: CoroutineScope
    private lateinit var teardownScope: CoroutineScope
    private lateinit var notificationManager: TrackingNotificationManager
    private lateinit var permissionChecker: LocationPermissionChecker
    private lateinit var locationEngine: FusedLocationEngine
    private lateinit var configStore: TrackingConfigStore
    private lateinit var controller: TrackingServiceController
    private var liveLocationPublisher: NativeLiveLocationPublisher? = null

    override fun onCreate() {
        super.onCreate()
        serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        teardownScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        notificationManager = TrackingNotificationManager(applicationContext)
        permissionChecker = AndroidLocationPermissionChecker(applicationContext)
        locationEngine = FusedLocationEngine(applicationContext)
        configStore = SharedPreferencesTrackingConfigStore(applicationContext)
        controller = TrackingServiceController(
            repository = TrackingRepository.create(applicationContext),
            locationEngine = locationEngine,
            permissionChecker = permissionChecker,
            serviceScope = serviceScope,
            stateRegistry = TrackingServiceStateRegistry,
            onNotificationUpdate = { sessionName, sampleCount, isLocationAvailable ->
                val locationServicesDisabled =
                    !isLocationAvailable &&
                        TrackingServiceStateRegistry.current().lastError is TrackingServiceError.LocationEngineFailure
                notificationManager.updateNotificationIfPermitted(
                    sessionName = sessionName,
                    sampleCount = sampleCount,
                    isLocationAvailable = isLocationAvailable,
                    locationServicesDisabled = locationServicesDisabled
                )
            },
            onFatalInterruption = { error ->
                Log.w(TAG, "Native tracking interrupted cleanly: ${error.message}", error.cause)
                runOnMainThread {
                    if (commandCoordinator.shouldDetachAfterFatalInterruption(isControllerActive())) {
                        ServiceCompat.stopForeground(
                            this@WaylineLocationForegroundService,
                            ServiceCompat.STOP_FOREGROUND_REMOVE
                        )
                        stopSelf()
                    }
                }
            },
            configStore = configStore,
            lifecycleCoordinator = TrackingLifecycleCoordinator.shared
        )
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent == null) {
            return handleStickyRestart(startId)
        }

        return when (intent.action) {
            ACTION_STOP_TRACKING -> {
                val stopSeq = commandCoordinator.registerStopCommand()
                serviceScope.launch {
                    try {
                        controller.stopSession(TrackingSessionStatus.COMPLETED)
                    } finally {
                        runOnMainThread {
                            if (commandCoordinator.shouldDetachAfterStop(stopSeq, isControllerActive())) {
                                ServiceCompat.stopForeground(
                                    this@WaylineLocationForegroundService,
                                    ServiceCompat.STOP_FOREGROUND_REMOVE
                                )
                                stopSelfResult(startId)
                            }
                        }
                    }
                }
                START_NOT_STICKY
            }

            ACTION_START_TRACKING -> handleStartTracking(intent, startId)
            ACTION_START_LIVE_SHARING -> handleStartLiveSharing(intent, startId)
            ACTION_STOP_LIVE_SHARING -> handleStopLiveSharing(startId)

            else -> {
                val invalidError = TrackingServiceError.InvalidStartRequest(
                    "Unsupported service action '${intent.action}'."
                )
                Log.w(TAG, invalidError.message)
                TrackingServiceStateRegistry.update { it.copy(lastError = invalidError) }
                if (!isControllerActive()) {
                    commandCoordinator.registerStopCommand()
                    stopSelfResult(startId)
                    START_NOT_STICKY
                } else {
                    START_STICKY
                }
            }
        }
    }

    private fun handleStartLiveSharing(intent: Intent, startId: Int): Int {
        if (!permissionChecker.hasLocationPermission()) {
            Log.w(TAG, "Cannot start live sharing without location permission.")
            stopSelfResult(startId)
            return START_NOT_STICKY
        }
        if (!controller.hasAnyLocationOwner() &&
            !promoteToForegroundOrFail(sessionName = "Live location sharing", startId = startId, stopSelfImmediately = false)
        ) {
            return START_NOT_STICKY
        }

        val savedCredentials = NativeLiveShareCredentialStore.load(applicationContext)
        val url = intent.getStringExtra(EXTRA_SUPABASE_URL)?.trim()?.takeIf { it.isNotBlank() } ?: savedCredentials?.supabaseUrl.orEmpty()
        val key = intent.getStringExtra(EXTRA_SUPABASE_PUBLISHABLE_KEY)?.trim()?.takeIf { it.isNotBlank() } ?: savedCredentials?.publishableKey.orEmpty()
        val accessToken = intent.getStringExtra(EXTRA_SUPABASE_ACCESS_TOKEN)?.trim()?.takeIf { it.isNotBlank() } ?: savedCredentials?.accessToken.orEmpty()
        val refreshToken = intent.getStringExtra(EXTRA_SUPABASE_REFRESH_TOKEN)?.trim()?.takeIf { it.isNotBlank() } ?: savedCredentials?.refreshToken.orEmpty()
        val sessionIds = intent.getStringArrayListExtra(EXTRA_SHARE_SESSION_IDS)?.filter(String::isNotBlank)?.toSet()
            ?: savedCredentials?.sessionIds.orEmpty()
        if (url.isBlank() || key.isBlank() || accessToken.isBlank() || refreshToken.isBlank() || sessionIds.isEmpty()) {
            Log.w(TAG, "Rejected live-sharing start because required configuration was missing.")
            if (!controller.hasAnyLocationOwner()) {
                ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
                stopSelfResult(startId)
            }
            return START_NOT_STICKY
        }

        serviceScope.launch {
            NativeLiveShareCredentialStore.save(
            applicationContext,
            NativeLiveShareCredentialStore.Credentials(url, key, accessToken, refreshToken, sessionIds)
        )
        val publisher = NativeLiveLocationPublisher(
            url, key, accessToken, refreshToken, sessionIds, serviceScope
        ) { rotatedAccess, rotatedRefresh ->
            NativeLiveShareCredentialStore.updateTokens(applicationContext, rotatedAccess, rotatedRefresh)
        }
            when (val result = controller.startSharedLocation(publisher)) {
                is com.wayline.gps.tracking.location.LocationEngineStartResult.Started -> {
                    liveLocationPublisher?.close()
                    liveLocationPublisher = publisher
                    Log.i(TAG, "Native live-sharing observer started for ${sessionIds.size} session(s).")
                }
                is com.wayline.gps.tracking.location.LocationEngineStartResult.Rejected -> {
                    publisher.close()
                    Log.w(TAG, "Native live-sharing GPS start rejected: ${result.error.message}")
                    if (!controller.hasAnyLocationOwner()) {
                        runOnMainThread {
                            ServiceCompat.stopForeground(this@WaylineLocationForegroundService, ServiceCompat.STOP_FOREGROUND_REMOVE)
                            stopSelfResult(startId)
                        }
                    }
                }
            }
        }
        return START_STICKY
    }

    private fun handleStopLiveSharing(startId: Int): Int {
        serviceScope.launch {
            liveLocationPublisher?.close()
            liveLocationPublisher = null
            controller.stopSharedLocation()
            NativeLiveShareCredentialStore.clear(applicationContext)
            runOnMainThread {
                if (!controller.hasAnyLocationOwner()) {
                    ServiceCompat.stopForeground(this@WaylineLocationForegroundService, ServiceCompat.STOP_FOREGROUND_REMOVE)
                    stopSelfResult(startId)
                }
            }
        }
        return START_NOT_STICKY
    }

    private fun handleStartTracking(intent: Intent, startId: Int): Int {
        val dispatchToken = intent.getLongExtra(EXTRA_START_DISPATCH_TOKEN, 0L).takeIf { it > 0L }
        val rawSessionId = intent.getStringExtra(EXTRA_SESSION_ID)?.trim()?.takeIf { it.isNotEmpty() }
        val alreadyActive = isControllerActive()
        if (!permissionChecker.hasLocationPermission()) {
            TrackingLifecycleCoordinator.shared.clearPendingStartDispatch(rawSessionId, dispatchToken)
            val permissionError = TrackingServiceError.PermissionMissing(
                "Cannot start location foreground service without ACCESS_FINE_LOCATION or ACCESS_COARSE_LOCATION."
            )
            Log.e(TAG, permissionError.message)
            TrackingServiceStateRegistry.update {
                it.copy(
                    phase = if (alreadyActive) it.phase else TrackingServicePhase.ERROR,
                    lastError = permissionError
                )
            }
            if (!alreadyActive) {
                commandCoordinator.registerStopCommand()
                // On Android 8-13 (< API 34), startForegroundService() requires entering foreground
                // before stopping cleanly to avoid ForegroundServiceDidNotStartInTimeException.
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
                    Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE
                ) {
                    if (promoteToForegroundSilently(sessionName = null)) {
                        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
                    }
                }
                stopSelfResult(startId)
                return START_NOT_STICKY
            }
            return START_STICKY
        }

        val request = parseStartRequest(intent)
        if (!alreadyActive) {
            val startedForeground = promoteToForegroundOrFail(
                sessionName = request?.sessionName,
                startId = startId,
                stopSelfImmediately = true
            )
            if (!startedForeground) {
                TrackingLifecycleCoordinator.shared.clearPendingStartDispatch(rawSessionId, dispatchToken)
                return START_NOT_STICKY
            }
        }

        if (request == null) {
            TrackingLifecycleCoordinator.shared.clearPendingStartDispatch(rawSessionId, dispatchToken)
            val invalidError = TrackingServiceError.InvalidStartRequest(
                "Missing or invalid tracking session start extras."
            )
            Log.w(TAG, invalidError.message)
            TrackingServiceStateRegistry.update { it.copy(lastError = invalidError) }
            if (!alreadyActive) {
                val stopSeq = commandCoordinator.registerStopCommand()
                if (commandCoordinator.shouldDetachAfterStop(stopSeq, isControllerActive())) {
                    ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
                    stopSelfResult(startId)
                }
                return START_NOT_STICKY
            }
            return START_STICKY
        }

        val startSeq = commandCoordinator.registerStartCommand()
        val startJob = serviceScope.launch {
            try {
                when (val outcome = controller.startSession(request)) {
                    is SessionStartOutcome.Started -> {
                        commandCoordinator.markStartCommandFinished(startSeq)
                    }
                    is SessionStartOutcome.AlreadyActiveSameSession -> {
                        commandCoordinator.markStartCommandFinished(startSeq)
                        Log.d(TAG, "Ignoring duplicate start for active session '${outcome.sessionId}'.")
                    }
                    is SessionStartOutcome.AlreadyActiveDifferentSession -> {
                        commandCoordinator.markStartCommandFinished(startSeq)
                        Log.w(
                            TAG,
                            "Rejecting start for '${request.sessionId}' while '${outcome.activeSessionId}' is active."
                        )
                        TrackingServiceStateRegistry.update {
                            it.copy(
                                lastError = TrackingServiceError.SessionConflict(
                                    "Session '${outcome.activeSessionId}' is already active."
                                )
                            )
                        }
                    }
                    is SessionStartOutcome.Cancelled -> {
                        runOnMainThread {
                            if (commandCoordinator.shouldDetachAfterStartFailure(startSeq, isControllerActive())) {
                                ServiceCompat.stopForeground(
                                    this@WaylineLocationForegroundService,
                                    ServiceCompat.STOP_FOREGROUND_REMOVE
                                )
                                stopSelfResult(startId)
                            }
                        }
                    }
                    is SessionStartOutcome.InvalidRequest -> {
                        Log.w(TAG, outcome.error.message)
                        runOnMainThread {
                            if (commandCoordinator.shouldDetachAfterStartFailure(startSeq, isControllerActive())) {
                                ServiceCompat.stopForeground(
                                    this@WaylineLocationForegroundService,
                                    ServiceCompat.STOP_FOREGROUND_REMOVE
                                )
                                stopSelfResult(startId)
                            }
                        }
                    }
                    is SessionStartOutcome.Failed -> {
                        Log.e(TAG, "Native tracking failed to start: ${outcome.error.message}", outcome.error.cause)
                        runOnMainThread {
                            if (commandCoordinator.shouldDetachAfterStartFailure(startSeq, isControllerActive())) {
                                ServiceCompat.stopForeground(
                                    this@WaylineLocationForegroundService,
                                    ServiceCompat.STOP_FOREGROUND_REMOVE
                                )
                                stopSelfResult(startId)
                            }
                        }
                    }
                }
            } finally {
                TrackingLifecycleCoordinator.shared.clearPendingStartDispatch(request.sessionId, dispatchToken)
                commandCoordinator.markStartCommandFinished(startSeq)
            }
        }
        startJob.invokeOnCompletion {
            TrackingLifecycleCoordinator.shared.clearPendingStartDispatch(request.sessionId, dispatchToken)
        }

        return START_STICKY
    }

    private fun handleStickyRestart(startId: Int): Int {
        val savedShare = NativeLiveShareCredentialStore.load(applicationContext)
        if (!permissionChecker.hasLocationPermission()) {
            val error = TrackingServiceError.PermissionMissing(
                "Skipping sticky restart recovery because location permission is not granted."
            )
            Log.w(TAG, error.message)
            TrackingServiceStateRegistry.update {
                it.copy(phase = TrackingServicePhase.ERROR, lastError = error)
            }
            if (savedShare != null) NativeLiveShareCredentialStore.clear(applicationContext)
            markUnrecoverableStickySessionsInterruptedAndStop(startId)
            return START_NOT_STICKY
        }

        if (!promoteToForegroundOrFail(sessionName = null, startId = startId, stopSelfImmediately = false)) {
            markUnrecoverableStickySessionsInterruptedAndStop(startId)
            return START_NOT_STICKY
        }

        val startSeq = commandCoordinator.registerStartCommand()
        val stickyToken = TrackingLifecycleCoordinator.shared.registerPendingStickyRecovery()
        val stickyJob = serviceScope.launch {
            try {
                val routeOutcome = controller.recoverUnfinishedRecordingSession()
                if (
                    routeOutcome is SessionStartOutcome.Failed ||
                    routeOutcome is SessionStartOutcome.InvalidRequest
                ) {
                    controller.markUnrecoverableNativeSessionsInterrupted()
                }

                var shareStarted = false
                if (savedShare != null && savedShare.sessionIds.isNotEmpty()) {
                    val publisher = NativeLiveLocationPublisher(
                        savedShare.supabaseUrl,
                        savedShare.publishableKey,
                        savedShare.accessToken,
                        savedShare.refreshToken,
                        savedShare.sessionIds,
                        serviceScope
                    ) { rotatedAccess, rotatedRefresh ->
                        NativeLiveShareCredentialStore.updateTokens(
                            applicationContext, rotatedAccess, rotatedRefresh
                        )
                    }
                    when (val shareResult = controller.startSharedLocation(publisher)) {
                        is com.wayline.gps.tracking.location.LocationEngineStartResult.Started -> {
                            liveLocationPublisher?.close()
                            liveLocationPublisher = publisher
                            shareStarted = true
                            Log.i(TAG, "Recovered native live sharing for ${savedShare.sessionIds.size} session(s).")
                        }
                        is com.wayline.gps.tracking.location.LocationEngineStartResult.Rejected -> {
                            publisher.close()
                            Log.w(TAG, "Live-share recovery failed: ${shareResult.error.message}")
                            NativeLiveShareCredentialStore.clear(applicationContext)
                        }
                    }
                }

                val routeStarted = routeOutcome is SessionStartOutcome.Started ||
                    routeOutcome is SessionStartOutcome.AlreadyActiveSameSession
                if (!routeStarted && !shareStarted && !controller.hasAnyLocationOwner()) {
                    runOnMainThread {
                        ServiceCompat.stopForeground(
                            this@WaylineLocationForegroundService,
                            ServiceCompat.STOP_FOREGROUND_REMOVE
                        )
                        stopSelfResult(startId)
                    }
                }
            } finally {
                TrackingLifecycleCoordinator.shared.clearPendingStickyRecovery(stickyToken)
                commandCoordinator.markStartCommandFinished(startSeq)
            }
        }
        stickyJob.invokeOnCompletion {
            TrackingLifecycleCoordinator.shared.clearPendingStickyRecovery(stickyToken)
        }
        return START_STICKY
    }

    private fun markUnrecoverableStickySessionsInterruptedAndStop(startId: Int) {
        val stickySeq = commandCoordinator.registerRecoveryFailureCommand()
        serviceScope.launch {
            try {
                controller.markUnrecoverableNativeSessionsInterrupted()
            } finally {
                runOnMainThread {
                    if (commandCoordinator.shouldStopAfterStickyFailure(stickySeq, isControllerActive())) {
                        stopSelfResult(startId)
                    }
                }
            }
        }
    }

    private fun promoteToForegroundSilently(sessionName: String?): Boolean {
        val notification = notificationManager.buildTrackingNotification(
            sessionName = sessionName,
            sampleCount = 0,
            isLocationAvailable = true
        )
        return runCatching {
            val serviceType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION
            } else {
                0
            }
            ServiceCompat.startForeground(
                this,
                TrackingNotificationManager.NOTIFICATION_ID,
                notification,
                serviceType
            )
            true
        }.getOrDefault(false)
    }

    private fun promoteToForegroundOrFail(
        sessionName: String?,
        startId: Int,
        stopSelfImmediately: Boolean
    ): Boolean {
        val notification = notificationManager.buildTrackingNotification(
            sessionName = sessionName,
            sampleCount = 0,
            isLocationAvailable = true
        )
        return try {
            val serviceType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION
            } else {
                0
            }
            ServiceCompat.startForeground(
                this,
                TrackingNotificationManager.NOTIFICATION_ID,
                notification,
                serviceType
            )
            true
        } catch (security: SecurityException) {
            val error = TrackingServiceError.PermissionMissing(
                message = security.message
                    ?: "Foreground location service denied by Android permission policy.",
                cause = security
            )
            Log.e(TAG, error.message, security)
            TrackingServiceStateRegistry.update {
                it.copy(phase = TrackingServicePhase.ERROR, lastError = error)
            }
            if (stopSelfImmediately) {
                stopSelfResult(startId)
            }
            false
        } catch (notAllowed: Throwable) {
            val error = if (
                Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
                notAllowed is ForegroundServiceStartNotAllowedException
            ) {
                TrackingServiceError.ForegroundStartNotAllowed(
                    message = notAllowed.message
                        ?: "Android 12+ foreground service start restriction blocked promotion.",
                    cause = notAllowed
                )
            } else {
                TrackingServiceError.LocationEngineFailure(
                    message = notAllowed.message ?: "Failed to promote service to foreground.",
                    cause = notAllowed
                )
            }
            Log.e(TAG, error.message, notAllowed)
            TrackingServiceStateRegistry.update {
                it.copy(phase = TrackingServicePhase.ERROR, lastError = error)
            }
            if (stopSelfImmediately) {
                stopSelfResult(startId)
            }
            false
        }
    }

    private fun parseStartRequest(intent: Intent): TrackingStartRequest? {
        return parseStartRequestFromIntent(intent)
    }

    private fun isControllerActive(): Boolean {
        val currentPhase = controller.getPhase()
        return controller.hasAnyLocationOwner()
    }

    private fun runOnMainThread(block: () -> Unit) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            block()
        } else {
            mainHandler.post(block)
        }
    }

    override fun onDestroy() {
        liveLocationPublisher?.close()
        liveLocationPublisher = null
        val pendingSession = controller.beginImmediateTeardown()
        if (pendingSession == null) {
            serviceScope.cancel()
            teardownScope.cancel()
        } else {
            teardownScope.launch {
                try {
                    controller.handleServiceDestroyed()
                } finally {
                    serviceScope.cancel()
                    teardownScope.cancel()
                }
            }
        }
        super.onDestroy()
    }

    companion object {
        private const val TAG = "WaylineLocationFGS"

        const val ACTION_START_LIVE_SHARING = "com.wayline.gps.tracking.action.START_LIVE_SHARING"
        const val ACTION_STOP_LIVE_SHARING = "com.wayline.gps.tracking.action.STOP_LIVE_SHARING"
        const val EXTRA_SUPABASE_URL = "com.wayline.gps.tracking.extra.SUPABASE_URL"
        const val EXTRA_SUPABASE_PUBLISHABLE_KEY = "com.wayline.gps.tracking.extra.SUPABASE_PUBLISHABLE_KEY"
        const val EXTRA_SUPABASE_ACCESS_TOKEN = "com.wayline.gps.tracking.extra.SUPABASE_ACCESS_TOKEN"
        const val EXTRA_SUPABASE_REFRESH_TOKEN = "com.wayline.gps.tracking.extra.SUPABASE_REFRESH_TOKEN"
        const val EXTRA_SHARE_SESSION_IDS = "com.wayline.gps.tracking.extra.SHARE_SESSION_IDS"

        const val ACTION_START_TRACKING = "com.wayline.gps.tracking.action.START"
        const val ACTION_STOP_TRACKING = "com.wayline.gps.tracking.action.STOP"

        const val EXTRA_SESSION_ID = "com.wayline.gps.tracking.extra.SESSION_ID"
        const val EXTRA_SESSION_NAME = "com.wayline.gps.tracking.extra.SESSION_NAME"
        const val EXTRA_SESSION_SOURCE = "com.wayline.gps.tracking.extra.SESSION_SOURCE"
        const val EXTRA_INTERVAL_MS = "com.wayline.gps.tracking.extra.INTERVAL_MS"
        const val EXTRA_MIN_UPDATE_INTERVAL_MS = "com.wayline.gps.tracking.extra.MIN_UPDATE_INTERVAL_MS"
        const val EXTRA_MAX_UPDATE_DELAY_MS = "com.wayline.gps.tracking.extra.MAX_UPDATE_DELAY_MS"
        const val EXTRA_MIN_DISTANCE_METERS = "com.wayline.gps.tracking.extra.MIN_DISTANCE_METERS"
        const val EXTRA_PRIORITY = "com.wayline.gps.tracking.extra.PRIORITY"
        const val EXTRA_WAIT_FOR_ACCURATE_LOCATION = "com.wayline.gps.tracking.extra.WAIT_FOR_ACCURATE_LOCATION"
        const val EXTRA_CREATED_AT_MS = "com.wayline.gps.tracking.extra.CREATED_AT_MS"
        const val EXTRA_START_DISPATCH_TOKEN = "com.wayline.gps.tracking.extra.START_DISPATCH_TOKEN"

        internal fun parseStartRequestFromIntent(intent: Intent): TrackingStartRequest? {
            val sessionId = intent.getStringExtra(EXTRA_SESSION_ID)?.trim().orEmpty()
            if (sessionId.isEmpty()) {
                return null
            }
            val sessionName = intent.getStringExtra(EXTRA_SESSION_NAME)
                ?.trim()
                ?.takeIf { it.isNotEmpty() }
                ?: TrackingStartRequest.DEFAULT_SESSION_NAME
            val sourceWire = intent.getStringExtra(EXTRA_SESSION_SOURCE)
                ?: TrackingSessionSource.GPS.wireValue
            val source = runCatching { TrackingSessionSource.fromWireValue(sourceWire) }
                .getOrDefault(TrackingSessionSource.GPS)
            val intervalMs = intent.getLongExtra(
                EXTRA_INTERVAL_MS,
                LocationEngineConfig.DEFAULT_INTERVAL_MILLIS
            )
            val minUpdateIntervalMs = intent.getLongExtra(
                EXTRA_MIN_UPDATE_INTERVAL_MS,
                minOf(LocationEngineConfig.DEFAULT_MIN_UPDATE_INTERVAL_MILLIS, intervalMs)
            )
            val maxUpdateDelayMs = intent.getLongExtra(
                EXTRA_MAX_UPDATE_DELAY_MS,
                0L
            )
            val minDistanceMeters = intent.getFloatExtra(
                EXTRA_MIN_DISTANCE_METERS,
                LocationEngineConfig.DEFAULT_MIN_DISTANCE_METERS
            )
            val priority = intent.getIntExtra(
                EXTRA_PRIORITY,
                com.google.android.gms.location.Priority.PRIORITY_HIGH_ACCURACY
            )
            val waitForAccurateLocation = intent.getBooleanExtra(
                EXTRA_WAIT_FOR_ACCURATE_LOCATION,
                false
            )
            val createdAtMs = if (intent.hasExtra(EXTRA_CREATED_AT_MS)) {
                intent.getLongExtra(EXTRA_CREATED_AT_MS, 0L).takeIf { it > 0L }
            } else {
                null
            }

            val candidate = TrackingStartRequest(
                sessionId = sessionId,
                sessionName = sessionName,
                source = source,
                locationConfig = LocationEngineConfig(
                    intervalMillis = intervalMs,
                    minUpdateIntervalMillis = minUpdateIntervalMs,
                    maxUpdateDelayMillis = maxUpdateDelayMs,
                    minUpdateDistanceMeters = minDistanceMeters,
                    priority = priority,
                    waitForAccurateLocation = waitForAccurateLocation
                ),
                createdAtMs = createdAtMs
            )
            return runCatching { candidate.validate() }.getOrNull()
        }
    }
}
