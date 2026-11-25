package com.wayline.gps.tracking.bridge

import com.wayline.gps.tracking.service.TrackingServiceSnapshotState
import com.wayline.gps.tracking.service.TrackingServiceStateRegistry
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch

/**
 * Lifecycle-safe observer subscribing once to [TrackingServiceStateRegistry.state]
 * and forwarding deduplicated state and error snapshots to [WaylineTrackingPlugin].
 */
class WaylineTrackingStateObserver(
    private val stateFlow: StateFlow<TrackingServiceSnapshotState> = TrackingServiceStateRegistry.state,
    dispatcher: CoroutineDispatcher = Dispatchers.Main.immediate,
    private val emitInitialSnapshotOnStart: Boolean = false,
    private val onStateChanged: (Map<String, Any?>) -> Unit,
    private val onError: (Map<String, Any?>) -> Unit
) {
    private val lock = Any()
    private val scope = CoroutineScope(SupervisorJob() + dispatcher)

    private var collectionJob: Job? = null
    private var destroyed: Boolean = false

    fun currentStatePayload(): Map<String, Any?> {
        return WaylineTrackingBridgeMapper.serializeTrackingState(stateFlow.value)
    }

    fun startIfNeeded() {
        synchronized(lock) {
            if (destroyed || collectionJob?.isActive == true) {
                return
            }
            collectionJob = scope.launch {
                var initialized = false
                var lastEmittedState: Map<String, Any?>? = null
                var lastEmittedErrorPayload: Map<String, Any?>? = null

                stateFlow.collect { snapshot ->
                    val statePayload = WaylineTrackingBridgeMapper.serializeTrackingState(snapshot)
                    val errorPayload = snapshot.lastError?.let { error ->
                        WaylineTrackingBridgeMapper.serializeErrorEvent(error, snapshot)
                    }

                    if (!initialized) {
                        initialized = true
                        lastEmittedState = statePayload
                        lastEmittedErrorPayload = errorPayload
                        if (emitInitialSnapshotOnStart) {
                            onStateChanged(statePayload)
                            if (errorPayload != null) {
                                onError(errorPayload)
                            }
                        }
                        return@collect
                    }

                    if (statePayload != lastEmittedState) {
                        lastEmittedState = statePayload
                        onStateChanged(statePayload)
                    }

                    if (errorPayload != null && errorPayload != lastEmittedErrorPayload) {
                        lastEmittedErrorPayload = errorPayload
                        onError(errorPayload)
                    } else if (errorPayload == null) {
                        lastEmittedErrorPayload = null
                    }
                }
            }
        }
    }

    fun stopObserving() {
        synchronized(lock) {
            collectionJob?.cancel()
            collectionJob = null
        }
    }

    fun isObserving(): Boolean {
        synchronized(lock) {
            return !destroyed && collectionJob?.isActive == true
        }
    }

    fun destroy() {
        synchronized(lock) {
            if (destroyed) return
            destroyed = true
            collectionJob?.cancel()
            collectionJob = null
        }
        scope.cancel()
    }
}
