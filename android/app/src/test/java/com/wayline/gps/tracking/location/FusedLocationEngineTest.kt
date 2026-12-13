package com.wayline.gps.tracking.location

import com.google.android.gms.location.Granularity
import com.google.android.gms.location.Priority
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

    @Test
    fun multiConsumerAcquisitionReconcilesConfigInPlaceAndReleasesIncrementally() = runTest {
        val gateway = FakeLocationClientGateway()
        val engine = FusedLocationEngine(
            clientGateway = gateway,
            permissionChecker = FixedPermissionChecker(granted = true),
            settingsInspector = FixedSettingsInspector(enabled = true)
        )

        val familyConfig = LocationEngineConfig(
            intervalMillis = 8_000L,
            minUpdateIntervalMillis = 4_000L,
            minUpdateDistanceMeters = 0f,
            priority = Priority.PRIORITY_HIGH_ACCURACY,
            granularity = Granularity.GRANULARITY_FINE
        )
        val chatConfig = LocationEngineConfig(
            intervalMillis = 4_000L,
            minUpdateIntervalMillis = 2_000L,
            minUpdateDistanceMeters = 0f,
            priority = Priority.PRIORITY_HIGH_ACCURACY,
            granularity = Granularity.GRANULARITY_FINE
        )
        val routeConfig = LocationEngineConfig(
            intervalMillis = 5_000L,
            minUpdateIntervalMillis = 2_500L,
            minUpdateDistanceMeters = 10f,
            priority = Priority.PRIORITY_BALANCED_POWER_ACCURACY,
            granularity = Granularity.GRANULARITY_COARSE
        )

        // 1. Family acquires first -> registers single Fused callback
        assertTrue(engine.acquireConsumer(TrackingConsumerId.FAMILY_LIVE_SHARE, familyConfig) is LocationEngineStartResult.Started)
        assertEquals(1, gateway.registerCount)
        assertEquals(0, gateway.updateConfigCount)
        assertEquals(8_000L, gateway.lastConfig?.intervalMillis)

        // 2. Chat acquires tighter 4s config -> updates in-place without unregistering
        assertTrue(engine.acquireConsumer(TrackingConsumerId.CHAT_LIVE_SHARE, chatConfig) is LocationEngineStartResult.Started)
        assertEquals(1, gateway.registerCount)
        assertEquals(1, gateway.updateConfigCount)
        assertEquals(0, gateway.unregisterCount)
        assertEquals(4_000L, gateway.lastConfig?.intervalMillis)
        assertEquals(2_000L, gateway.lastConfig?.minUpdateIntervalMillis)

        // 3. Route acquires looser config -> merged config stays strictest, no redundant updateConfig call
        assertTrue(engine.acquireConsumer(TrackingConsumerId.ROUTE_RECORDING, routeConfig) is LocationEngineStartResult.Started)
        assertEquals(1, gateway.registerCount)
        assertEquals(1, gateway.updateConfigCount)
        assertEquals(0f, gateway.lastConfig?.minUpdateDistanceMeters ?: -1f, 0.001f)
        assertEquals(Priority.PRIORITY_HIGH_ACCURACY, gateway.lastConfig?.priority)
        assertEquals(Granularity.GRANULARITY_FINE, gateway.lastConfig?.granularity)

        // 4. Releasing Chat relaxes merged interval in-place to 5s (Route + Family strictest fields preserved)
        engine.releaseConsumer(TrackingConsumerId.CHAT_LIVE_SHARE)
        assertEquals(2, gateway.updateConfigCount)
        assertEquals(0, gateway.unregisterCount)
        assertEquals(5_000L, gateway.lastConfig?.intervalMillis)
        assertEquals(0f, gateway.lastConfig?.minUpdateDistanceMeters ?: -1f, 0.001f)
        assertEquals(Priority.PRIORITY_HIGH_ACCURACY, gateway.lastConfig?.priority)

        // 5. Releasing Route relaxes merged interval in-place to 8s (Family)
        engine.releaseConsumer(TrackingConsumerId.ROUTE_RECORDING)
        assertEquals(3, gateway.updateConfigCount)
        assertEquals(0, gateway.unregisterCount)
        assertEquals(8_000L, gateway.lastConfig?.intervalMillis)

        // 6. Releasing last consumer unregisters underlying subscription cleanly
        engine.releaseConsumer(TrackingConsumerId.FAMILY_LIVE_SHARE)
        assertEquals(1, gateway.unregisterCount)
        assertFalse(engine.isActive())
        assertTrue(engine.getActiveConsumerIds().isEmpty())
    }

    @Test
    fun runtimePermissionRevocationClearsAllAcquiredConsumers() = runTest {
        val gateway = FakeLocationClientGateway()
        val engine = FusedLocationEngine(
            clientGateway = gateway,
            permissionChecker = FixedPermissionChecker(granted = true),
            settingsInspector = FixedSettingsInspector(enabled = true)
        )
        val observerErrors = mutableListOf<LocationEngineError>()
        engine.addListener(object : LocationEngineListener {
            override fun onLocationMeasurement(measurement: NativeLocationMeasurement) {}
            override fun onError(error: LocationEngineError) {
                observerErrors.add(error)
            }
        })

        assertTrue(engine.acquireConsumer(TrackingConsumerId.CHAT_LIVE_SHARE, LocationEngineConfig()) is LocationEngineStartResult.Started)
        assertTrue(engine.acquireConsumer(TrackingConsumerId.ROUTE_RECORDING, LocationEngineConfig()) is LocationEngineStartResult.Started)
        assertEquals(setOf(TrackingConsumerId.CHAT_LIVE_SHARE, TrackingConsumerId.ROUTE_RECORDING), engine.getActiveConsumerIds())

        gateway.emitFailure(SecurityException("Permission revoked"))

        assertEquals(1, gateway.unregisterCount)
        assertTrue(engine.getActiveConsumerIds().isEmpty())
        assertEquals(LocationEngineState.ERROR, engine.getState())
        assertTrue(observerErrors.single() is LocationEngineError.PermissionDenied)
    }

    @Test
    fun playServicesPriorityAndGranularityConstantsOrderAndMergeSelectsStrictestAllFields() {
        // Prove numeric ordering of Play Services Priority & Granularity constants used by LocationEngineConfig.merge()
        assertTrue(Priority.PRIORITY_HIGH_ACCURACY < Priority.PRIORITY_BALANCED_POWER_ACCURACY)
        assertTrue(Priority.PRIORITY_BALANCED_POWER_ACCURACY < Priority.PRIORITY_LOW_POWER)
        assertTrue(Priority.PRIORITY_LOW_POWER < Priority.PRIORITY_PASSIVE)

        assertTrue(Granularity.GRANULARITY_FINE > Granularity.GRANULARITY_COARSE)
        assertTrue(Granularity.GRANULARITY_FINE > Granularity.GRANULARITY_PERMISSION_LEVEL)
        assertTrue(Granularity.GRANULARITY_COARSE > Granularity.GRANULARITY_PERMISSION_LEVEL)

        // Asymmetric configs: tight interval in one config forces minUpdateIntervalMillis clamping
        val tightIntervalLooseAccuracy = LocationEngineConfig(
            intervalMillis = 1_500L,
            minUpdateIntervalMillis = 1_500L,
            maxUpdateDelayMillis = 5_000L,
            minUpdateDistanceMeters = 12f,
            priority = Priority.PRIORITY_LOW_POWER,
            waitForAccurateLocation = false,
            granularity = Granularity.GRANULARITY_PERMISSION_LEVEL
        )
        val looseIntervalStrictAccuracy = LocationEngineConfig(
            intervalMillis = 10_000L,
            minUpdateIntervalMillis = 3_000L,
            maxUpdateDelayMillis = 1_000L,
            minUpdateDistanceMeters = 0f,
            priority = Priority.PRIORITY_HIGH_ACCURACY,
            waitForAccurateLocation = true,
            granularity = Granularity.GRANULARITY_FINE
        )
        val passiveBackground = LocationEngineConfig(
            intervalMillis = 20_000L,
            minUpdateIntervalMillis = 2_000L,
            maxUpdateDelayMillis = 0L,
            minUpdateDistanceMeters = 25f,
            priority = Priority.PRIORITY_PASSIVE,
            waitForAccurateLocation = false,
            granularity = Granularity.GRANULARITY_COARSE
        )

        val merged = LocationEngineConfig.merge(
            listOf(tightIntervalLooseAccuracy, looseIntervalStrictAccuracy, passiveBackground)
        )
        assertEquals(1_500L, merged.intervalMillis)
        assertEquals(1_500L, merged.minUpdateIntervalMillis)
        assertEquals(0L, merged.maxUpdateDelayMillis)
        assertEquals(0f, merged.minUpdateDistanceMeters, 0.001f)
        assertEquals(Priority.PRIORITY_HIGH_ACCURACY, merged.priority)
        assertTrue(merged.waitForAccurateLocation)
        assertEquals(Granularity.GRANULARITY_FINE, merged.granularity)
    }

    @Test
    fun reconcilesAllSevenNonEmptyConsumerCombinationsOfRouteChatAndFamily() = runTest {
        val consumerConfigs = mapOf(
            TrackingConsumerId.ROUTE_RECORDING to LocationEngineConfig(
                intervalMillis = 5_000L,
                minUpdateIntervalMillis = 2_500L,
                maxUpdateDelayMillis = 2_000L,
                minUpdateDistanceMeters = 10f,
                priority = Priority.PRIORITY_BALANCED_POWER_ACCURACY,
                waitForAccurateLocation = false,
                granularity = Granularity.GRANULARITY_COARSE
            ),
            TrackingConsumerId.CHAT_LIVE_SHARE to LocationEngineConfig(
                intervalMillis = 4_000L,
                minUpdateIntervalMillis = 2_000L,
                maxUpdateDelayMillis = 0L,
                minUpdateDistanceMeters = 0f,
                priority = Priority.PRIORITY_HIGH_ACCURACY,
                waitForAccurateLocation = true,
                granularity = Granularity.GRANULARITY_FINE
            ),
            TrackingConsumerId.FAMILY_LIVE_SHARE to LocationEngineConfig(
                intervalMillis = 8_000L,
                minUpdateIntervalMillis = 4_000L,
                maxUpdateDelayMillis = 4_000L,
                minUpdateDistanceMeters = 5f,
                priority = Priority.PRIORITY_HIGH_ACCURACY,
                waitForAccurateLocation = false,
                granularity = Granularity.GRANULARITY_FINE
            )
        )

        val allIds = listOf(
            TrackingConsumerId.ROUTE_RECORDING,
            TrackingConsumerId.CHAT_LIVE_SHARE,
            TrackingConsumerId.FAMILY_LIVE_SHARE
        )

        // Verify all 2^3 - 1 = 7 non-empty subsets of {Route, Chat, Family}
        for (mask in 1..7) {
            val gateway = FakeLocationClientGateway()
            val engine = FusedLocationEngine(
                clientGateway = gateway,
                permissionChecker = FixedPermissionChecker(granted = true),
                settingsInspector = FixedSettingsInspector(enabled = true)
            )
            val activeIds = allIds.filterIndexed { index, _ -> (mask and (1 shl index)) != 0 }
            activeIds.forEach { consumerId ->
                val result = engine.acquireConsumer(consumerId, consumerConfigs.getValue(consumerId))
                assertTrue("Expected Started for mask=$mask, consumer=$consumerId", result is LocationEngineStartResult.Started)
            }

            val expectedMerged = LocationEngineConfig.merge(activeIds.map { consumerConfigs.getValue(it) })
            assertEquals("Active set mismatch for mask=$mask", activeIds.toSet(), engine.getActiveConsumerIds())
            assertEquals("Merged config mismatch for mask=$mask", expectedMerged, gateway.lastConfig)
            assertEquals(1, gateway.registerCount)

            activeIds.forEach { consumerId ->
                engine.releaseConsumer(consumerId)
            }
            assertEquals(1, gateway.unregisterCount)
            assertFalse(engine.isActive())
        }
    }

    @Test
    fun reconcileActiveRequestUpgradesCoarseRouteSessionToFineInPlaceAndHandlesDowngradeAndRollback() = runTest {
        val gateway = FakeLocationClientGateway()
        val perms = FixedPermissionChecker(granted = true, fineGranted = false)
        val engine = FusedLocationEngine(
            clientGateway = gateway,
            permissionChecker = perms,
            settingsInspector = FixedSettingsInspector(enabled = true)
        )
        val errors = mutableListOf<LocationEngineError>()
        engine.setListener(object : LocationEngineListener {
            override fun onLocationMeasurement(measurement: NativeLocationMeasurement) {}
            override fun onError(error: LocationEngineError) {
                errors.add(error)
            }
        })

        // 1. Start ROUTE_RECORDING with coarse-only permission -> request clamped in Play Services,
        //    but original requested fine config is preserved inside consumerConfigs.
        val routeRequested = LocationEngineConfig(
            intervalMillis = 5_000L,
            minUpdateIntervalMillis = 2_500L,
            minUpdateDistanceMeters = 0f,
            priority = Priority.PRIORITY_HIGH_ACCURACY,
            waitForAccurateLocation = true,
            granularity = Granularity.GRANULARITY_FINE
        )
        val started = engine.acquireConsumer(TrackingConsumerId.ROUTE_RECORDING, routeRequested)
        assertTrue(started is LocationEngineStartResult.Started)
        assertEquals(1, gateway.registerCount)
        assertEquals(0, gateway.updateConfigCount)
        assertEquals(0, gateway.unregisterCount)
        assertEquals(Granularity.GRANULARITY_PERMISSION_LEVEL, gateway.lastConfig?.granularity)
        assertFalse(gateway.lastConfig?.waitForAccurateLocation ?: true)
        assertEquals(Priority.PRIORITY_HIGH_ACCURACY, gateway.lastConfig?.priority)

        // 2. Grant Precise Location in Settings and reconcile -> upgrades in place without restart
        perms.fineGranted = true
        val upgraded = engine.reconcileActiveRequest()
        assertEquals(1, gateway.registerCount)
        assertEquals(1, gateway.updateConfigCount)
        assertEquals(0, gateway.unregisterCount)
        assertTrue(engine.isActive())
        assertEquals(setOf(TrackingConsumerId.ROUTE_RECORDING), engine.getActiveConsumerIds())
        assertEquals(Granularity.GRANULARITY_FINE, gateway.lastConfig?.granularity)
        assertTrue(gateway.lastConfig?.waitForAccurateLocation == true)
        assertEquals(gateway.lastConfig, upgraded)

        // Reconciling again when already fine is a no-op (no redundant Play Services call)
        engine.reconcileActiveRequest()
        assertEquals(1, gateway.updateConfigCount)

        // 3. Acquire Chat + Family live sharing while active -> downgrade to coarse clamps safely without losing fine config
        assertTrue(
            engine.acquireConsumer(
                TrackingConsumerId.CHAT_LIVE_SHARE,
                LocationEngineConfig(
                    intervalMillis = 4_000L,
                    minUpdateIntervalMillis = 2_000L,
                    priority = Priority.PRIORITY_HIGH_ACCURACY,
                    granularity = Granularity.GRANULARITY_FINE
                )
            ) is LocationEngineStartResult.Started
        )
        assertTrue(
            engine.acquireConsumer(
                TrackingConsumerId.FAMILY_LIVE_SHARE,
                LocationEngineConfig(
                    intervalMillis = 8_000L,
                    minUpdateIntervalMillis = 4_000L,
                    priority = Priority.PRIORITY_HIGH_ACCURACY,
                    granularity = Granularity.GRANULARITY_FINE
                )
            ) is LocationEngineStartResult.Started
        )
        assertEquals(
            setOf(
                TrackingConsumerId.ROUTE_RECORDING,
                TrackingConsumerId.CHAT_LIVE_SHARE,
                TrackingConsumerId.FAMILY_LIVE_SHARE
            ),
            engine.getActiveConsumerIds()
        )

        perms.fineGranted = false
        val clamped = engine.reconcileActiveRequest()
        assertEquals(Granularity.GRANULARITY_PERMISSION_LEVEL, gateway.lastConfig?.granularity)
        assertFalse(gateway.lastConfig?.waitForAccurateLocation ?: true)
        assertEquals(gateway.lastConfig, clamped)
        assertEquals(4_000L, clamped?.intervalMillis)

        // 4. Failed updateConfig during upgrade rolls back activeMergedConfig and preserves consumers
        perms.fineGranted = true
        gateway.nextUpdateError = IllegalStateException("Transient Play Services IPC error")
        val rollbackConfig = engine.reconcileActiveRequest()
        assertEquals(Granularity.GRANULARITY_PERMISSION_LEVEL, rollbackConfig?.granularity)
        assertEquals(Granularity.GRANULARITY_PERMISSION_LEVEL, engine.getActiveMergedConfig()?.granularity)
        assertTrue(errors.last() is LocationEngineError.ProviderFailure)
        assertEquals(
            setOf(
                TrackingConsumerId.ROUTE_RECORDING,
                TrackingConsumerId.CHAT_LIVE_SHARE,
                TrackingConsumerId.FAMILY_LIVE_SHARE
            ),
            engine.getActiveConsumerIds()
        )

        // 5. Subsequent healthy reconcile succeeds cleanly in place without restart
        gateway.nextUpdateError = null
        val restored = engine.reconcileActiveRequest()
        assertEquals(Granularity.GRANULARITY_FINE, restored?.granularity)
        assertTrue(restored?.waitForAccurateLocation == true)
        assertEquals(1, gateway.registerCount)
        assertEquals(0, gateway.unregisterCount)
    }

    private class FixedPermissionChecker(
        var granted: Boolean,
        var fineGranted: Boolean = granted
    ) : LocationPermissionChecker {
        override fun hasLocationPermission(): Boolean = granted
        override fun hasFineLocationPermission(): Boolean = fineGranted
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
        var updateConfigCount = 0
        var lastConfig: LocationEngineConfig? = null
        var nextUpdateError: Throwable? = null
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
                    override suspend fun updateConfig(config: LocationEngineConfig): Result<Unit> {
                        nextUpdateError?.let { return Result.failure(it) }
                        updateConfigCount += 1
                        lastConfig = config
                        return Result.success(Unit)
                    }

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
