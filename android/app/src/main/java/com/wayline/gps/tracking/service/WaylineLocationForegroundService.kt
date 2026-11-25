package com.wayline.gps.tracking.service

import android.app.ForegroundServiceStartNotAllowedException
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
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
import kotlinx.coroutines.runBlocking

/**
 * Android Foreground Service owning the unified native FusedLocationProvider GPS engine
 * and persisting fixes to Room independently of the Capacitor WebView.
 *
 * Returns [START_STICKY] only as a best-effort recovery aid after process termination;
 * OS delivery and restart guarantees are never assumed.
 */
class WaylineLocationForegroundService : Service() {

    private lateinit var serviceScope: CoroutineScope
    private lateinit var notificationManager: TrackingNotificationManager
    private lateinit var permissionChecker: LocationPermissionChecker
    private lateinit var locationEngine: FusedLocationEngine
    private lateinit var controller: TrackingServiceController

    override fun onCreate() {
        super.onCreate()
        serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        notificationManager = TrackingNotificationManager(applicationContext)
        permissionChecker = AndroidLocationPermissionChecker(applicationContext)
        locationEngine = FusedLocationEngine(applicationContext)
        controller = TrackingServiceController(
            repository = TrackingRepository.create(applicationContext),
            locationEngine = locationEngine,
            permissionChecker = permissionChecker,
            serviceScope = serviceScope,
            stateRegistry = TrackingServiceStateRegistry,
            onNotificationUpdate = { sessionName, sampleCount, isLocationAvailable ->
                notificationManager.updateNotificationIfPermitted(
                    sessionName = sessionName,
                    sampleCount = sampleCount,
                    isLocationAvailable = isLocationAvailable
                )
            },
            onFatalInterruption = { error ->
                Log.w(TAG, "Native tracking interrupted cleanly: ${error.message}", error.cause)
                ServiceCompat.stopForeground(this@WaylineLocationForegroundService, ServiceCompat.STOP_FOREGROUND_REMOVE)
                stopSelf()
            }
        )
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent == null) {
            return handleStickyRestart(startId)
        }

        return when (intent.action) {
            ACTION_STOP_TRACKING -> {
                serviceScope.launch {
                    controller.stopSession(TrackingSessionStatus.COMPLETED)
                    ServiceCompat.stopForeground(
                        this@WaylineLocationForegroundService,
                        ServiceCompat.STOP_FOREGROUND_REMOVE
                    )
                    stopSelfResult(startId)
                }
                START_NOT_STICKY
            }

            ACTION_START_TRACKING -> handleStartTracking(intent, startId)

            else -> {
                val invalidError = TrackingServiceError.InvalidStartRequest(
                    "Unsupported service action '${intent.action}'."
                )
                Log.w(TAG, invalidError.message)
                TrackingServiceStateRegistry.update { it.copy(lastError = invalidError) }
                if (!isControllerActive()) {
                    stopSelfResult(startId)
                    START_NOT_STICKY
                } else {
                    START_STICKY
                }
            }
        }
    }

    private fun handleStartTracking(intent: Intent, startId: Int): Int {
        if (!permissionChecker.hasLocationPermission()) {
            val permissionError = TrackingServiceError.PermissionMissing(
                "Cannot start location foreground service without ACCESS_FINE_LOCATION or ACCESS_COARSE_LOCATION."
            )
            Log.e(TAG, permissionError.message)
            TrackingServiceStateRegistry.update {
                it.copy(
                    phase = if (isControllerActive()) it.phase else TrackingServicePhase.ERROR,
                    lastError = permissionError
                )
            }
            if (!isControllerActive()) {
                stopSelfResult(startId)
                return START_NOT_STICKY
            }
            return START_STICKY
        }

        val request = parseStartRequest(intent)
        val alreadyActive = isControllerActive()
        if (!alreadyActive) {
            val startedForeground = promoteToForegroundOrFail(
                sessionName = request?.sessionName,
                startId = startId
            )
            if (!startedForeground) {
                return START_NOT_STICKY
            }
        }

        if (request == null) {
            val invalidError = TrackingServiceError.InvalidStartRequest(
                "Missing or invalid tracking session start extras."
            )
            Log.w(TAG, invalidError.message)
            TrackingServiceStateRegistry.update { it.copy(lastError = invalidError) }
            if (!alreadyActive) {
                ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
                stopSelfResult(startId)
                return START_NOT_STICKY
            }
            return START_STICKY
        }

        serviceScope.launch {
            when (val outcome = controller.startSession(request)) {
                is SessionStartOutcome.Started -> {
                    // Actively recording; foreground notification already established.
                }
                is SessionStartOutcome.AlreadyActiveSameSession -> {
                    Log.d(TAG, "Ignoring duplicate start for active session '${outcome.sessionId}'.")
                }
                is SessionStartOutcome.AlreadyActiveDifferentSession -> {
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
                is SessionStartOutcome.InvalidRequest -> {
                    Log.w(TAG, outcome.error.message)
                    if (!isControllerActive()) {
                        ServiceCompat.stopForeground(
                            this@WaylineLocationForegroundService,
                            ServiceCompat.STOP_FOREGROUND_REMOVE
                        )
                        stopSelfResult(startId)
                    }
                }
                is SessionStartOutcome.Failed -> {
                    Log.e(TAG, "Native tracking failed to start: ${outcome.error.message}", outcome.error.cause)
                    if (!isControllerActive()) {
                        ServiceCompat.stopForeground(
                            this@WaylineLocationForegroundService,
                            ServiceCompat.STOP_FOREGROUND_REMOVE
                        )
                        stopSelfResult(startId)
                    }
                }
            }
        }

        return START_STICKY
    }

    private fun handleStickyRestart(startId: Int): Int {
        if (!permissionChecker.hasLocationPermission()) {
            val error = TrackingServiceError.PermissionMissing(
                "Skipping sticky restart recovery because location permission is not granted."
            )
            Log.w(TAG, error.message)
            TrackingServiceStateRegistry.update {
                it.copy(phase = TrackingServicePhase.ERROR, lastError = error)
            }
            stopSelfResult(startId)
            return START_NOT_STICKY
        }

        if (!promoteToForegroundOrFail(sessionName = null, startId = startId)) {
            return START_NOT_STICKY
        }

        serviceScope.launch {
            val outcome = controller.recoverUnfinishedRecordingSession()
            if (outcome !is SessionStartOutcome.Started && !isControllerActive()) {
                ServiceCompat.stopForeground(
                    this@WaylineLocationForegroundService,
                    ServiceCompat.STOP_FOREGROUND_REMOVE
                )
                stopSelfResult(startId)
            }
        }
        return START_STICKY
    }

    private fun promoteToForegroundOrFail(sessionName: String?, startId: Int): Boolean {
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
            stopSelfResult(startId)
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
            stopSelfResult(startId)
            false
        }
    }

    private fun parseStartRequest(intent: Intent): TrackingStartRequest? {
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
        val minDistanceMeters = intent.getFloatExtra(
            EXTRA_MIN_DISTANCE_METERS,
            LocationEngineConfig.DEFAULT_MIN_DISTANCE_METERS
        )
        val priority = intent.getIntExtra(
            EXTRA_PRIORITY,
            com.google.android.gms.location.Priority.PRIORITY_HIGH_ACCURACY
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
                minUpdateDistanceMeters = minDistanceMeters,
                priority = priority
            ),
            createdAtMs = createdAtMs
        )
        return runCatching { candidate.validate() }.getOrNull()
    }

    private fun isControllerActive(): Boolean {
        val currentPhase = controller.getPhase()
        return currentPhase == TrackingServicePhase.STARTING || currentPhase == TrackingServicePhase.RECORDING
    }

    override fun onDestroy() {
        val pendingInterruptedSession = controller.beginImmediateTeardown()
        if (pendingInterruptedSession != null) {
            runCatching {
                runBlocking(Dispatchers.IO) {
                    controller.handleServiceDestroyed()
                }
            }
        }
        serviceScope.cancel()
        super.onDestroy()
    }

    companion object {
        private const val TAG = "WaylineLocationFGS"

        const val ACTION_START_TRACKING = "com.wayline.gps.tracking.action.START"
        const val ACTION_STOP_TRACKING = "com.wayline.gps.tracking.action.STOP"

        const val EXTRA_SESSION_ID = "com.wayline.gps.tracking.extra.SESSION_ID"
        const val EXTRA_SESSION_NAME = "com.wayline.gps.tracking.extra.SESSION_NAME"
        const val EXTRA_SESSION_SOURCE = "com.wayline.gps.tracking.extra.SESSION_SOURCE"
        const val EXTRA_INTERVAL_MS = "com.wayline.gps.tracking.extra.INTERVAL_MS"
        const val EXTRA_MIN_UPDATE_INTERVAL_MS = "com.wayline.gps.tracking.extra.MIN_UPDATE_INTERVAL_MS"
        const val EXTRA_MIN_DISTANCE_METERS = "com.wayline.gps.tracking.extra.MIN_DISTANCE_METERS"
        const val EXTRA_PRIORITY = "com.wayline.gps.tracking.extra.PRIORITY"
        const val EXTRA_CREATED_AT_MS = "com.wayline.gps.tracking.extra.CREATED_AT_MS"
    }
}
