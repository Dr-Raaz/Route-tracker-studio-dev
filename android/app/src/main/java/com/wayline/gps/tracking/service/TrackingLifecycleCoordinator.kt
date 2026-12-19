package com.wayline.gps.tracking.service

import com.wayline.gps.tracking.db.SessionNotFoundException
import com.wayline.gps.tracking.db.TrackingRepository
import com.wayline.gps.tracking.db.TrackingSession
import com.wayline.gps.tracking.db.TrackingSessionSource
import com.wayline.gps.tracking.db.TrackingSessionStatus
import com.wayline.gps.tracking.db.TrackingStorageException
import com.wayline.gps.tracking.location.LocationEngineError
import com.wayline.gps.tracking.location.LocationEngineStartResult
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

data class OrphanReconciliationResult(
    val reconciledSessions: List<TrackingSession>,
    val activeSessionId: String?
) {
    val reconciledCount: Int
        get() = reconciledSessions.size

    val reconciledSessionIds: List<String>
        get() = reconciledSessions.map { it.id }
}

/**
 * Process-scoped lifecycle coordinator synchronizing native tracking service commands,
 * startup intent dispatches, sticky restart recovery, and orphaned-session reconciliation
 * across [TrackingServiceLauncher], [WaylineLocationForegroundService],
 * [TrackingServiceController], and [com.wayline.gps.tracking.bridge.WaylineTrackingPlugin].
 */
class TrackingLifecycleCoordinator {

    val lifecycleMutex = Mutex()

    private val tokenLock = Any()
    private var nextToken = 1L
    private val pendingStartTokens = LinkedHashMap<String, MutableSet<Long>>()
    private val pendingStickyTokens = HashSet<Long>()
    private val pendingGroupRideStarts = LinkedHashMap<Long, CompletableDeferred<LocationEngineStartResult>>()

    fun registerPendingStartDispatch(sessionId: String): Long? {
        val normalized = sessionId.trim()
        if (normalized.isEmpty()) return null
        synchronized(tokenLock) {
            val token = nextToken++
            val set = pendingStartTokens.getOrPut(normalized) { HashSet() }
            set.add(token)
            return token
        }
    }

    fun clearPendingStartDispatch(sessionId: String?, token: Long?) {
        val normalized = sessionId?.trim()
        if (normalized.isNullOrEmpty() || token == null || token <= 0L) return
        synchronized(tokenLock) {
            val set = pendingStartTokens[normalized] ?: return
            set.remove(token)
            if (set.isEmpty()) {
                pendingStartTokens.remove(normalized)
            }
        }
    }

    fun registerPendingStickyRecovery(): Long {
        synchronized(tokenLock) {
            val token = nextToken++
            pendingStickyTokens.add(token)
            return token
        }
    }

    fun clearPendingStickyRecovery(token: Long?) {
        if (token == null || token <= 0L) return
        synchronized(tokenLock) {
            pendingStickyTokens.remove(token)
        }
    }

    fun hasPendingStartDispatch(sessionId: String): Boolean {
        val normalized = sessionId.trim()
        if (normalized.isEmpty()) return false
        synchronized(tokenLock) {
            return pendingStartTokens[normalized]?.isNotEmpty() == true
        }
    }

    fun hasPendingStickyRecovery(): Boolean {
        synchronized(tokenLock) {
            return pendingStickyTokens.isNotEmpty()
        }
    }

    fun registerPendingGroupRideStart(): Pair<Long, CompletableDeferred<LocationEngineStartResult>> {
        synchronized(tokenLock) {
            val token = nextToken++
            val deferred = CompletableDeferred<LocationEngineStartResult>()
            pendingGroupRideStarts[token] = deferred
            return token to deferred
        }
    }

    fun completePendingGroupRideStart(token: Long?, result: LocationEngineStartResult) {
        if (token == null || token <= 0L) return
        val deferred = synchronized(tokenLock) {
            pendingGroupRideStarts.remove(token)
        } ?: return
        deferred.complete(result)
    }

    fun failPendingGroupRideStart(token: Long?, error: LocationEngineError) {
        completePendingGroupRideStart(token, LocationEngineStartResult.Rejected(error))
    }

    fun failAllPendingGroupRideStarts(message: String) {
        val pending = synchronized(tokenLock) {
            pendingGroupRideStarts.values.toList().also { pendingGroupRideStarts.clear() }
        }
        if (pending.isNotEmpty()) {
            val failure = LocationEngineStartResult.Rejected(LocationEngineError.ProviderFailure(message))
            pending.forEach { it.complete(failure) }
        }
    }

    internal suspend fun reconcileOrphanedNativeSessions(
        repository: TrackingRepository,
        configStore: TrackingConfigStore,
        stateRegistry: TrackingServiceStateRegistry = TrackingServiceStateRegistry,
        clockMs: () -> Long = { System.currentTimeMillis() },
        activeSessionIdOverride: String? = null,
        protectStickyCandidate: Boolean = true,
        excludeSessionIds: Set<String> = emptySet(),
        ignoreNotFound: Boolean = true,
        onFinalizeFailure: ((TrackingSession, TrackingStorageException) -> Unit)? = null,
        throwOnStorageError: Boolean = true
    ): OrphanReconciliationResult {
        return lifecycleMutex.withLock {
            val preQueryProtectedStarts = snapshotPendingStartIds()
            val preQueryStickyPending = hasPendingStickyRecovery()

            val unfinished = repository.getUnfinishedSessions()
            val nativeRecording = unfinished.filter {
                it.status == TrackingSessionStatus.RECORDING && isNativeSession(it)
            }

            val postQueryProtectedStarts = snapshotPendingStartIds()
            val postQueryStickyPending = hasPendingStickyRecovery()
            val currentState = stateRegistry.current()
            val activeFromState = activeOwnedSessionId(currentState)
            val effectiveActiveId = activeSessionIdOverride ?: activeFromState

            val stickyCandidateId = if (
                protectStickyCandidate &&
                (preQueryStickyPending || postQueryStickyPending) &&
                effectiveActiveId == null
            ) {
                nativeRecording.firstOrNull()?.id
            } else {
                null
            }

            val protectedIds = HashSet<String>().apply {
                effectiveActiveId?.let(::add)
                addAll(preQueryProtectedStarts)
                addAll(postQueryProtectedStarts)
                stickyCandidateId?.let(::add)
                addAll(excludeSessionIds)
            }

            val candidates = nativeRecording.filter { it.id !in protectedIds }
            val reconciled = ArrayList<TrackingSession>(candidates.size)

            for (session in candidates) {
                val endedAt = resolveOrphanRecoveryEndedAt(
                    startedAt = session.startedAt,
                    checkpointCaptureAt = session.checkpointCaptureAt
                )
                val reconciledAt = maxOf(clockMs(), endedAt)
                try {
                    val finalized = repository.finalizeSession(
                        sessionId = session.id,
                        status = TrackingSessionStatus.INTERRUPTED,
                        endedAt = endedAt,
                        startedAtHintMs = session.startedAt,
                        updatedAt = reconciledAt
                    )
                    if (!finalized.status.isUnfinished) {
                        configStore.clearConfig(session.id)
                    }
                    if (finalized.status == TrackingSessionStatus.INTERRUPTED) {
                        reconciled.add(finalized)
                    }
                } catch (_: SessionNotFoundException) {
                    configStore.clearConfig(session.id)
                    if (!ignoreNotFound) {
                        throw SessionNotFoundException(session.id)
                    }
                } catch (storage: TrackingStorageException) {
                    onFinalizeFailure?.invoke(session, storage)
                    if (throwOnStorageError) {
                        throw storage
                    }
                }
            }

            OrphanReconciliationResult(
                reconciledSessions = reconciled,
                activeSessionId = effectiveActiveId
            )
        }
    }

    internal fun resetForTesting() {
        synchronized(tokenLock) {
            pendingStartTokens.clear()
            pendingStickyTokens.clear()
            pendingGroupRideStarts.clear()
            nextToken = 1L
        }
    }

    private fun snapshotPendingStartIds(): Set<String> {
        synchronized(tokenLock) {
            if (pendingStartTokens.isEmpty()) return emptySet()
            return pendingStartTokens.keys.toHashSet()
        }
    }

    companion object {
        val shared = TrackingLifecycleCoordinator()

        fun isNativeSession(session: TrackingSession): Boolean {
            return session.source == TrackingSessionSource.GPS &&
                session.providerKind == TrackingServiceController.NATIVE_PROVIDER_KIND
        }

        fun resolveOrphanRecoveryEndedAt(
            startedAt: Long,
            checkpointCaptureAt: Long?
        ): Long {
            return maxOf(startedAt, checkpointCaptureAt ?: startedAt)
        }

        fun activeOwnedSessionId(state: TrackingServiceSnapshotState): String? {
            return when (state.phase) {
                TrackingServicePhase.STARTING,
                TrackingServicePhase.RECORDING,
                TrackingServicePhase.STOPPING -> state.activeSessionId
                TrackingServicePhase.IDLE,
                TrackingServicePhase.ERROR -> null
            }
        }

        fun isSessionOwnedByActiveService(
            state: TrackingServiceSnapshotState,
            sessionId: String
        ): Boolean {
            val activeId = activeOwnedSessionId(state) ?: return false
            return activeId == sessionId
        }
    }
}
