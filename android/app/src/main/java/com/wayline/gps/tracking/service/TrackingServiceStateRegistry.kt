package com.wayline.gps.tracking.service

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update

/**
 * Holds observable runtime status for [WaylineLocationForegroundService] so startup errors,
 * permission revocations, active session ID, and persisted sample counts are never lost silently.
 */
object TrackingServiceStateRegistry {
    private val _state = MutableStateFlow(TrackingServiceSnapshotState())
    val state: StateFlow<TrackingServiceSnapshotState> = _state.asStateFlow()

    fun current(): TrackingServiceSnapshotState = _state.value

    internal fun update(transform: (TrackingServiceSnapshotState) -> TrackingServiceSnapshotState) {
        _state.update(transform)
    }

    internal fun resetForTesting() {
        _state.value = TrackingServiceSnapshotState()
    }
}
