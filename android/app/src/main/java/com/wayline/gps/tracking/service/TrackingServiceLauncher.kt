package com.wayline.gps.tracking.service

import android.app.ForegroundServiceStartNotAllowedException
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.core.content.ContextCompat
import com.wayline.gps.tracking.location.AndroidLocationPermissionChecker
import com.wayline.gps.tracking.location.LocationPermissionChecker

/**
 * Safely dispatches explicit start and stop commands to [WaylineLocationForegroundService],
 * surfacing permission issues and Android 12+/14+ foreground-service startup restrictions cleanly.
 */
object TrackingServiceLauncher {

    fun buildStartIntent(
        context: Context,
        request: TrackingStartRequest,
        startDispatchToken: Long? = null
    ): Intent {
        val valid = request.validate()
        return Intent(context.applicationContext, WaylineLocationForegroundService::class.java).apply {
            action = WaylineLocationForegroundService.ACTION_START_TRACKING
            putExtra(WaylineLocationForegroundService.EXTRA_SESSION_ID, valid.sessionId)
            putExtra(WaylineLocationForegroundService.EXTRA_SESSION_NAME, valid.sessionName)
            putExtra(WaylineLocationForegroundService.EXTRA_SESSION_SOURCE, valid.source.wireValue)
            putExtra(WaylineLocationForegroundService.EXTRA_INTERVAL_MS, valid.locationConfig.intervalMillis)
            putExtra(
                WaylineLocationForegroundService.EXTRA_MIN_UPDATE_INTERVAL_MS,
                valid.locationConfig.minUpdateIntervalMillis
            )
            putExtra(
                WaylineLocationForegroundService.EXTRA_MAX_UPDATE_DELAY_MS,
                valid.locationConfig.maxUpdateDelayMillis
            )
            putExtra(
                WaylineLocationForegroundService.EXTRA_MIN_DISTANCE_METERS,
                valid.locationConfig.minUpdateDistanceMeters
            )
            putExtra(WaylineLocationForegroundService.EXTRA_PRIORITY, valid.locationConfig.priority)
            putExtra(
                WaylineLocationForegroundService.EXTRA_WAIT_FOR_ACCURATE_LOCATION,
                valid.locationConfig.waitForAccurateLocation
            )
            valid.createdAtMs?.let { createdAt ->
                putExtra(WaylineLocationForegroundService.EXTRA_CREATED_AT_MS, createdAt)
            }
            if (startDispatchToken != null && startDispatchToken > 0L) {
                putExtra(WaylineLocationForegroundService.EXTRA_START_DISPATCH_TOKEN, startDispatchToken)
            }
        }
    }

    fun buildStopIntent(context: Context): Intent {
        return Intent(context.applicationContext, WaylineLocationForegroundService::class.java).apply {
            action = WaylineLocationForegroundService.ACTION_STOP_TRACKING
        }
    }

    fun startTracking(
        context: Context,
        request: TrackingStartRequest,
        permissionChecker: LocationPermissionChecker = AndroidLocationPermissionChecker(context),
        stateRegistry: TrackingServiceStateRegistry = TrackingServiceStateRegistry,
        lifecycleCoordinator: TrackingLifecycleCoordinator = TrackingLifecycleCoordinator.shared
    ): ServiceStartOutcome {
        val valid = try {
            request.validate()
        } catch (invalid: IllegalArgumentException) {
            val error = TrackingServiceError.InvalidStartRequest(
                message = invalid.message ?: "Invalid tracking start request.",
                cause = invalid
            )
            stateRegistry.update { it.copy(lastError = error) }
            return ServiceStartOutcome.InvalidRequest(error)
        }

        val current = stateRegistry.current()
        if (
            (current.phase == TrackingServicePhase.STARTING || current.phase == TrackingServicePhase.RECORDING) &&
            current.activeSessionId != null
        ) {
            return ServiceStartOutcome.AlreadyActive(current.activeSessionId)
        }

        if (!permissionChecker.hasLocationPermission()) {
            val error = TrackingServiceError.PermissionMissing(
                "Location permission is required before starting foreground location tracking."
            )
            stateRegistry.update { it.copy(lastError = error) }
            return ServiceStartOutcome.PermissionMissing(error)
        }

        val dispatchToken = lifecycleCoordinator.registerPendingStartDispatch(valid.sessionId)
        val intent = buildStartIntent(context, valid, dispatchToken)
        return try {
            ContextCompat.startForegroundService(context.applicationContext, intent)
            ServiceStartOutcome.Dispatched(valid)
        } catch (security: SecurityException) {
            lifecycleCoordinator.clearPendingStartDispatch(valid.sessionId, dispatchToken)
            val error = TrackingServiceError.PermissionMissing(
                message = security.message ?: "Foreground location permission check failed.",
                cause = security
            )
            stateRegistry.update { it.copy(phase = TrackingServicePhase.ERROR, lastError = error) }
            ServiceStartOutcome.PermissionMissing(error)
        } catch (failure: Throwable) {
            lifecycleCoordinator.clearPendingStartDispatch(valid.sessionId, dispatchToken)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
                failure is ForegroundServiceStartNotAllowedException
            ) {
                val error = TrackingServiceError.ForegroundStartNotAllowed(
                    message = failure.message ?: "Foreground service start not allowed from background.",
                    cause = failure
                )
                stateRegistry.update { it.copy(phase = TrackingServicePhase.ERROR, lastError = error) }
                ServiceStartOutcome.BackgroundStartRestricted(error)
            } else {
                val error = TrackingServiceError.LocationEngineFailure(
                    message = failure.message ?: "Failed to start tracking foreground service.",
                    cause = failure
                )
                stateRegistry.update { it.copy(phase = TrackingServicePhase.ERROR, lastError = error) }
                ServiceStartOutcome.Failed(error)
            }
        }
    }

    fun dispatchStop(
        context: Context,
        stateRegistry: TrackingServiceStateRegistry = TrackingServiceStateRegistry
    ): ServiceStopOutcome {
        val appContext = context.applicationContext
        val stopIntent = buildStopIntent(appContext)
        return try {
            if (appContext.startService(stopIntent) != null) {
                ServiceStopOutcome.Dispatched
            } else {
                ServiceStopOutcome.ServiceNotRunning
            }
        } catch (security: SecurityException) {
            val error = TrackingServiceError.PermissionMissing(
                message = security.message ?: "Permission denied while dispatching tracking stop intent.",
                cause = security
            )
            stateRegistry.update { it.copy(lastError = error) }
            ServiceStopOutcome.Failed(error)
        } catch (illegalState: IllegalStateException) {
            val error = TrackingServiceError.ForegroundStartNotAllowed(
                message = illegalState.message ?: "Background stop service dispatch not allowed in current app state.",
                cause = illegalState
            )
            stateRegistry.update { it.copy(lastError = error) }
            ServiceStopOutcome.Failed(error)
        } catch (failure: Throwable) {
            val error = TrackingServiceError.LocationEngineFailure(
                message = failure.message ?: "Failed to dispatch tracking stop intent.",
                cause = failure
            )
            stateRegistry.update { it.copy(lastError = error) }
            ServiceStopOutcome.Failed(error)
        }
    }

    fun stopTracking(
        context: Context,
        stateRegistry: TrackingServiceStateRegistry = TrackingServiceStateRegistry
    ): Boolean {
        return dispatchStop(context, stateRegistry) is ServiceStopOutcome.Dispatched
    }
}
