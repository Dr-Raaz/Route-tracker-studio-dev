package com.wayline.gps.tracking.location

import android.content.Context
import androidx.annotation.GuardedBy
import com.google.android.gms.location.Granularity
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/**
 * Unified native Fused Location engine responsible for configuring high-accuracy updates,
 * reconciling multiple independent consumers onto one active location request, forwarding raw
 * measurements, handling availability/permission errors, and unregistering callbacks on final stop.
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
    private val consumerMutex = Mutex()

    @GuardedBy("lock")
    private var state: LocationEngineState = LocationEngineState.IDLE

    @GuardedBy("lock")
    private var activeSubscription: LocationClientSubscription? = null

    @GuardedBy("lock")
    private var generation: Long = 0L

    @GuardedBy("lock")
    private var primaryListener: LocationEngineListener? = null

    @GuardedBy("lock")
    private val additionalListeners = linkedSetOf<LocationEngineListener>()

    @GuardedBy("lock")
    private val consumerConfigs = linkedMapOf<TrackingConsumerId, LocationEngineConfig>()

    @GuardedBy("lock")
    private var legacyStartConfig: LocationEngineConfig? = null

    @GuardedBy("lock")
    private var activeMergedConfig: LocationEngineConfig? = null

    /** Replaces the legacy listener without affecting independently registered observers. */
    fun setListener(listener: LocationEngineListener?) {
        synchronized(lock) {
            primaryListener = listener
        }
    }

    /** Adds an observer without replacing the route controller's primary listener. */
    fun addListener(listener: LocationEngineListener): AutoCloseable {
        synchronized(lock) {
            additionalListeners.add(listener)
        }
        return AutoCloseable {
            synchronized(lock) {
                additionalListeners.remove(listener)
            }
        }
    }

    private fun listenersSnapshotLocked(): List<LocationEngineListener> = buildList {
        primaryListener?.let(::add)
        addAll(additionalListeners)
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

    fun getActiveMergedConfig(): LocationEngineConfig? {
        synchronized(lock) {
            return activeMergedConfig
        }
    }

    fun getActiveConsumerIds(): Set<TrackingConsumerId> {
        synchronized(lock) {
            return consumerConfigs.keys.toSet()
        }
    }

    fun areLocationServicesEnabled(): Boolean = settingsInspector.isLocationEnabled()

    fun hasFineLocationPermission(): Boolean = permissionChecker.hasFineLocationPermission()

    fun currentLocationPrecision(): String {
        return when {
            !permissionChecker.hasLocationPermission() -> "none"
            permissionChecker.hasFineLocationPermission() -> "fine"
            else -> "coarse"
        }
    }

    private fun resolvePermissionSafeConfig(config: LocationEngineConfig): LocationEngineConfig {
        if (permissionChecker.hasLocationPermission() && !permissionChecker.hasFineLocationPermission()) {
            return config.copy(
                granularity = Granularity.GRANULARITY_PERMISSION_LEVEL,
                waitForAccurateLocation = false
            ).validate()
        }
        return config
    }

    /**
     * Registers or updates an independent location consumer ([TrackingConsumerId]).
     * Starts Play Services once when idle, or reconciles and updates the single active
     * request in place when another consumer is already active.
     */
    suspend fun acquireConsumer(
        consumerId: TrackingConsumerId,
        config: LocationEngineConfig = LocationEngineConfig()
    ): LocationEngineStartResult {
        val requestedConfig = try {
            config.validate()
        } catch (invalid: IllegalArgumentException) {
            val error = LocationEngineError.InvalidConfiguration(
                message = invalid.message ?: "Invalid location engine configuration.",
                cause = invalid
            )
            emitError(error)
            return LocationEngineStartResult.Rejected(error)
        }

        return consumerMutex.withLock {
            if (!permissionChecker.hasLocationPermission()) {
                val error = LocationEngineError.PermissionDenied(
                    "Location permission (ACCESS_FINE_LOCATION or ACCESS_COARSE_LOCATION) is not granted."
                )
                val shouldTransitionToError = synchronized(lock) {
                    state != LocationEngineState.ACTIVE && state != LocationEngineState.STARTING
                }
                val listenerSnapshot = synchronized(lock) {
                    if (shouldTransitionToError) {
                        setStateLocked(LocationEngineState.ERROR)
                    }
                    listenersSnapshotLocked()
                }
                if (shouldTransitionToError) {
                    listenerSnapshot.forEach { it.onStateChanged(LocationEngineState.ERROR) }
                }
                listenerSnapshot.forEach { it.onError(error) }
                return@withLock LocationEngineStartResult.Rejected(error)
            }

            val existingSubscription: LocationClientSubscription?
            val existingGeneration: Long
            val prevConsumerConfig: LocationEngineConfig?
            val effectiveMergedConfig: LocationEngineConfig
            val alreadyMatches: Boolean
            val isEngineRunning: Boolean

            synchronized(lock) {
                isEngineRunning = state == LocationEngineState.ACTIVE && activeSubscription != null
                existingSubscription = activeSubscription
                existingGeneration = generation
                prevConsumerConfig = consumerConfigs[consumerId]
                val candidate = LinkedHashMap(consumerConfigs).apply {
                    put(consumerId, requestedConfig)
                }
                val allConfigs = buildList {
                    addAll(candidate.values)
                    legacyStartConfig?.let(::add)
                }
                effectiveMergedConfig = resolvePermissionSafeConfig(LocationEngineConfig.merge(allConfigs))
                alreadyMatches = isEngineRunning && effectiveMergedConfig == activeMergedConfig
                if (alreadyMatches) {
                    consumerConfigs[consumerId] = requestedConfig
                }
            }

            if (isEngineRunning && existingSubscription != null) {
                if (alreadyMatches) {
                    return@withLock LocationEngineStartResult.Started(
                        config = effectiveMergedConfig,
                        locationServicesEnabled = settingsInspector.isLocationEnabled()
                    )
                }
                val updateResult = try {
                    existingSubscription.updateConfig(effectiveMergedConfig)
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (t: Throwable) {
                    Result.failure(t)
                }

                if (updateResult.isFailure) {
                    val failure = updateResult.exceptionOrNull()
                    val error = if (failure is SecurityException) {
                        LocationEngineError.PermissionDenied(
                            message = failure.message ?: "Location permission denied while updating location request.",
                            cause = failure
                        )
                    } else {
                        LocationEngineError.ProviderFailure(
                            message = failure?.message ?: "Failed to update FusedLocationProviderClient request.",
                            cause = failure
                        )
                    }
                    emitError(error)
                    return@withLock LocationEngineStartResult.Rejected(error)
                }

                var stoppedConcurrently = false
                synchronized(lock) {
                    if (generation != existingGeneration || state != LocationEngineState.ACTIVE) {
                        stoppedConcurrently = true
                    } else {
                        consumerConfigs[consumerId] = requestedConfig
                        activeMergedConfig = effectiveMergedConfig
                    }
                }
                if (!stoppedConcurrently) {
                    return@withLock LocationEngineStartResult.Started(
                        config = effectiveMergedConfig,
                        locationServicesEnabled = settingsInspector.isLocationEnabled()
                    )
                }
                // Engine stopped while updating; fall through cleanly to fresh start.
            }

            synchronized(lock) {
                consumerConfigs[consumerId] = requestedConfig
            }
            val startResult = startInternal(
                effectiveConfig = effectiveMergedConfig,
                isConsumerManaged = true
            )
            if (startResult is LocationEngineStartResult.Rejected) {
                synchronized(lock) {
                    if (prevConsumerConfig != null) {
                        consumerConfigs[consumerId] = prevConsumerConfig
                    } else {
                        consumerConfigs.remove(consumerId)
                    }
                }
            }
            startResult
        }
    }

    /**
     * Releases an active consumer. If other consumers remain, reconfigures Play Services in place
     * to match the remaining consumers. Stops Play Services only when the last consumer exits.
     */
    suspend fun releaseConsumer(consumerId: TrackingConsumerId): LocationEngineConfig? {
        return consumerMutex.withLock {
            val remainingMerged: LocationEngineConfig?
            val subscription: LocationClientSubscription?
            val capturedGen: Long
            val shouldReconfigure: Boolean

            synchronized(lock) {
                consumerConfigs.remove(consumerId)
                val remaining = buildList {
                    addAll(consumerConfigs.values)
                    legacyStartConfig?.let(::add)
                }
                if (remaining.isEmpty()) {
                    remainingMerged = null
                    subscription = null
                    capturedGen = generation
                    shouldReconfigure = false
                } else {
                    remainingMerged = resolvePermissionSafeConfig(LocationEngineConfig.merge(remaining))
                    subscription = activeSubscription
                    capturedGen = generation
                    shouldReconfigure = state == LocationEngineState.ACTIVE &&
                        subscription != null &&
                        remainingMerged != activeMergedConfig
                }
            }

            if (remainingMerged == null) {
                stop()
                return@withLock null
            }

            if (shouldReconfigure && subscription != null) {
                val res = try {
                    subscription.updateConfig(remainingMerged)
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (t: Throwable) {
                    Result.failure(t)
                }
                if (res.isSuccess) {
                    synchronized(lock) {
                        if (generation == capturedGen && state == LocationEngineState.ACTIVE) {
                            activeMergedConfig = remainingMerged
                        }
                    }
                } else {
                    val failure = res.exceptionOrNull()
                    if (failure !is SecurityException) {
                        emitError(
                            LocationEngineError.ProviderFailure(
                                message = failure?.message ?: "Failed to shrink FusedLocationProviderClient request after consumer stop.",
                                cause = failure
                            )
                        )
                    }
                }
            } else {
                synchronized(lock) {
                    if (generation == capturedGen && state == LocationEngineState.ACTIVE) {
                        activeMergedConfig = remainingMerged
                    }
                }
            }
            remainingMerged
        }
    }

    /**
     * Re-evaluates the active merged request against current permission precision (coarse vs fine)
     * using each consumer's unclamped requested config, updating Play Services in place without
     * restarting the engine or losing consumer registrations.
     */
    suspend fun reconcileActiveRequest(): LocationEngineConfig? {
        return consumerMutex.withLock {
            val subscription: LocationClientSubscription?
            val capturedGen: Long
            val effectiveMerged: LocationEngineConfig
            val needsUpdate: Boolean

            synchronized(lock) {
                val isEngineRunning = state == LocationEngineState.ACTIVE && activeSubscription != null
                if (!isEngineRunning) {
                    return@withLock null
                }
                val activeRequested = buildList {
                    addAll(consumerConfigs.values)
                    legacyStartConfig?.let(::add)
                }
                if (activeRequested.isEmpty()) {
                    return@withLock null
                }
                effectiveMerged = resolvePermissionSafeConfig(LocationEngineConfig.merge(activeRequested))
                subscription = activeSubscription
                capturedGen = generation
                needsUpdate = effectiveMerged != activeMergedConfig
            }

            if (!needsUpdate || subscription == null) {
                return@withLock effectiveMerged
            }

            val res = try {
                subscription.updateConfig(effectiveMerged)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (t: Throwable) {
                Result.failure(t)
            }

            if (res.isSuccess) {
                synchronized(lock) {
                    if (generation == capturedGen && state == LocationEngineState.ACTIVE) {
                        activeMergedConfig = effectiveMerged
                    }
                }
                effectiveMerged
            } else {
                val failure = res.exceptionOrNull()
                if (failure !is SecurityException) {
                    emitError(
                        LocationEngineError.ProviderFailure(
                            message = failure?.message
                                ?: "Failed to reconcile FusedLocationProviderClient request after permission change.",
                            cause = failure
                        )
                    )
                }
                synchronized(lock) { activeMergedConfig }
            }
        }
    }

    suspend fun start(config: LocationEngineConfig = LocationEngineConfig()): LocationEngineStartResult {
        val requestedConfig = try {
            config.validate()
        } catch (invalid: IllegalArgumentException) {
            val error = LocationEngineError.InvalidConfiguration(
                message = invalid.message ?: "Invalid location engine configuration.",
                cause = invalid
            )
            emitError(error)
            return LocationEngineStartResult.Rejected(error)
        }
        val effectiveConfig = resolvePermissionSafeConfig(requestedConfig)
        return startInternal(
            effectiveConfig = effectiveConfig,
            isConsumerManaged = false,
            legacyRequestedConfig = requestedConfig
        )
    }

    private suspend fun startInternal(
        effectiveConfig: LocationEngineConfig,
        isConsumerManaged: Boolean,
        legacyRequestedConfig: LocationEngineConfig? = null
    ): LocationEngineStartResult {
        val validatedConfig = effectiveConfig
        val currentGeneration: Long
        var earlyRejectionError: LocationEngineError? = null
        var transitionedToError = false
        var transitionedToStarting = false
        val listenerSnapshot: List<LocationEngineListener>

        synchronized(lock) {
            listenerSnapshot = listenersSnapshotLocked()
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
                    if (!isConsumerManaged) {
                        legacyStartConfig = legacyRequestedConfig ?: effectiveConfig
                    }
                    activeMergedConfig = effectiveConfig
                    transitionedToStarting = setStateLocked(LocationEngineState.STARTING)
                }
            }
        }

        if (earlyRejectionError != null) {
            if (transitionedToError) {
                listenerSnapshot.forEach { it.onStateChanged(LocationEngineState.ERROR) }
            }
            listenerSnapshot.forEach { it.onError(earlyRejectionError!!) }
            return LocationEngineStartResult.Rejected(earlyRejectionError!!)
        }

        if (transitionedToStarting) {
            listenerSnapshot.forEach { it.onStateChanged(LocationEngineState.STARTING) }
        }

        val locationEnabled = settingsInspector.isLocationEnabled()
        if (!locationEnabled) {
            val observedAt = clockMs()
            val availabilityListeners = synchronized(lock) {
                if (generation == currentGeneration && state == LocationEngineState.STARTING) {
                    listenersSnapshotLocked()
                } else {
                    emptyList()
                }
            }
            availabilityListeners.forEach {
                it.onAvailabilityChanged(
                    LocationAvailabilityStatus(isLocationAvailable = false, observedAtMs = observedAt)
                )
                it.onError(
                    LocationEngineError.LocationServicesDisabled(
                        "Device location services are currently disabled."
                    )
                )
            }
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
        } catch (cancelled: CancellationException) {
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
            var currentListeners: List<LocationEngineListener> = emptyList()
            synchronized(lock) {
                if (generation == currentGeneration) {
                    activeSubscription = null
                    activeMergedConfig = null
                    if (!isConsumerManaged) {
                        legacyStartConfig = null
                    }
                    errorStateChanged = setStateLocked(LocationEngineState.ERROR)
                    currentListeners = listenersSnapshotLocked()
                }
            }
            if (errorStateChanged) {
                currentListeners.forEach { it.onStateChanged(LocationEngineState.ERROR) }
            }
            currentListeners.forEach { it.onError(error) }
            return LocationEngineStartResult.Rejected(error)
        }

        var stoppedDuringRegistration = false
        var activeStateChanged = false
        var activeListeners: List<LocationEngineListener> = emptyList()
        synchronized(lock) {
            if (generation != currentGeneration || state != LocationEngineState.STARTING) {
                stoppedDuringRegistration = true
            } else {
                activeSubscription = subscription
                activeMergedConfig = validatedConfig
                activeStateChanged = setStateLocked(LocationEngineState.ACTIVE)
                activeListeners = listenersSnapshotLocked()
            }
        }

        if (stoppedDuringRegistration) {
            subscription.unregister()
            return LocationEngineStartResult.Rejected(
                LocationEngineError.ProviderFailure("Location engine was stopped before registration completed.")
            )
        }

        if (activeStateChanged) {
            activeListeners.forEach { it.onStateChanged(LocationEngineState.ACTIVE) }
        }
        return LocationEngineStartResult.Started(
            config = validatedConfig,
            locationServicesEnabled = locationEnabled
        )
    }

    fun stop() {
        val subscriptionToRemove: LocationClientSubscription?
        val stoppedStateChanged: Boolean
        val currentListeners: List<LocationEngineListener>
        synchronized(lock) {
            generation += 1L
            subscriptionToRemove = activeSubscription
            activeSubscription = null
            consumerConfigs.clear()
            legacyStartConfig = null
            activeMergedConfig = null
            stoppedStateChanged = if (state != LocationEngineState.IDLE) {
                setStateLocked(LocationEngineState.STOPPED)
            } else {
                false
            }
            currentListeners = listenersSnapshotLocked()
        }
        subscriptionToRemove?.unregister()
        if (stoppedStateChanged) {
            currentListeners.forEach { it.onStateChanged(LocationEngineState.STOPPED) }
        }
    }

    private fun handleLocations(callbackGeneration: Long, measurements: List<NativeLocationMeasurement>) {
        val currentListeners = synchronized(lock) {
            if (generation != callbackGeneration || state != LocationEngineState.ACTIVE) {
                return
            }
            listenersSnapshotLocked()
        }
        if (currentListeners.isEmpty()) return

        for (measurement in measurements) {
            for (currentListener in currentListeners) {
                // A re-entrant stop() prevents subsequent observers and later measurements.
                val stillActive = synchronized(lock) {
                    generation == callbackGeneration && state == LocationEngineState.ACTIVE
                }
                if (!stillActive) return
                currentListener.onLocationMeasurement(measurement)
            }
        }
    }

    private fun handleAvailability(callbackGeneration: Long, isAvailable: Boolean) {
        val observedAt = clockMs()
        val currentListeners = synchronized(lock) {
            if (generation != callbackGeneration || state != LocationEngineState.ACTIVE) {
                return
            }
            listenersSnapshotLocked()
        }
        currentListeners.forEach {
            it.onAvailabilityChanged(
                LocationAvailabilityStatus(isLocationAvailable = isAvailable, observedAtMs = observedAt)
            )
        }
        if (!isAvailable && !settingsInspector.isLocationEnabled()) {
            val errorListeners = synchronized(lock) {
                if (generation == callbackGeneration && state == LocationEngineState.ACTIVE) {
                    listenersSnapshotLocked()
                } else {
                    emptyList()
                }
            }
            errorListeners.forEach {
                it.onError(
                    LocationEngineError.LocationServicesDisabled(
                        "Device location services were disabled while tracking."
                    )
                )
            }
        }
    }

    private fun handleAsyncFailure(callbackGeneration: Long, failure: Throwable) {
        val subscriptionToRemove: LocationClientSubscription?
        val currentListeners: List<LocationEngineListener>
        val errorStateChanged: Boolean
        synchronized(lock) {
            if (generation != callbackGeneration) {
                return
            }
            generation += 1L
            subscriptionToRemove = activeSubscription
            activeSubscription = null
            consumerConfigs.clear()
            legacyStartConfig = null
            activeMergedConfig = null
            errorStateChanged = setStateLocked(LocationEngineState.ERROR)
            currentListeners = listenersSnapshotLocked()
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
            currentListeners.forEach { it.onStateChanged(LocationEngineState.ERROR) }
        }
        currentListeners.forEach { it.onError(error) }
    }

    private fun emitError(error: LocationEngineError) {
        val currentListeners = synchronized(lock) { listenersSnapshotLocked() }
        currentListeners.forEach { it.onError(error) }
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
