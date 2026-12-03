package com.wayline.gps.tracking.location

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class FusedLocationEngineTest {

    @Test
    fun startAndStopLifecycleRegistersOnceAndUnregistersCleanly() = runTest {
        val gateway = FakeLocationClientGateway()
        val engine = FusedLocationEngine(
            clientGateway = gateway,
            permissionChecker = FixedPermissionChecker(granted = true),
            settingsInspector = FixedSettingsInspector(enabled = true),
            clockMs = { 1_760_000_000_000L }
        )

        val measurements = mutableListOf<NativeLocationMeasurement>()
        val states = mutableListOf<LocationEngineState>()
        engine.setListener(object : LocationEngineListener {
            override fun onLocationMeasurement(measurement: NativeLocationMeasurement) {
                measurements.add(measurement)
            }

            override fun onStateChanged(state: LocationEngineState) {
                states.add(state)
            }
        })

        val result = engine.start(LocationEngineConfig(intervalMillis = 5_000L, minUpdateDistanceMeters = 3f))
        assertTrue(result is LocationEngineStartResult.Started)
        assertTrue(engine.isActive())
        assertEquals(1, gateway.registerCount)
        assertEquals(0, gateway.unregisterCount)
        assertEquals(5_000L, gateway.lastConfig?.intervalMillis)
        assertEquals(3f, gateway.lastConfig?.minUpdateDistanceMeters)

        gateway.emitLocation(sampleMeasurement(lat = 37.8049, lng = -122.4440, timestampMs = 1_760_000_005_000L))
        assertEquals(1, measurements.size)

        engine.stop()
        assertFalse(engine.isActive())
        assertEquals(LocationEngineState.STOPPED, engine.getState())
        assertEquals(1, gateway.unregisterCount)

        // Late callback after stop must be ignored cleanly
        gateway.emitLocation(sampleMeasurement(lat = 37.8050, lng = -122.4441, timestampMs = 1_760_000_010_000L))
        assertEquals(1, measurements.size)
        assertEquals(
            listOf(LocationEngineState.STARTING, LocationEngineState.ACTIVE, LocationEngineState.STOPPED),
            states
        )
    }

    @Test
    fun duplicateStartIsRejectedWithoutRegisteringSecondSubscription() = runTest {
        val gateway = FakeLocationClientGateway()
        val engine = FusedLocationEngine(
            clientGateway = gateway,
            permissionChecker = FixedPermissionChecker(granted = true),
            settingsInspector = FixedSettingsInspector(enabled = true)
        )
        val errors = mutableListOf<LocationEngineError>()
        engine.setListener(object : LocationEngineListener {
            override fun onLocationMeasurement(measurement: NativeLocationMeasurement) {}
            override fun onError(error: LocationEngineError) {
                errors.add(error)
            }
        })

        assertTrue(engine.start() is LocationEngineStartResult.Started)
        val second = engine.start()

        assertTrue(second is LocationEngineStartResult.Rejected)
        assertTrue((second as LocationEngineStartResult.Rejected).error is LocationEngineError.AlreadyRunning)
        assertEquals(1, gateway.registerCount)
        assertEquals(1, errors.size)
        assertTrue(errors.single() is LocationEngineError.AlreadyRunning)
    }

    @Test
    fun missingPermissionPreventsRegistrationAndReportsPermissionDenied() = runTest {
        val gateway = FakeLocationClientGateway()
        val engine = FusedLocationEngine(
            clientGateway = gateway,
            permissionChecker = FixedPermissionChecker(granted = false),
            settingsInspector = FixedSettingsInspector(enabled = true)
        )
        val errors = mutableListOf<LocationEngineError>()
        engine.setListener(object : LocationEngineListener {
            override fun onLocationMeasurement(measurement: NativeLocationMeasurement) {}
            override fun onError(error: LocationEngineError) {
                errors.add(error)
            }
        })

        val result = engine.start()

        assertTrue(result is LocationEngineStartResult.Rejected)
        assertTrue((result as LocationEngineStartResult.Rejected).error is LocationEngineError.PermissionDenied)
        assertEquals(0, gateway.registerCount)
        assertEquals(LocationEngineState.ERROR, engine.getState())
        assertTrue(errors.single() is LocationEngineError.PermissionDenied)
    }

    @Test
    fun disabledLocationServicesAndAvailabilityChangesAreReported() = runTest {
        val gateway = FakeLocationClientGateway()
        val settings = FixedSettingsInspector(enabled = false)
        val engine = FusedLocationEngine(
            clientGateway = gateway,
            permissionChecker = FixedPermissionChecker(granted = true),
            settingsInspector = settings,
            clockMs = { 5_000L }
        )
        val availabilityEvents = mutableListOf<LocationAvailabilityStatus>()
        val errors = mutableListOf<LocationEngineError>()
        engine.setListener(object : LocationEngineListener {
            override fun onLocationMeasurement(measurement: NativeLocationMeasurement) {}
            override fun onAvailabilityChanged(status: LocationAvailabilityStatus) {
                availabilityEvents.add(status)
            }

            override fun onError(error: LocationEngineError) {
                errors.add(error)
            }
        })

        val start = engine.start()
        assertTrue(start is LocationEngineStartResult.Started)
        assertFalse((start as LocationEngineStartResult.Started).locationServicesEnabled)
        assertEquals(listOf(LocationAvailabilityStatus(false, 5_000L)), availabilityEvents)
        assertTrue(errors.any { it is LocationEngineError.LocationServicesDisabled })

        // Play Services flips availability back to true when user enables GPS
        settings.enabled = true
        gateway.emitAvailability(true)
        assertEquals(2, availabilityEvents.size)
        assertTrue(availabilityEvents.last().isLocationAvailable)
    }

    @Test
    fun runtimePermissionRevocationUnregistersAndMovesToErrorState() = runTest {
        val gateway = FakeLocationClientGateway()
        val engine = FusedLocationEngine(
            clientGateway = gateway,
            permissionChecker = FixedPermissionChecker(granted = true),
            settingsInspector = FixedSettingsInspector(enabled = true)
        )
        val errors = mutableListOf<LocationEngineError>()
        engine.setListener(object : LocationEngineListener {
            override fun onLocationMeasurement(measurement: NativeLocationMeasurement) {}
            override fun onError(error: LocationEngineError) {
                errors.add(error)
            }
        })

        assertTrue(engine.start() is LocationEngineStartResult.Started)
        gateway.emitFailure(SecurityException("Permission revoked"))

        assertEquals(1, gateway.unregisterCount)
        assertEquals(LocationEngineState.ERROR, engine.getState())
        assertFalse(engine.isActive())
        assertTrue(errors.single() is LocationEngineError.PermissionDenied)
    }

    @Test
    fun stopDuringInFlightRegistrationImmediatelyUnregistersCompletedSubscription() = runTest {
        val gate = CompletableDeferred<Unit>()
        val gateway = FakeLocationClientGateway(registrationGate = gate)
        val engine = FusedLocationEngine(
            clientGateway = gateway,
            permissionChecker = FixedPermissionChecker(granted = true),
            settingsInspector = FixedSettingsInspector(enabled = true)
        )

        var startResult: LocationEngineStartResult? = null
        val startJob = launch {
            startResult = engine.start()
        }
        testScheduler.runCurrent()

        assertEquals(LocationEngineState.STARTING, engine.getState())
        engine.stop()
        assertEquals(LocationEngineState.STOPPED, engine.getState())

        gate.complete(Unit)
        startJob.join()

        assertTrue(startResult is LocationEngineStartResult.Rejected)
        assertEquals(1, gateway.registerCount)
        assertEquals(1, gateway.unregisterCount)
        assertFalse(engine.isActive())
    }

    @Test
    fun listenerReentryIntoStopAndGetStateInsideCallbacksDoesNotDeadlock() = runTest {
        val gateway = FakeLocationClientGateway()
        val engine = FusedLocationEngine(
            clientGateway = gateway,
            permissionChecker = FixedPermissionChecker(granted = true),
            settingsInspector = FixedSettingsInspector(enabled = true)
        )
        val statesSeen = mutableListOf<LocationEngineState>()
        var stoppedOnFirstMeasurement = false
        engine.setListener(object : LocationEngineListener {
            override fun onStateChanged(state: LocationEngineState) {
                statesSeen.add(engine.getState())
            }

            override fun onLocationMeasurement(measurement: NativeLocationMeasurement) {
                // Re-enter engine.stop() and engine.getState() from inside measurement callback
                engine.stop()
                stoppedOnFirstMeasurement = (engine.getState() == LocationEngineState.STOPPED)
            }
        })

        assertTrue(engine.start() is LocationEngineStartResult.Started)
        gateway.emitBatch(
            listOf(
                sampleMeasurement(37.8049, -122.4440, 1_000L),
                sampleMeasurement(37.8050, -122.4441, 2_000L) // Second item must be skipped mid-batch after stop()
            )
        )

        assertTrue(stoppedOnFirstMeasurement)
        assertEquals(1, gateway.unregisterCount)
        assertEquals(
            listOf(LocationEngineState.STARTING, LocationEngineState.ACTIVE, LocationEngineState.STOPPED),
            statesSeen
        )
    }

    @Test
    fun invalidConfigurationAndProviderRegistrationFailureReportExpectedErrors() = runTest {
        val gateway = FakeLocationClientGateway(
            registrationError = IllegalStateException("Play Services binder unavailable")
        )
        val engine = FusedLocationEngine(
            clientGateway = gateway,
            permissionChecker = FixedPermissionChecker(granted = true),
            settingsInspector = FixedSettingsInspector(enabled = true)
        )
        val errors = mutableListOf<LocationEngineError>()
        engine.setListener(object : LocationEngineListener {
            override fun onLocationMeasurement(measurement: NativeLocationMeasurement) {}
            override fun onError(error: LocationEngineError) {
                errors.add(error)
            }
        })

        val invalidStart = engine.start(LocationEngineConfig(intervalMillis = 0L))
        assertTrue(invalidStart is LocationEngineStartResult.Rejected)
        assertTrue((invalidStart as LocationEngineStartResult.Rejected).error is LocationEngineError.InvalidConfiguration)
        assertEquals(0, gateway.registerCount)

        val failedReg = engine.start(LocationEngineConfig())
        assertTrue(failedReg is LocationEngineStartResult.Rejected)
        assertTrue((failedReg as LocationEngineStartResult.Rejected).error is LocationEngineError.ProviderFailure)
        assertEquals(LocationEngineState.ERROR, engine.getState())

        // Reset via stop() and verify async non-security ProviderFailure also unregisters
        engine.stop()
        val healthyGateway = FakeLocationClientGateway()
        val healthyEngine = FusedLocationEngine(
            clientGateway = healthyGateway,
            permissionChecker = FixedPermissionChecker(granted = true),
            settingsInspector = FixedSettingsInspector(enabled = true)
        )
        val asyncErrors = mutableListOf<LocationEngineError>()
        healthyEngine.setListener(object : LocationEngineListener {
            override fun onLocationMeasurement(measurement: NativeLocationMeasurement) {}
            override fun onError(error: LocationEngineError) {
                asyncErrors.add(error)
            }
        })
        assertTrue(healthyEngine.start() is LocationEngineStartResult.Started)
        healthyGateway.emitFailure(IllegalStateException("Provider crashed"))
        assertEquals(1, healthyGateway.unregisterCount)
        assertTrue(asyncErrors.single() is LocationEngineError.ProviderFailure)
    }

    @Test
    fun additionalObserverReceivesFixesWithoutReplacingPrimaryAndCanUnregister() = runTest {
        val gateway = FakeLocationClientGateway()
        val engine = FusedLocationEngine(
            clientGateway = gateway,
            permissionChecker = FixedPermissionChecker(granted = true),
            settingsInspector = FixedSettingsInspector(enabled = true)
        )
        val primarySamples = mutableListOf<NativeLocationMeasurement>()
        val observerSamples = mutableListOf<NativeLocationMeasurement>()
        engine.setListener(object : LocationEngineListener {
            override fun onLocationMeasurement(measurement: NativeLocationMeasurement) {
                primarySamples.add(measurement)
            }
        })
        val observer = engine.addListener(object : LocationEngineListener {
            override fun onLocationMeasurement(measurement: NativeLocationMeasurement) {
                observerSamples.add(measurement)
            }
        })

        assertTrue(engine.start() is LocationEngineStartResult.Started)
        val first = sampleMeasurement(37.8049, -122.4440, 1_000L)
        gateway.emitLocation(first)
        assertEquals(listOf(first), primarySamples)
        assertEquals(listOf(first), observerSamples)

        observer.close()
        val second = sampleMeasurement(37.8050, -122.4441, 2_000L)
        gateway.emitLocation(second)
        assertEquals(listOf(first, second), primarySamples)
        assertEquals(listOf(first), observerSamples)
        assertEquals(1, gateway.registerCount)
    }

    private class FixedPermissionChecker(var granted: Boolean) : LocationPermissionChecker {
        override fun hasLocationPermission(): Boolean = granted
    }

    private class FixedSettingsInspector(var enabled: Boolean) : LocationSettingsInspector {
        override fun isLocationEnabled(): Boolean = enabled
    }

    private class FakeLocationClientGateway(
        private val registrationGate: CompletableDeferred<Unit>? = null,
        private val registrationError: Throwable? = null
    ) : LocationClientGateway {
        var registerCount = 0
        var unregisterCount = 0
        var lastConfig: LocationEngineConfig? = null
        private var onLocationsCb: ((List<NativeLocationMeasurement>) -> Unit)? = null
        private var onAvailabilityCb: ((Boolean) -> Unit)? = null
        private var onFailureCb: ((Throwable) -> Unit)? = null

        override suspend fun registerUpdates(
            config: LocationEngineConfig,
            onLocations: (List<NativeLocationMeasurement>) -> Unit,
            onAvailability: (Boolean) -> Unit,
            onFailure: (Throwable) -> Unit
        ): Result<LocationClientSubscription> {
            registerCount += 1
            lastConfig = config
            registrationGate?.await()
            registrationError?.let { return Result.failure(it) }
            onLocationsCb = onLocations
            onAvailabilityCb = onAvailability
            onFailureCb = onFailure
            return Result.success(
                object : LocationClientSubscription {
                    override fun unregister() {
                        unregisterCount += 1
                    }
                }
            )
        }

        fun emitLocation(measurement: NativeLocationMeasurement) {
            onLocationsCb?.invoke(listOf(measurement))
        }

        fun emitBatch(measurements: List<NativeLocationMeasurement>) {
            onLocationsCb?.invoke(measurements)
        }

        fun emitAvailability(available: Boolean) {
            onAvailabilityCb?.invoke(available)
        }

        fun emitFailure(error: Throwable) {
            onFailureCb?.invoke(error)
        }
    }

    private fun sampleMeasurement(lat: Double, lng: Double, timestampMs: Long) = NativeLocationMeasurement(
        latitude = lat,
        longitude = lng,
        timestampMs = timestampMs,
        capturedAtMs = timestampMs,
        elapsedRealtimeNanos = 10_000L,
        accuracyMeters = 6.0,
        altitudeMeters = null,
        verticalAccuracyMeters = null,
        speedMps = 1.5,
        speedAccuracyMps = null,
        bearingDegrees = 90.0,
        bearingAccuracyDegrees = null,
        provider = "fused",
        isMock = false
    )
}
