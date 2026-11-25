package com.wayline.gps.tracking.bridge

import com.wayline.gps.tracking.service.TrackingServiceError
import com.wayline.gps.tracking.service.TrackingServicePhase
import com.wayline.gps.tracking.service.TrackingServiceSnapshotState
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class WaylineTrackingStateObserverTest {

    @Test
    fun emitsDeduplicatedStateChangesAndErrorsAndStopsCleanly() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val stateFlow = MutableStateFlow(TrackingServiceSnapshotState())
        val stateEvents = mutableListOf<Map<String, Any?>>()
        val errorEvents = mutableListOf<Map<String, Any?>>()

        val observer = WaylineTrackingStateObserver(
            stateFlow = stateFlow,
            dispatcher = dispatcher,
            emitInitialSnapshotOnStart = true,
            onStateChanged = { stateEvents += it },
            onError = { errorEvents += it }
        )

        observer.startIfNeeded()
        // Duplicate startIfNeeded must not register a duplicate collector
        observer.startIfNeeded()
        assertTrue(observer.isObserving())
        advanceUntilIdle()

        assertEquals(1, stateEvents.size)
        assertEquals("idle", stateEvents.last()["phase"])
        assertEquals(0, errorEvents.size)

        // Transition to starting -> recording -> sample count increment
        stateFlow.value = TrackingServiceSnapshotState(
            phase = TrackingServicePhase.STARTING,
            activeSessionId = "s-1"
        )
        advanceUntilIdle()
        stateFlow.value = TrackingServiceSnapshotState(
            phase = TrackingServicePhase.RECORDING,
            activeSessionId = "s-1",
            sampleCount = 1,
            lastSampleTimestampMs = 1_000L,
            isLocationAvailable = true
        )
        advanceUntilIdle()
        // Same snapshot emitted twice -> ignored
        stateFlow.value = stateFlow.value.copy()
        advanceUntilIdle()

        assertEquals(3, stateEvents.size)
        assertEquals("recording", stateEvents.last()["phase"])
        assertEquals(1, stateEvents.last()["sampleCount"])
        assertEquals(1_000L, stateEvents.last()["lastSampleTimestampMs"])

        // Error update emits both state change and trackingError once
        val transientError = TrackingServiceError.LocationEngineFailure("GPS signal temporarily unavailable")
        stateFlow.value = stateFlow.value.copy(
            isLocationAvailable = false,
            lastError = transientError
        )
        advanceUntilIdle()

        assertEquals(4, stateEvents.size)
        assertEquals(1, errorEvents.size)
        assertEquals(WaylineTrackingBridgeMapper.ERROR_LOCATION_ENGINE_FAILURE, errorEvents.last()["code"])

        // Updating sampleCount while keeping same lastError must NOT duplicate trackingError
        stateFlow.value = stateFlow.value.copy(
            isLocationAvailable = true,
            sampleCount = 2,
            lastSampleTimestampMs = 2_000L
        )
        advanceUntilIdle()
        assertEquals(5, stateEvents.size)
        assertEquals(1, errorEvents.size)

        // Destroy cancels observation and prevents further emissions or restarts
        observer.destroy()
        assertFalse(observer.isObserving())
        observer.startIfNeeded()
        assertFalse(observer.isObserving())

        stateFlow.value = TrackingServiceSnapshotState(phase = TrackingServicePhase.IDLE)
        advanceUntilIdle()
        assertEquals(5, stateEvents.size)
    }

    @Test
    fun baselineObserverSkipsInitialStateAndEmitsOnlySubsequentTransitions() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val stateFlow = MutableStateFlow(
            TrackingServiceSnapshotState(
                phase = TrackingServicePhase.RECORDING,
                activeSessionId = "s-active",
                sampleCount = 3
            )
        )
        val stateEvents = mutableListOf<Map<String, Any?>>()
        val errorEvents = mutableListOf<Map<String, Any?>>()

        val observer = WaylineTrackingStateObserver(
            stateFlow = stateFlow,
            dispatcher = dispatcher,
            emitInitialSnapshotOnStart = false,
            onStateChanged = { stateEvents += it },
            onError = { errorEvents += it }
        )

        observer.startIfNeeded()
        advanceUntilIdle()
        assertEquals(0, stateEvents.size)
        assertEquals("recording", observer.currentStatePayload()["phase"])

        stateFlow.value = stateFlow.value.copy(sampleCount = 4, lastSampleTimestampMs = 5_000L)
        advanceUntilIdle()
        assertEquals(1, stateEvents.size)
        assertEquals(4, stateEvents.single()["sampleCount"])

        observer.stopObserving()
        assertFalse(observer.isObserving())
        stateFlow.value = TrackingServiceSnapshotState(phase = TrackingServicePhase.IDLE)
        advanceUntilIdle()
        assertEquals(1, stateEvents.size)
        observer.destroy()
    }
}
