package com.wayline.gps.tracking.location

import android.content.Context
import androidx.annotation.GuardedBy

/**
 * Unified native Fused Location engine responsible for configuring high-accuracy updates,
 * guarding against duplicate subscriptions, forwarding raw measurements, handling
 * availability/permission errors, and unregistering callbacks cleanly on stop.
 */
class FusedLocationEngine(
    private val clientGateway: LocationClientGateway,
    private val permissionChecker: LocationPermissionChecker,
    private val settingsInspector: LocationSettingsInspector,
    private val clockMs: () -> Long = { System.currentTimeMillis() }
) {
    constructor(
        context: Context,
        clockMs: () -> Long = { System.currentTimeMillis() }
    ) : this(
        clientGateway = PlayServicesLocationClientGateway(context.applicationContext, clockMs = clockMs),
        permissionChecker = AndroidLocationPermissionChecker(context.applicationContext),
        settingsInspector = AndroidLocationSettingsInspector(context.applicationContext),
        clockMs = clockMs
    )

    private val lock = Any()

    @GuardedBy("lock")
    private var state: LocationEngineState = LocationEngineState.IDLE

    @GuardedBy("lock")
    private var activeSubscription: LocationClientSubscription? = null

    @GuardedBy("lock")
    private var generation: Long = 0L

    @GuardedBy("lock")
    private var listener: LocationEngineListener? = null

    fun setListener(listener: LocationEngineListener?) {
        synchronized(lock) {
            this.listener = listener
        }
    }

    fun getState(): LocationEngineState {
        synchronized(lock) {
            return state
        }
    }

    fun isActive(): Boolean {
        synchronized(lock) {
            return state == LocationEngineState.ACTIVE || state == LocationEngineState.STARTING
        }
    }

    suspend fun start(config: LocationEngineConfig = LocationEngineConfig()): LocationEngineStartResult {
        val validatedConfig = try {
            config.validate()
        } catch (invalid: IllegalArgumentException) {
            val error = LocationEngineError.InvalidConfiguration(
                message = invalid.message ?: "Invalid location engine configuration.",
                cause = invalid
            )
            emitError(error)
            return LocationEngineStartResult.Rejected(error)
        }

        val currentGeneration: Long
        var earlyRejectionError: LocationEngineError? = null
        var transitionedToError = false
        var transitionedToStarting = false
        val listenerSnapshot: LocationEngineListener?

        synchronized(lock) {
            listenerSnapshot = listener
            when {
                state == LocationEngineState.STARTING || state == LocationEngineState.ACTIVE -> {
                    earlyRejectionError = LocationEngineError.AlreadyRunning(
                        "Fused location engine is already running."
                    )
                    currentGeneration = generation
                }
                !permissionChecker.hasLocationPermission() -> {
                    earlyRejectionError = LocationEngineError.PermissionDenied(
                        "Location permission (ACCESS_FINE_LOCATION or ACCESS_COARSE_LOCATION) is not granted."
                    )
                    transitionedToError = setStateLocked(LocationEngineState.ERROR)
                    currentGeneration = generation
                }
                else -> {
                    generation += 1L
                    currentGeneration = generation
                    transitionedToStarting = setStateLocked(LocationEngineState.STARTING)
                }
            }
        }

        if (earlyRejectionError != null) {
            if (transitionedToError) {
                listenerSnapshot?.onStateChanged(LocationEngineState.ERROR)
            }
            listenerSnapshot?.onError(earlyRejectionError!!)
            return LocationEngineStartResult.Rejected(earlyRejectionError!!)
        }

        if (transitionedToStarting) {
            listenerSnapshot?.onStateChanged(LocationEngineState.STARTING)
        }

        val locationEnabled = settingsInspector.isLocationEnabled()
        if (!locationEnabled) {
            val observedAt = clockMs()
            val availabilityListener = synchronized(lock) {
                if (generation == currentGeneration && state == LocationEngineState.STARTING) listener else null
            }
            availabilityListener?.onAvailabilityChanged(
                LocationAvailabilityStatus(isLocationAvailable = false, observedAtMs = observedAt)
            )
            availabilityListener?.onError(
                LocationEngineError.LocationServicesDisabled(
                    "Device location services are currently disabled."
                )
            )
        }

        val registrationResult = try {
            clientGateway.registerUpdates(
                config = validatedConfig,
                onLocations = { measurements ->
                    handleLocations(currentGeneration, measurements)
                },
                onAvailability = { available ->
                    handleAvailability(currentGeneration, available)
                },
                onFailure = { failure ->
                    handleAsyncFailure(currentGeneration, failure)
                }
            )
        } catch (cancelled: kotlinx.coroutines.CancellationException) {
            stop()
            throw cancelled
        } catch (t: Throwable) {
            Result.failure(t)
        }

        val subscription = registrationResult.getOrNull()
        if (subscription == null) {
            val failure = registrationResult.exceptionOrNull()
            val error = if (failure is SecurityException) {
                LocationEngineError.PermissionDenied(
                    message = failure.message ?: "Location permission denied while registering updates.",
                    cause = failure
                )
            } else {
                LocationEngineError.ProviderFailure(
                    message = failure?.message ?: "Failed to register FusedLocationProviderClient updates.",
                    cause = failure
                )
            }
            var errorStateChanged = false
            var currentListener: LocationEngineListener? = null
            synchronized(lock) {
                if (generation == currentGeneration) {
                    activeSubscription = null
                    errorStateChanged = setStateLocked(LocationEngineState.ERROR)
                    currentListener = listener
                }
            }
            if (errorStateChanged) {
                currentListener?.onStateChanged(LocationEngineState.ERROR)
            }
            currentListener?.onError(error)
            return LocationEngineStartResult.Rejected(error)
        }

        var stoppedDuringRegistration = false
        var activeStateChanged = false
        var activeListener: LocationEngineListener? = null
        synchronized(lock) {
            if (generation != currentGeneration || state != LocationEngineState.STARTING) {
                stoppedDuringRegistration = true
            } else {
                activeSubscription = subscription
                activeStateChanged = setStateLocked(LocationEngineState.ACTIVE)
                activeListener = listener
            }
        }

        if (stoppedDuringRegistration) {
            subscription.unregister()
            return LocationEngineStartResult.Rejected(
                LocationEngineError.ProviderFailure("Location engine was stopped before registration completed.")
            )
        }

        if (activeStateChanged) {
            activeListener?.onStateChanged(LocationEngineState.ACTIVE)
        }
        return LocationEngineStartResult.Started(
            config = validatedConfig,
            locationServicesEnabled = locationEnabled
        )
    }

    fun stop() {
        val subscriptionToRemove: LocationClientSubscription?
        val stoppedStateChanged: Boolean
        val currentListener: LocationEngineListener?
        synchronized(lock) {
            generation += 1L
            subscriptionToRemove = activeSubscription
            activeSubscription = null
            stoppedStateChanged = if (state != LocationEngineState.IDLE) {
                setStateLocked(LocationEngineState.STOPPED)
            } else {
                false
            }
            currentListener = listener
        }
        subscriptionToRemove?.unregister()
        if (stoppedStateChanged) {
            currentListener?.onStateChanged(LocationEngineState.STOPPED)
        }
    }

    private fun handleLocations(callbackGeneration: Long, measurements: List<NativeLocationMeasurement>) {
        val currentListener = synchronized(lock) {
            if (generation != callbackGeneration || state != LocationEngineState.ACTIVE) {
                return
            }
            listener
        } ?: return

        for (measurement in measurements) {
            // Re-check generation before dispatching each item in case stop() happens mid-batch.
            val stillActive = synchronized(lock) {
                generation == callbackGeneration && state == LocationEngineState.ACTIVE
            }
            if (!stillActive) return
            currentListener.onLocationMeasurement(measurement)
        }
    }

    private fun handleAvailability(callbackGeneration: Long, isAvailable: Boolean) {
        val observedAt = clockMs()
        val currentListener = synchronized(lock) {
            if (generation != callbackGeneration || state != LocationEngineState.ACTIVE) {
                return
            }
            listener
        }
        currentListener?.onAvailabilityChanged(
            LocationAvailabilityStatus(isLocationAvailable = isAvailable, observedAtMs = observedAt)
        )
        if (!isAvailable && !settingsInspector.isLocationEnabled()) {
            val errorListener = synchronized(lock) {
                if (generation == callbackGeneration && state == LocationEngineState.ACTIVE) listener else null
            }
            errorListener?.onError(
                LocationEngineError.LocationServicesDisabled(
                    "Device location services were disabled while tracking."
                )
            )
        }
    }

    private fun handleAsyncFailure(callbackGeneration: Long, failure: Throwable) {
        val subscriptionToRemove: LocationClientSubscription?
        val currentListener: LocationEngineListener?
        val errorStateChanged: Boolean
        synchronized(lock) {
            if (generation != callbackGeneration) {
                return
            }
            generation += 1L
            subscriptionToRemove = activeSubscription
            activeSubscription = null
            errorStateChanged = setStateLocked(LocationEngineState.ERROR)
            currentListener = listener
        }
        subscriptionToRemove?.unregister()

        val error = if (failure is SecurityException) {
            LocationEngineError.PermissionDenied(
                message = failure.message ?: "Location permission revoked during active tracking.",
                cause = failure
            )
        } else {
            LocationEngineError.ProviderFailure(
                message = failure.message ?: "Location provider failure occurred.",
                cause = failure
            )
        }
        if (errorStateChanged) {
            currentListener?.onStateChanged(LocationEngineState.ERROR)
        }
        currentListener?.onError(error)
    }

    private fun emitError(error: LocationEngineError) {
        val currentListener = synchronized(lock) { listener }
        currentListener?.onError(error)
    }

    @GuardedBy("lock")
    private fun setStateLocked(newState: LocationEngineState): Boolean {
        if (state == newState) {
            return false
        }
        state = newState
        return true
    }
}
