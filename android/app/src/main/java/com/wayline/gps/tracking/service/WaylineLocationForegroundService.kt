package com.wayline.gps.tracking.service

import android.app.ForegroundServiceStartNotAllowedException
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.util.Log
import androidx.core.app.ServiceCompat
import com.wayline.gps.tracking.db.GroupRideLocalStatus
import com.wayline.gps.tracking.db.GroupRideMetadataUpdate
import com.wayline.gps.tracking.db.GroupRideRepository
import com.wayline.gps.tracking.db.NewGroupRideRecord
import com.wayline.gps.tracking.db.TrackingRepository
import com.wayline.gps.tracking.db.TrackingSessionSource
import com.wayline.gps.tracking.db.TrackingSessionStatus
import com.wayline.gps.tracking.location.AndroidLocationPermissionChecker
import com.wayline.gps.tracking.location.AndroidLocationSettingsInspector
import com.wayline.gps.tracking.location.FusedLocationEngine
import com.wayline.gps.tracking.location.LocationEngineConfig
import com.wayline.gps.tracking.location.LocationEngineError
import com.wayline.gps.tracking.location.LocationEngineStartResult
import com.wayline.gps.tracking.location.LocationPermissionChecker
import com.wayline.gps.tracking.location.TrackingConsumerId
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/**
 * Single unified Android Foreground Service owning the one [FusedLocationEngine] instance and
 * mediating all independent native location consumers:
 * - `ROUTE_RECORDING` (strictly local Room persistence)
 * - `CHAT_LIVE_SHARE` (Supabase `publish_live_location`)
 * - `FAMILY_LIVE_SHARE` (Supabase `publish_family_live_location`)
 *
 * Commands are serialized through an ordered FIFO worker channel so rapid start/stop/auth
 * transitions never race or clobber newer consumer state.
 */
class WaylineLocationForegroundService : Service() {

    private sealed class QueuedCommand(val startId: Int) {
        class StartTracking(
            startId: Int,
            val request: TrackingStartRequest?,
            val rawSessionId: String?,
            val dispatchToken: Long?,
            val seq: Long
        ) : QueuedCommand(startId)

        class StopTracking(
            startId: Int,
            val seq: Long
        ) : QueuedCommand(startId)

        class ReconcileLiveShare(
            startId: Int,
            val seq: Long,
            val reason: String
        ) : QueuedCommand(startId)

        class ClearAllLiveShare(
            startId: Int,
            val seq: Long,
            val preserveAuthExpiredError: Boolean = false
        ) : QueuedCommand(startId)

        class RetryLiveShare(startId: Int) : QueuedCommand(startId)

        class StickyRecovery(
            startId: Int,
            val seq: Long,
            val stickyToken: Long
        ) : QueuedCommand(startId)

        class StartGroupRideRecording(
            startId: Int,
            val seq: Long,
            val input: NewGroupRideRecord,
            val startToken: Long?
        ) : QueuedCommand(startId)

        class UpdateGroupRideRecording(
            startId: Int,
            val rideId: String,
            val participantUserId: String?,
            val update: GroupRideMetadataUpdate
        ) : QueuedCommand(startId)

        class StopGroupRideRecording(
            startId: Int,
            val seq: Long,
            val rideId: String?,
            val participantUserId: String? = null,
            val endedAtMs: Long? = null
        ) : QueuedCommand(startId)

        class ReconcileGroupRideRecording(startId: Int) : QueuedCommand(startId)
    }

    private val mainHandler = Handler(Looper.getMainLooper())
    private val commandCoordinator = ForegroundServiceCommandCoordinator()
    private val commandChannel = Channel<QueuedCommand>(Channel.UNLIMITED)
    private val retryQueued = AtomicBoolean(false)
    private val latestLiveShareCommandSeq = AtomicLong(0L)

    private lateinit var serviceScope: CoroutineScope
    private lateinit var teardownScope: CoroutineScope
    private lateinit var notificationManager: TrackingNotificationManager
    private lateinit var permissionChecker: LocationPermissionChecker
    private lateinit var settingsInspector: AndroidLocationSettingsInspector
    private lateinit var locationEngine: FusedLocationEngine
    private lateinit var configStore: TrackingConfigStore
    private lateinit var groupRideRepository: GroupRideRepository
    private lateinit var controller: TrackingServiceController

    private var commandWorkerJob: Job? = null
    private var liveLocationPublisher: NativeLiveLocationPublisher? = null
    @Volatile
    private var activeGroupRideLivePublishId: String? = null
    private var connectivityCallback: ConnectivityManager.NetworkCallback? = null
    private var groupRideMonitorJob: Job? = null
    private val groupRideReconcileQueued = AtomicBoolean(false)
    private val sessionVerifier: SupabaseSessionVerifier = HttpUrlConnectionSupabaseSessionVerifier()
    private val groupRideStatusTransport: GroupRideRemoteStatusTransport =
        HttpUrlConnectionGroupRideStatusTransport(sessionVerifier = sessionVerifier)
    private val groupRideRecoveryCoordinator by lazy {
        GroupRideRecoveryCoordinator(
            repository = groupRideRepository,
            transport = groupRideStatusTransport,
            sessionVerifier = sessionVerifier
        )
    }

    @Volatile
    private var pendingGroupRideRecovery: Boolean = false

    @Volatile
    private var isDestroyed: Boolean = false

    @Volatile
    private var isForegroundActive: Boolean = false

    @Volatile
    private var currentRouteSessionName: String? = null

    @Volatile
    private var currentRouteSampleCount: Int = 0

    @Volatile
    private var currentRouteLocationAvailable: Boolean = true

    @Volatile
    private var currentGroupRideName: String? = null

    @Volatile
    private var currentGroupRideSampleCount: Int = 0

    @Volatile
    private var currentGroupRideLocationAvailable: Boolean = true

    override fun onCreate() {
        super.onCreate()
        isDestroyed = false
        isServiceRunning = true
        isServiceStartDispatched = false
        serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        teardownScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        notificationManager = TrackingNotificationManager(applicationContext)
        permissionChecker = AndroidLocationPermissionChecker(applicationContext)
        settingsInspector = AndroidLocationSettingsInspector(applicationContext)
        locationEngine = FusedLocationEngine(applicationContext)
        configStore = SharedPreferencesTrackingConfigStore(applicationContext)
        groupRideRepository = GroupRideRepository.create(applicationContext)
        controller = TrackingServiceController(
            repository = TrackingRepository.create(applicationContext),
            locationEngine = locationEngine,
            permissionChecker = permissionChecker,
            serviceScope = serviceScope,
            stateRegistry = TrackingServiceStateRegistry,
            onNotificationUpdate = { sessionName, sampleCount, isLocationAvailable ->
                currentRouteSessionName = sessionName
                currentRouteSampleCount = sampleCount
                currentRouteLocationAvailable = isLocationAvailable
                updateUnifiedNotification()
            },
            onFatalInterruption = { error ->
                Log.w(TAG, "Native tracking interrupted cleanly: ${error.message}", error.cause)
                runOnMainThread {
                    if (isDestroyed) return@runOnMainThread
                    if (commandCoordinator.shouldDetachAfterFatalInterruption(isControllerActive())) {
                        detachForegroundAndStop(stopSelfImmediately = true)
                    } else {
                        updateUnifiedNotification()
                    }
                }
            },
            configStore = configStore,
            lifecycleCoordinator = TrackingLifecycleCoordinator.shared,
            onLiveShareEngineTerminated = { error ->
                Log.w(TAG, "Native live-sharing engine terminated cleanly: ${error.message}", error.cause)
                runOnMainThread {
                    if (isDestroyed) return@runOnMainThread
                    maybeUnregisterConnectivityCallback()
                    val preserveDenied = error is LocationEngineError.PermissionDenied
                    val preserveSignal = !preserveDenied && error is LocationEngineError.ProviderFailure
                    liveLocationPublisher?.close(
                        preservePermissionDenied = preserveDenied,
                        preserveSignalUnavailable = preserveSignal
                    )
                    liveLocationPublisher = null
                    if (!isControllerActive()) {
                        detachForegroundAndStop(stopSelfImmediately = true)
                    } else {
                        updateUnifiedNotification()
                    }
                }
            },
            groupRideRepository = groupRideRepository,
            onGroupRideNotificationUpdate = { rideName, sampleCount, isLocationAvailable ->
                currentGroupRideName = rideName
                currentGroupRideSampleCount = sampleCount
                currentGroupRideLocationAvailable = isLocationAvailable
                updateUnifiedNotification()
            },
            onGroupRideEngineTerminated = { error ->
                Log.w(TAG, "Native Group Ride recording terminated cleanly: ${error.message}", error.cause)
                runOnMainThread {
                    if (isDestroyed) return@runOnMainThread
                    groupRideMonitorJob?.cancel()
                    groupRideMonitorJob = null
                    currentGroupRideName = null
                    currentGroupRideSampleCount = 0
                    currentGroupRideLocationAvailable = error !is LocationEngineError.PermissionDenied
                    maybeUnregisterConnectivityCallback()
                    if (!isControllerActive()) {
                        detachForegroundAndStop(stopSelfImmediately = true)
                    } else {
                        updateUnifiedNotification()
                    }
                }
            }
        )

        commandWorkerJob = serviceScope.launch {
            for (cmd in commandChannel) {
                if (isDestroyed) break
                executeQueuedCommand(cmd)
            }
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent == null) {
            return handleStickyRestart(startId)
        }

        return when (intent.action) {
            ACTION_STOP_TRACKING -> {
                val stopSeq = commandCoordinator.registerStopCommand()
                commandChannel.trySend(QueuedCommand.StopTracking(startId, stopSeq))
                if (shouldStayStickyAfterCommand()) START_STICKY else START_NOT_STICKY
            }

            ACTION_START_TRACKING -> handleStartTracking(intent, startId)

            ACTION_START_LIVE_SHARING -> handleStartLiveSharing(startId, isFamily = false)

            ACTION_START_FAMILY_SHARING -> handleStartLiveSharing(startId, isFamily = true)

            ACTION_STOP_LIVE_SHARING -> {
                if (!intent.getBooleanExtra(EXTRA_FROM_PLUGIN, false)) {
                    // Direct tap from notification Stop Sharing button: persist stopped metadata so
                    // same-user token refresh or resume cannot resurrect this Chat share automatically.
                    val stoppedState = NativeLiveShareCredentialStore.markChatStoppedByNotification(applicationContext)
                    NativeLiveShareStatusRegistry.update { current ->
                        current.copy(
                            chatSessionCount = 0,
                            chatPublishStage = LiveShareStatusSnapshot.PUBLISH_STAGE_IDLE,
                            chatError = null,
                            chatStoppedByUser = stoppedState?.stoppedByUser == true && stoppedState.sessionIds.isNotEmpty(),
                            chatStoppedSessionIds = stoppedState?.sessionIds?.sorted().orEmpty()
                        )
                    }
                }
                val seq = commandCoordinator.registerStopCommand()
                latestLiveShareCommandSeq.updateAndGet { maxOf(it, seq) }
                commandChannel.trySend(QueuedCommand.ReconcileLiveShare(startId, seq, "stop_chat_share"))
                if (shouldStayStickyAfterCommand()) START_STICKY else START_NOT_STICKY
            }

            ACTION_STOP_FAMILY_SHARING -> {
                if (!intent.getBooleanExtra(EXTRA_FROM_PLUGIN, false)) {
                    NativeLiveShareCredentialStore.clearFamilySharing(applicationContext)
                }
                val seq = commandCoordinator.registerStopCommand()
                latestLiveShareCommandSeq.updateAndGet { maxOf(it, seq) }
                commandChannel.trySend(QueuedCommand.ReconcileLiveShare(startId, seq, "stop_family_share"))
                if (shouldStayStickyAfterCommand()) START_STICKY else START_NOT_STICKY
            }

            ACTION_UPDATE_LIVE_SHARING_AUTH -> {
                val seq = commandCoordinator.registerStartCommand()
                latestLiveShareCommandSeq.updateAndGet { maxOf(it, seq) }
                commandChannel.trySend(QueuedCommand.ReconcileLiveShare(startId, seq, "update_auth"))
                if (shouldStayStickyAfterCommand()) START_STICKY else START_NOT_STICKY
            }

            ACTION_CLEAR_ALL_LIVE_SHARING -> {
                if (!intent.getBooleanExtra(EXTRA_FROM_PLUGIN, false)) {
                    NativeLiveShareCredentialStore.clearAll(applicationContext)
                }
                val seq = commandCoordinator.registerStopCommand()
                latestLiveShareCommandSeq.updateAndGet { maxOf(it, seq) }
                commandChannel.trySend(QueuedCommand.ClearAllLiveShare(startId, seq))
                if (shouldStayStickyAfterCommand()) START_STICKY else START_NOT_STICKY
            }

            ACTION_RETRY_LIVE_SHARING -> {
                enqueueRetryLiveShare(startId)
                if (shouldStayStickyAfterCommand()) START_STICKY else START_NOT_STICKY
            }

            ACTION_START_GROUP_RIDE_RECORDING -> handleStartGroupRideRecording(intent, startId)

            ACTION_UPDATE_GROUP_RIDE_RECORDING -> handleUpdateGroupRideRecording(intent, startId)

            ACTION_STOP_GROUP_RIDE_RECORDING -> handleStopGroupRideRecording(intent, startId)

            ACTION_RECONCILE_GROUP_RIDE_RECORDING -> {
                enqueueReconcileGroupRideRecording(startId)
                if (shouldStayStickyAfterCommand()) START_STICKY else START_NOT_STICKY
            }

            ACTION_NOTIFICATION_DISMISSED -> {
                if (isControllerActive()) {
                    updateUnifiedNotification()
                    START_STICKY
                } else {
                    stopSelfResult(startId)
                    START_NOT_STICKY
                }
            }

            else -> {
                val invalidError = TrackingServiceError.InvalidStartRequest(
                    "Unsupported service action '${intent.action}'."
                )
                Log.w(TAG, invalidError.message)
                TrackingServiceStateRegistry.update { it.copy(lastError = invalidError) }
                if (!isControllerActive()) {
                    commandCoordinator.registerStopCommand()
                    stopSelfResult(startId)
                    START_NOT_STICKY
                } else {
                    START_STICKY
                }
            }
        }
    }

    private fun shouldStayStickyAfterCommand(): Boolean {
        return isControllerActive() ||
            pendingGroupRideRecovery ||
            NativeLiveShareCredentialStore.load(applicationContext)?.hasAnyTarget == true ||
            NativeGroupRideCredentialStore.load(applicationContext) != null
    }

    private fun enqueueRetryLiveShare(startId: Int) {
        if (isDestroyed) return
        if (retryQueued.compareAndSet(false, true)) {
            if (commandChannel.trySend(QueuedCommand.RetryLiveShare(startId)).isFailure) {
                retryQueued.set(false)
            }
        }
    }

    private fun enqueueReconcileGroupRideRecording(startId: Int) {
        if (isDestroyed) return
        if (groupRideReconcileQueued.compareAndSet(false, true)) {
            if (commandChannel.trySend(QueuedCommand.ReconcileGroupRideRecording(startId)).isFailure) {
                groupRideReconcileQueued.set(false)
            }
        }
    }

    private fun enqueueStopReconcileFromRevocation(reason: String) {
        if (isDestroyed) return
        val seq = commandCoordinator.registerStopCommand()
        latestLiveShareCommandSeq.updateAndGet { maxOf(it, seq) }
        commandChannel.trySend(QueuedCommand.ReconcileLiveShare(-1, seq, reason))
    }

    private fun enqueueClearAllFromRevocation() {
        if (isDestroyed) return
        val seq = commandCoordinator.registerStopCommand()
        latestLiveShareCommandSeq.updateAndGet { maxOf(it, seq) }
        commandChannel.trySend(QueuedCommand.ClearAllLiveShare(-1, seq, preserveAuthExpiredError = true))
    }

    private fun handleStartLiveSharing(startId: Int, isFamily: Boolean): Int {
        if (!permissionChecker.hasLocationPermission()) {
            Log.w(TAG, "Cannot start live sharing without location permission.")
            if (!isControllerActive()) {
                promoteBrieflyIfPreApi34ForStop(buildNotificationStateFromStore())
                stopSelfResult(startId)
                return START_NOT_STICKY
            }
            return START_STICKY
        }

        val saved = NativeLiveShareCredentialStore.load(applicationContext)
        val initialNotificationState = buildNotificationStateFromStore(
            saved = saved,
            hintChat = !isFamily,
            hintFamily = isFamily
        )
        if (!isForegroundActive && !promoteToForegroundOrFail(initialNotificationState, startId, stopSelfImmediately = false)) {
            return START_NOT_STICKY
        }

        val seq = commandCoordinator.registerStartCommand()
        latestLiveShareCommandSeq.updateAndGet { maxOf(it, seq) }
        commandChannel.trySend(
            QueuedCommand.ReconcileLiveShare(
                startId = startId,
                seq = seq,
                reason = if (isFamily) "start_family_share" else "start_chat_share"
            )
        )
        return START_STICKY
    }

    private fun handleStartTracking(intent: Intent, startId: Int): Int {
        val dispatchToken = intent.getLongExtra(EXTRA_START_DISPATCH_TOKEN, 0L).takeIf { it > 0L }
        val rawSessionId = intent.getStringExtra(EXTRA_SESSION_ID)?.trim()?.takeIf { it.isNotEmpty() }
        val alreadyActive = isControllerActive()
        if (!permissionChecker.hasLocationPermission()) {
            TrackingLifecycleCoordinator.shared.clearPendingStartDispatch(rawSessionId, dispatchToken)
            val permissionError = TrackingServiceError.PermissionMissing(
                "Cannot start location foreground service without ACCESS_FINE_LOCATION or ACCESS_COARSE_LOCATION."
            )
            Log.e(TAG, permissionError.message)
            TrackingServiceStateRegistry.update {
                it.copy(
                    phase = if (alreadyActive) it.phase else TrackingServicePhase.ERROR,
                    lastError = permissionError
                )
            }
            if (!alreadyActive) {
                commandCoordinator.registerStopCommand()
                promoteBrieflyIfPreApi34ForStop(
                    TrackingNotificationState(isRouteRecording = true, routeSessionName = null)
                )
                stopSelfResult(startId)
                return START_NOT_STICKY
            }
            return START_STICKY
        }

        val request = parseStartRequestFromIntent(intent)
        if (!isForegroundActive) {
            val saved = NativeLiveShareCredentialStore.load(applicationContext)
            val initialState = TrackingNotificationState(
                isRouteRecording = true,
                routeSessionName = request?.sessionName,
                routeSampleCount = 0,
                isChatLiveSharing = saved?.sessionIds?.isNotEmpty() == true,
                chatSessionCount = saved?.sessionIds?.size ?: 0,
                isFamilyLiveSharing = saved?.familyEnabled == true,
                isLocationAvailable = true
            )
            val startedForeground = promoteToForegroundOrFail(
                notificationState = initialState,
                startId = startId,
                stopSelfImmediately = true
            )
            if (!startedForeground) {
                TrackingLifecycleCoordinator.shared.clearPendingStartDispatch(rawSessionId, dispatchToken)
                return START_NOT_STICKY
            }
        }

        if (request == null) {
            TrackingLifecycleCoordinator.shared.clearPendingStartDispatch(rawSessionId, dispatchToken)
            val invalidError = TrackingServiceError.InvalidStartRequest(
                "Missing or invalid tracking session start extras."
            )
            Log.w(TAG, invalidError.message)
            TrackingServiceStateRegistry.update { it.copy(lastError = invalidError) }
            if (!alreadyActive) {
                val stopSeq = commandCoordinator.registerStopCommand()
                if (commandCoordinator.shouldDetachAfterStop(stopSeq, isControllerActive())) {
                    detachForegroundAndStop(stopSelfResultId = startId)
                }
                return START_NOT_STICKY
            }
            return START_STICKY
        }

        val startSeq = commandCoordinator.registerStartCommand()
        commandChannel.trySend(
            QueuedCommand.StartTracking(
                startId = startId,
                request = request,
                rawSessionId = request.sessionId,
                dispatchToken = dispatchToken,
                seq = startSeq
            )
        )
        return START_STICKY
    }

    private fun handleStickyRestart(startId: Int): Int {
        val savedShare = NativeLiveShareCredentialStore.load(applicationContext)
        if (!permissionChecker.hasLocationPermission()) {
            val error = TrackingServiceError.PermissionMissing(
                "Skipping sticky restart recovery because location permission is not granted."
            )
            Log.w(TAG, error.message)
            TrackingServiceStateRegistry.update {
                it.copy(phase = TrackingServicePhase.ERROR, lastError = error)
            }
            if (savedShare != null) {
                NativeLiveShareCredentialStore.clearAll(applicationContext)
                NativeLiveShareStatusRegistry.update {
                    LiveShareStatusSnapshot(
                        gpsStage = LiveShareStatusSnapshot.GPS_STAGE_PERMISSION_DENIED,
                        gpsError = "Location permission is required to resume background sharing.",
                        locationAvailable = false
                    )
                }
            }
            markUnrecoverableStickySessionsInterruptedAndStop(startId)
            return START_NOT_STICKY
        }

        val initialState = buildNotificationStateFromStore(saved = savedShare, hintRoute = savedShare == null)
        if (!isForegroundActive && !promoteToForegroundOrFail(initialState, startId, stopSelfImmediately = false)) {
            if (savedShare != null) {
                NativeLiveShareStatusRegistry.update { current ->
                    current.copy(
                        gpsStage = LiveShareStatusSnapshot.GPS_STAGE_SIGNAL_UNAVAILABLE,
                        gpsError = "Background location restart was blocked by Android battery or background limits. Reopen ChaTrack to resume.",
                        locationAvailable = false,
                        chatSessionCount = savedShare.sessionIds.size,
                        chatPublishStage = if (savedShare.sessionIds.isNotEmpty()) {
                            LiveShareStatusSnapshot.PUBLISH_STAGE_FAILED
                        } else {
                            LiveShareStatusSnapshot.PUBLISH_STAGE_IDLE
                        },
                        familyEnabled = savedShare.familyEnabled,
                        familyPublishStage = if (savedShare.familyEnabled) {
                            LiveShareStatusSnapshot.PUBLISH_STAGE_FAILED
                        } else {
                            LiveShareStatusSnapshot.PUBLISH_STAGE_IDLE
                        }
                    )
                }
            }
            markUnrecoverableStickySessionsInterruptedAndStop(startId)
            return START_NOT_STICKY
        }

        val startSeq = commandCoordinator.registerStartCommand()
        val stickyToken = TrackingLifecycleCoordinator.shared.registerPendingStickyRecovery()
        commandChannel.trySend(QueuedCommand.StickyRecovery(startId, startSeq, stickyToken))
        return START_STICKY
    }

    private suspend fun executeQueuedCommand(cmd: QueuedCommand) {
        if (isDestroyed) return
        when (cmd) {
            is QueuedCommand.StartTracking -> runStartTrackingCommand(cmd)
            is QueuedCommand.StopTracking -> runStopTrackingCommand(cmd)
            is QueuedCommand.ReconcileLiveShare -> runReconcileLiveShareCommand(cmd)
            is QueuedCommand.ClearAllLiveShare -> runClearAllLiveShareCommand(cmd)
            is QueuedCommand.RetryLiveShare -> {
                retryQueued.set(false)
                if (!isDestroyed) {
                    liveLocationPublisher?.triggerRetry()
                }
            }
            is QueuedCommand.StickyRecovery -> runStickyRecoveryCommand(cmd)
            is QueuedCommand.StartGroupRideRecording -> runStartGroupRideRecordingCommand(cmd)
            is QueuedCommand.UpdateGroupRideRecording -> runUpdateGroupRideRecordingCommand(cmd)
            is QueuedCommand.StopGroupRideRecording -> runStopGroupRideRecordingCommand(cmd)
            is QueuedCommand.ReconcileGroupRideRecording -> {
                groupRideReconcileQueued.set(false)
                if (!isDestroyed) {
                    reconcileGroupRideRecordsRemotely(allowResume = permissionChecker.hasLocationPermission())
                    runOnMainThread {
                        if (isDestroyed) return@runOnMainThread
                        if (isControllerActive()) {
                            updateUnifiedNotification()
                        } else if (!pendingGroupRideRecovery) {
                            if (cmd.startId > 0) {
                                detachForegroundAndStop(stopSelfResultId = cmd.startId)
                            } else {
                                detachForegroundAndStop(stopSelfImmediately = true)
                            }
                        }
                    }
                }
            }
        }
    }

    private fun handleStartGroupRideRecording(intent: Intent, startId: Int): Int {
        val startToken = intent.getLongExtra(EXTRA_GROUP_RIDE_START_TOKEN, 0L).takeIf { it > 0L }
        if (!permissionChecker.hasLocationPermission()) {
            Log.w(TAG, "Cannot start Group Ride recording without location permission.")
            TrackingLifecycleCoordinator.shared.failPendingGroupRideStart(
                startToken,
                LocationEngineError.PermissionDenied("Location permission is required for Group Ride GPS recording.")
            )
            if (!isControllerActive()) {
                promoteBrieflyIfPreApi34ForStop(
                    TrackingNotificationState(isGroupRideRecording = true)
                )
                stopSelfResult(startId)
                return START_NOT_STICKY
            }
            return START_STICKY
        }
        val input = parseGroupRideStartFromIntent(intent)
        if (input == null) {
            Log.w(TAG, "Invalid Group Ride recording start extras.")
            TrackingLifecycleCoordinator.shared.failPendingGroupRideStart(
                startToken,
                LocationEngineError.InvalidConfiguration("Invalid Group Ride recording start parameters.")
            )
            if (!isControllerActive()) {
                stopSelfResult(startId)
                return START_NOT_STICKY
            }
            return START_STICKY
        }
        if (!isForegroundActive) {
            val saved = NativeLiveShareCredentialStore.load(applicationContext)
            val initialState = TrackingNotificationState(
                isRouteRecording = controller.isRouteRecordingActive(),
                routeSessionName = currentRouteSessionName,
                routeSampleCount = currentRouteSampleCount,
                isGroupRideRecording = true,
                groupRideName = input.name,
                groupRideSampleCount = 0,
                isChatLiveSharing = saved?.sessionIds?.isNotEmpty() == true,
                chatSessionCount = saved?.sessionIds?.size ?: 0,
                isFamilyLiveSharing = saved?.familyEnabled == true,
                isLocationAvailable = true
            )
            if (!promoteToForegroundOrFail(initialState, startId, stopSelfImmediately = false)) {
                TrackingLifecycleCoordinator.shared.failPendingGroupRideStart(
                    startToken,
                    LocationEngineError.ProviderFailure("Failed to start Android foreground location service for Group Ride recording.")
                )
                return START_NOT_STICKY
            }
        }
        val seq = commandCoordinator.registerStartCommand()
        val sent = commandChannel.trySend(
            QueuedCommand.StartGroupRideRecording(
                startId = startId,
                seq = seq,
                input = input,
                startToken = startToken
            )
        )
        if (sent.isFailure) {
            commandCoordinator.markStartCommandFinished(seq)
            TrackingLifecycleCoordinator.shared.failPendingGroupRideStart(
                startToken,
                LocationEngineError.ProviderFailure("Service command queue closed before Group Ride recording started.")
            )
        }
        return START_STICKY
    }

    private fun handleUpdateGroupRideRecording(intent: Intent, startId: Int): Int {
        val rideId = intent.getStringExtra(EXTRA_GROUP_RIDE_ID)?.trim().orEmpty()
        if (rideId.isEmpty()) {
            if (!isControllerActive()) stopSelfResult(startId)
            return if (isControllerActive()) START_STICKY else START_NOT_STICKY
        }
        val participantCount = if (intent.hasExtra(EXTRA_GROUP_RIDE_PARTICIPANT_COUNT)) {
            intent.getIntExtra(EXTRA_GROUP_RIDE_PARTICIPANT_COUNT, 1)
        } else {
            null
        }
        val verifiedAuthUserId = NativeGroupRideCredentialStore.resolveAuthenticatedUserId(applicationContext)
            ?: NativeGroupRideCredentialStore.resolveRecoverableUserId(applicationContext)?.takeIf { recoveredUserId ->
                val (activeRideId, _, _) = controller.activeGroupRideInfo()
                val (_, activeUserId, _) = controller.activeGroupRideIdentity()
                activeRideId == rideId && activeUserId == recoveredUserId
            }
        val requestedParticipantUserId = intent.getStringExtra(EXTRA_GROUP_RIDE_PARTICIPANT_USER_ID)
            ?.trim()?.takeIf { it.isNotEmpty() }
        val participantUserId = if (verifiedAuthUserId == null ||
            (requestedParticipantUserId != null && requestedParticipantUserId != verifiedAuthUserId)
        ) {
            Log.w(TAG, "Ignoring Group Ride metadata update without matching verified account identity.")
            if (!isControllerActive()) stopSelfResult(startId)
            return if (isControllerActive()) START_STICKY else START_NOT_STICKY
        } else {
            verifiedAuthUserId
        }
        val update = GroupRideMetadataUpdate(
            name = intent.getStringExtra(EXTRA_GROUP_RIDE_NAME),
            groupUsername = intent.getStringExtra(EXTRA_GROUP_RIDE_USERNAME),
            destination = intent.getStringExtra(EXTRA_GROUP_RIDE_DESTINATION),
            transportCategory = intent.getStringExtra(EXTRA_GROUP_RIDE_CATEGORY),
            role = intent.getStringExtra(EXTRA_GROUP_RIDE_ROLE),
            participantCount = participantCount,
            participantNamesJson = intent.getStringExtra(EXTRA_GROUP_RIDE_PARTICIPANT_NAMES_JSON)
        )
        commandChannel.trySend(QueuedCommand.UpdateGroupRideRecording(startId, rideId, participantUserId, update))
        return if (shouldStayStickyAfterCommand()) START_STICKY else START_NOT_STICKY
    }

    private fun handleStopGroupRideRecording(intent: Intent, startId: Int): Int {
        val rideId = intent.getStringExtra(EXTRA_GROUP_RIDE_ID)?.trim()?.takeIf { it.isNotEmpty() }
        val participantUserId = intent.getStringExtra(EXTRA_GROUP_RIDE_PARTICIPANT_USER_ID)
            ?.trim()?.takeIf { it.isNotEmpty() }
        val endedAtMs = if (intent.hasExtra(EXTRA_GROUP_RIDE_ENDED_AT_MS)) {
            intent.getLongExtra(EXTRA_GROUP_RIDE_ENDED_AT_MS, 0L).takeIf { it > 0L }
        } else {
            null
        }
        val seq = commandCoordinator.registerStopCommand()
        commandChannel.trySend(
            QueuedCommand.StopGroupRideRecording(startId, seq, rideId, participantUserId, endedAtMs)
        )
        return if (shouldStayStickyAfterCommand()) START_STICKY else START_NOT_STICKY
    }

    private suspend fun runStartGroupRideRecordingCommand(cmd: QueuedCommand.StartGroupRideRecording) {
        var resolved = false
        try {
            if (isDestroyed) {
                TrackingLifecycleCoordinator.shared.failPendingGroupRideStart(
                    cmd.startToken,
                    LocationEngineError.ProviderFailure("Tracking service destroyed before Group Ride recording started.")
                )
                resolved = true
                return
            }
            when (val result = controller.startGroupRideRecording(cmd.input)) {
                is LocationEngineStartResult.Started -> {
                    currentGroupRideName = cmd.input.name
                    pendingGroupRideRecovery = false
                    TrackingLifecycleCoordinator.shared.completePendingGroupRideStart(cmd.startToken, result)
                    resolved = true
                    commandCoordinator.markStartCommandFinished(cmd.seq)
                    syncGroupRideLivePublisher(cmd.input.rideId, cmd.input.participantUserId)
                    ensureGroupRideMonitorRunning()
                    registerConnectivityCallbackIfNeeded()
                    updateUnifiedNotification()
                }
                is LocationEngineStartResult.Rejected -> {
                    Log.w(TAG, "Group Ride recording rejected: ${result.error.message}")
                    TrackingLifecycleCoordinator.shared.completePendingGroupRideStart(cmd.startToken, result)
                    resolved = true
                    detachIfCommandPermitsStartFailure(cmd.seq, cmd.startId)
                }
            }
        } finally {
            if (!resolved) {
                TrackingLifecycleCoordinator.shared.failPendingGroupRideStart(
                    cmd.startToken,
                    LocationEngineError.ProviderFailure("Group Ride recording failed unexpectedly during startup.")
                )
            }
            commandCoordinator.markStartCommandFinished(cmd.seq)
        }
    }

    private suspend fun runUpdateGroupRideRecordingCommand(cmd: QueuedCommand.UpdateGroupRideRecording) {
        if (isDestroyed) return
        controller.updateGroupRideRecordingMetadata(cmd.rideId, cmd.update, cmd.participantUserId)
        updateUnifiedNotification()
    }

    private suspend fun runStopGroupRideRecordingCommand(cmd: QueuedCommand.StopGroupRideRecording) {
        try {
            if (isDestroyed) return
            groupRideMonitorJob?.cancel()
            groupRideMonitorJob = null
            pendingGroupRideRecovery = false
            controller.stopGroupRideRecording(
                rideId = cmd.rideId,
                participantUserId = cmd.participantUserId,
                targetStatus = GroupRideLocalStatus.COMPLETED,
                endedAtMs = cmd.endedAtMs
            )
            NativeGroupRideCredentialStore.clearRide(applicationContext, cmd.rideId, cmd.participantUserId)
            clearGroupRideLivePublisher(cmd.rideId)
            currentGroupRideName = null
            currentGroupRideSampleCount = 0
            currentGroupRideLocationAvailable = true
            maybeUnregisterConnectivityCallback()
        } finally {
            runOnMainThread {
                if (isDestroyed) return@runOnMainThread
                if (commandCoordinator.shouldDetachAfterStop(cmd.seq, isControllerActive())) {
                    detachForegroundAndStop(stopSelfResultId = cmd.startId)
                } else {
                    updateUnifiedNotification()
                }
            }
        }
    }

    private suspend fun runStartTrackingCommand(cmd: QueuedCommand.StartTracking) {
        val request = cmd.request ?: return
        try {
            if (isDestroyed) return
            when (val outcome = controller.startSession(request)) {
                is SessionStartOutcome.Started -> {
                    currentRouteSessionName = request.sessionName
                    commandCoordinator.markStartCommandFinished(cmd.seq)
                    updateUnifiedNotification()
                }
                is SessionStartOutcome.AlreadyActiveSameSession -> {
                    commandCoordinator.markStartCommandFinished(cmd.seq)
                    updateUnifiedNotification()
                    Log.d(TAG, "Ignoring duplicate start for active session '${outcome.sessionId}'.")
                }
                is SessionStartOutcome.AlreadyActiveDifferentSession -> {
                    commandCoordinator.markStartCommandFinished(cmd.seq)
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
                    updateUnifiedNotification()
                }
                is SessionStartOutcome.Cancelled -> {
                    detachIfCommandPermitsStartFailure(cmd.seq, cmd.startId)
                }
                is SessionStartOutcome.InvalidRequest -> {
                    Log.w(TAG, outcome.error.message)
                    detachIfCommandPermitsStartFailure(cmd.seq, cmd.startId)
                }
                is SessionStartOutcome.Failed -> {
                    Log.e(TAG, "Native tracking failed to start: ${outcome.error.message}", outcome.error.cause)
                    detachIfCommandPermitsStartFailure(cmd.seq, cmd.startId)
                }
            }
        } finally {
            TrackingLifecycleCoordinator.shared.clearPendingStartDispatch(cmd.rawSessionId, cmd.dispatchToken)
            commandCoordinator.markStartCommandFinished(cmd.seq)
        }
    }

    private suspend fun runStopTrackingCommand(cmd: QueuedCommand.StopTracking) {
        try {
            if (isDestroyed) return
            controller.stopSession(TrackingSessionStatus.COMPLETED)
            currentRouteSessionName = null
            currentRouteSampleCount = 0
            currentRouteLocationAvailable = true
        } finally {
            runOnMainThread {
                if (isDestroyed) return@runOnMainThread
                if (commandCoordinator.shouldDetachAfterStop(cmd.seq, isControllerActive())) {
                    detachForegroundAndStop(stopSelfResultId = cmd.startId)
                } else {
                    updateUnifiedNotification()
                }
            }
        }
    }

    private suspend fun runReconcileLiveShareCommand(cmd: QueuedCommand.ReconcileLiveShare) {
        try {
            if (isDestroyed) return
            // Superseded rapid start/stop live-share commands can safely yield to the newer queue entry
            // since reconcile reads the latest persisted state from NativeLiveShareCredentialStore.
            if (cmd.seq >= latestLiveShareCommandSeq.get()) {
                reconcileLiveShareFromStore()
            }
        } finally {
            commandCoordinator.markStartCommandFinished(cmd.seq)
            runOnMainThread {
                if (isDestroyed) return@runOnMainThread
                val active = isControllerActive()
                val shouldDetach = commandCoordinator.shouldDetachAfterStop(cmd.seq, active) ||
                    (!active && commandCoordinator.shouldDetachAfterStartFailure(cmd.seq, active))
                if (shouldDetach) {
                    detachForegroundAndStop(stopSelfResultId = cmd.startId)
                } else if (active) {
                    updateUnifiedNotification()
                }
            }
        }
    }

    private suspend fun runClearAllLiveShareCommand(cmd: QueuedCommand.ClearAllLiveShare) {
        try {
            if (isDestroyed) return
            val priorSnapshot = if (cmd.preserveAuthExpiredError) {
                liveLocationPublisher?.currentStatus() ?: NativeLiveShareStatusRegistry.current()
            } else {
                null
            }
            unregisterConnectivityCallback()
            controller.setGroupRideLivePublisherObserver(null)
            activeGroupRideLivePublishId = null
            liveLocationPublisher?.close(preservePermissionDenied = false)
            liveLocationPublisher = null
            controller.stopLiveShareConsumer(TrackingConsumerId.CHAT_LIVE_SHARE)
            controller.stopLiveShareConsumer(TrackingConsumerId.FAMILY_LIVE_SHARE)
            val hasPerm = permissionChecker.hasLocationPermission()
            val settingsEnabled = settingsInspector.isLocationEnabled()
            val precision = locationEngine.currentLocationPrecision()
            NativeLiveShareStatusRegistry.update {
                if (cmd.preserveAuthExpiredError && priorSnapshot != null) {
                    val hadChat = priorSnapshot.chatSessionCount > 0 ||
                        priorSnapshot.chatPublishStage == LiveShareStatusSnapshot.PUBLISH_STAGE_FAILED
                    val hadFamily = priorSnapshot.familyEnabled ||
                        priorSnapshot.familyPublishStage == LiveShareStatusSnapshot.PUBLISH_STAGE_FAILED
                    LiveShareStatusSnapshot(
                        locationAvailable = hasPerm && settingsEnabled,
                        locationServicesEnabled = settingsEnabled,
                        locationPrecision = precision,
                        chatPublishStage = if (hadChat) {
                            LiveShareStatusSnapshot.PUBLISH_STAGE_FAILED
                        } else {
                            LiveShareStatusSnapshot.PUBLISH_STAGE_IDLE
                        },
                        chatError = if (hadChat) {
                            priorSnapshot.chatError
                                ?: "Session expired. Reopen ChaTrack to resume live location sharing."
                        } else {
                            null
                        },
                        chatStoppedByUser = priorSnapshot.chatStoppedByUser,
                        chatStoppedSessionIds = priorSnapshot.chatStoppedSessionIds,
                        familyPublishStage = if (hadFamily) {
                            LiveShareStatusSnapshot.PUBLISH_STAGE_FAILED
                        } else {
                            LiveShareStatusSnapshot.PUBLISH_STAGE_IDLE
                        },
                        familyError = if (hadFamily) {
                            priorSnapshot.familyError
                                ?: "Session expired. Reopen ChaTrack to resume Family location updates."
                        } else {
                            null
                        }
                    )
                } else {
                    LiveShareStatusSnapshot(
                        locationAvailable = hasPerm && settingsEnabled,
                        locationServicesEnabled = settingsEnabled,
                        locationPrecision = precision
                    )
                }
            }
        } finally {
            runOnMainThread {
                if (isDestroyed) return@runOnMainThread
                if (commandCoordinator.shouldDetachAfterStop(cmd.seq, isControllerActive())) {
                    detachForegroundAndStop(stopSelfResultId = cmd.startId)
                } else {
                    updateUnifiedNotification()
                }
            }
        }
    }

    private suspend fun runStickyRecoveryCommand(cmd: QueuedCommand.StickyRecovery) {
        try {
            if (isDestroyed) return
            val routeOutcome = controller.recoverUnfinishedRecordingSession()
            if (routeOutcome is SessionStartOutcome.Failed ||
                routeOutcome is SessionStartOutcome.InvalidRequest
            ) {
                controller.markUnrecoverableNativeSessionsInterrupted()
            }

            if (!isDestroyed) {
                reconcileGroupRideRecordsRemotely(allowResume = permissionChecker.hasLocationPermission())
                reconcileLiveShareFromStore()
            }
        } finally {
            TrackingLifecycleCoordinator.shared.clearPendingStickyRecovery(cmd.stickyToken)
            commandCoordinator.markStartCommandFinished(cmd.seq)
            runOnMainThread {
                if (isDestroyed) return@runOnMainThread
                if (!isControllerActive() &&
                    !pendingGroupRideRecovery &&
                    commandCoordinator.shouldDetachAfterStartFailure(cmd.seq, false)
                ) {
                    detachForegroundAndStop(stopSelfResultId = cmd.startId)
                } else if (isControllerActive()) {
                    updateUnifiedNotification()
                }
            }
        }
    }

    private suspend fun reconcileGroupRideRecordsRemotely(allowResume: Boolean) {
        val currentUserId = NativeGroupRideCredentialStore.resolveRecoverableUserId(applicationContext)
            ?.takeIf { it.isNotBlank() }
            ?: run {
                pendingGroupRideRecovery = false
                return
            }
        val summary = runCatching {
            groupRideRecoveryCoordinator.reconcileUnfinishedRecords(
                participantUserId = currentUserId,
                loadCredentials = { rideId, expectedUserId ->
                    NativeGroupRideCredentialStore.resolveForRide(applicationContext, rideId, expectedUserId)
                },
                onVerifiedSessionRotated = { rotated ->
                    if (rotated.verifiedUserId == currentUserId) {
                        NativeGroupRideCredentialStore.syncVerifiedAuthSession(applicationContext, rotated)
                        if (rotated.refreshToken.isNotBlank()) {
                            NativeLiveShareCredentialStore.updateTokens(
                                applicationContext,
                                rotated.accessToken,
                                rotated.refreshToken
                            )
                        }
                    }
                },
                onResumeRide = { record, outcome ->
                    val ownerId = record.participantUserId
                    if (!allowResume || isDestroyed || ownerId.isNullOrBlank() || ownerId != currentUserId) {
                        false
                    } else {
                        val resumeInput = NewGroupRideRecord(
                            rideId = record.rideId,
                            participantUserId = ownerId,
                            trackingSessionId = record.trackingSessionId,
                            localRecordId = record.localRecordId,
                            name = outcome.name ?: record.name,
                            groupUsername = record.groupUsername,
                            destination = record.destination,
                            transportCategory = record.transportCategory,
                            role = record.role,
                            participantCount = outcome.participantCount,
                            participantNamesJson = record.participantNamesJson,
                            createdAt = record.createdAt,
                            startedAt = record.startedAt,
                            updatedAt = System.currentTimeMillis()
                        )
                        when (controller.startGroupRideRecording(resumeInput)) {
                            is LocationEngineStartResult.Started -> {
                                currentGroupRideName = resumeInput.name
                                currentGroupRideSampleCount = record.sampleCount
                                syncGroupRideLivePublisher(record.rideId, ownerId)
                                ensureGroupRideMonitorRunning()
                                true
                            }
                            is LocationEngineStartResult.Rejected -> false
                        }
                    }
                },
                onRideFinalized = { rideId, _ ->
                    NativeGroupRideCredentialStore.clearRide(applicationContext, rideId, currentUserId)
                    clearGroupRideLivePublisher(rideId)
                }
            )
        }.getOrNull() ?: return

        pendingGroupRideRecovery = summary.hasPendingRetry
        if (summary.hasPendingRetry || controller.isGroupRideRecordingActive()) {
            registerConnectivityCallbackIfNeeded()
        } else {
            maybeUnregisterConnectivityCallback()
        }
    }

    private fun ensureGroupRideMonitorRunning() {
        if (isDestroyed || !controller.isGroupRideRecordingActive()) return
        if (groupRideMonitorJob?.isActive == true) return
        groupRideMonitorJob = serviceScope.launch(Dispatchers.IO) {
            var monitorDelayMs = GROUP_RIDE_MONITOR_INTERVAL_MS
            while (isActive && !isDestroyed && controller.isGroupRideRecordingActive()) {
                delay(monitorDelayMs)
                if (isDestroyed || !controller.isGroupRideRecordingActive()) break
                val (activeRideId, _, _) = controller.activeGroupRideInfo()
                val (_, activeUserId, _) = controller.activeGroupRideIdentity()
                if (activeRideId == null || activeUserId.isNullOrBlank()) break
                val creds = NativeGroupRideCredentialStore.resolveForRide(
                    applicationContext,
                    activeRideId,
                    activeUserId
                ) ?: continue
                when (val outcome = groupRideStatusTransport.checkRideStatus(creds)) {
                    is GroupRideRemoteStatusOutcome.StillActive -> {
                        monitorDelayMs = GROUP_RIDE_MONITOR_INTERVAL_MS
                        pendingGroupRideRecovery = false
                        outcome.rotatedVerifiedSession?.let { rotated ->
                            if (rotated.verifiedUserId == activeUserId) {
                                NativeGroupRideCredentialStore.syncVerifiedAuthSession(
                                    applicationContext,
                                    rotated
                                )
                                if (rotated.refreshToken.isNotBlank()) {
                                    NativeLiveShareCredentialStore.updateTokens(
                                        applicationContext,
                                        rotated.accessToken,
                                        rotated.refreshToken
                                    )
                                }
                            }
                        }
                        if (outcome.name != null || outcome.participantCount > 0) {
                            controller.updateGroupRideRecordingMetadata(
                                activeRideId,
                                GroupRideMetadataUpdate(
                                    name = outcome.name,
                                    participantCount = outcome.participantCount
                                ),
                                participantUserId = activeUserId
                            )
                        }
                    }
                    is GroupRideRemoteStatusOutcome.EndedOrRemoved -> {
                        outcome.rotatedVerifiedSession?.let { rotated ->
                            if (rotated.verifiedUserId == activeUserId) {
                                NativeGroupRideCredentialStore.syncVerifiedAuthSession(
                                    applicationContext,
                                    rotated
                                )
                                if (rotated.refreshToken.isNotBlank()) {
                                    NativeLiveShareCredentialStore.updateTokens(
                                        applicationContext,
                                        rotated.accessToken,
                                        rotated.refreshToken
                                    )
                                }
                            }
                        }
                        controller.stopGroupRideRecording(
                            rideId = activeRideId,
                            participantUserId = activeUserId,
                            targetStatus = GroupRideLocalStatus.COMPLETED,
                            endedAtMs = outcome.endedAtMs
                        )
                        NativeGroupRideCredentialStore.clearRide(applicationContext, activeRideId, activeUserId)
                        clearGroupRideLivePublisher(activeRideId)
                        pendingGroupRideRecovery = false
                        currentGroupRideName = null
                        currentGroupRideSampleCount = 0
                        currentGroupRideLocationAvailable = true
                        maybeUnregisterConnectivityCallback()
                        runOnMainThread {
                            if (isDestroyed) return@runOnMainThread
                            if (!isControllerActive()) {
                                detachForegroundAndStop(stopSelfImmediately = true)
                            } else {
                                updateUnifiedNotification()
                            }
                        }
                        break
                    }
                    is GroupRideRemoteStatusOutcome.TransientFailure -> {
                        if (outcome.retryable) {
                            pendingGroupRideRecovery = true
                            registerConnectivityCallbackIfNeeded()
                            monitorDelayMs = minOf(monitorDelayMs * 2L, GROUP_RIDE_MONITOR_MAX_BACKOFF_MS)
                        } else {
                            monitorDelayMs = GROUP_RIDE_MONITOR_MAX_BACKOFF_MS
                        }
                    }
                }
            }
        }
    }

    private suspend fun reconcileLiveShareFromStore() {
        if (isDestroyed) return
        val saved = NativeLiveShareCredentialStore.load(applicationContext)
        val stoppedState = NativeLiveShareCredentialStore.loadStoppedChatState(applicationContext)
        val stoppedByUser = stoppedState?.stoppedByUser == true && stoppedState.sessionIds.isNotEmpty()
        val stoppedSessionIds = stoppedState?.sessionIds.orEmpty()
        val desiredChatIds = saved?.sessionIds.orEmpty()
        val desiredFamily = saved?.familyEnabled == true
        val hasPerm = permissionChecker.hasLocationPermission()
        val settingsEnabled = settingsInspector.isLocationEnabled()
        val precision = locationEngine.currentLocationPrecision()

        val hasActiveGroupRidePublish = activeGroupRideLivePublishId != null && controller.isGroupRideRecordingActive()
        if (saved == null || (!desiredChatIds.isNotEmpty() && !desiredFamily)) {
            if (hasActiveGroupRidePublish) {
                liveLocationPublisher?.updateTargets(emptySet(), false)
                controller.stopLiveShareConsumer(TrackingConsumerId.CHAT_LIVE_SHARE)
                controller.stopLiveShareConsumer(TrackingConsumerId.FAMILY_LIVE_SHARE)
                return
            }
            maybeUnregisterConnectivityCallback()
            controller.setGroupRideLivePublisherObserver(null)
            liveLocationPublisher?.close(preservePermissionDenied = !hasPerm)
            liveLocationPublisher = null
            controller.stopLiveShareConsumer(TrackingConsumerId.CHAT_LIVE_SHARE)
            controller.stopLiveShareConsumer(TrackingConsumerId.FAMILY_LIVE_SHARE)
            if (hasPerm && !isDestroyed) {
                controller.reconcileLocationPermissionPrecision()
            }
            NativeLiveShareStatusRegistry.update {
                LiveShareStatusSnapshot(
                    gpsStage = if (!hasPerm) {
                        LiveShareStatusSnapshot.GPS_STAGE_PERMISSION_DENIED
                    } else {
                        LiveShareStatusSnapshot.GPS_STAGE_IDLE
                    },
                    gpsError = if (!hasPerm) {
                        "Location permission is required for background sharing."
                    } else {
                        null
                    },
                    locationAvailable = hasPerm && settingsEnabled,
                    locationServicesEnabled = settingsEnabled,
                    locationPrecision = precision,
                    chatStoppedByUser = stoppedByUser,
                    chatStoppedSessionIds = stoppedSessionIds.sorted()
                )
            }
            return
        }

        if (!hasPerm) {
            maybeUnregisterConnectivityCallback()
            liveLocationPublisher?.close()
            liveLocationPublisher = null
            controller.stopLiveShareConsumer(TrackingConsumerId.CHAT_LIVE_SHARE)
            controller.stopLiveShareConsumer(TrackingConsumerId.FAMILY_LIVE_SHARE)
            NativeLiveShareCredentialStore.clearAll(applicationContext)
            NativeLiveShareStatusRegistry.update {
                LiveShareStatusSnapshot(
                    gpsStage = LiveShareStatusSnapshot.GPS_STAGE_PERMISSION_DENIED,
                    gpsError = "Location permission is required for background sharing.",
                    locationAvailable = false,
                    locationServicesEnabled = settingsEnabled,
                    locationPrecision = LiveShareStatusSnapshot.PRECISION_NONE
                )
            }
            return
        }

        val existingPublisher = liveLocationPublisher
        if (existingPublisher != null &&
            LiveLocationSampleValidator.evaluateTokenUpdate(
                existingPublisher.currentAccessToken(),
                saved.accessToken
            ) == LiveLocationSampleValidator.TokenUpdateDecision.ACCEPT_IDENTITY_CHANGED
        ) {
            existingPublisher.close(preservePermissionDenied = false)
            liveLocationPublisher = null
        }

        val publisher = liveLocationPublisher ?: NativeLiveLocationPublisher(
            supabaseUrl = saved.supabaseUrl,
            publishableKey = saved.publishableKey,
            accessToken = saved.accessToken,
            refreshToken = saved.refreshToken,
            initialChatSessionIds = desiredChatIds,
            initialFamilyEnabled = desiredFamily,
            scope = serviceScope,
            onStatusChanged = { snapshot ->
                NativeLiveShareStatusRegistry.update { snapshot }
                runOnMainThread {
                    if (!isDestroyed) {
                        updateUnifiedNotification()
                    }
                }
            },
            onTokensRotated = { rotatedAccess, rotatedRefresh ->
                NativeLiveShareCredentialStore.updateTokens(
                    applicationContext,
                    rotatedAccess,
                    rotatedRefresh
                )
                val activeAuthSession = NativeGroupRideCredentialStore.loadAuthSession(applicationContext)
                if (activeAuthSession != null && !isDestroyed) {
                    serviceScope.launch(Dispatchers.IO) {
                        val verification = sessionVerifier.verifyAccessToken(
                            supabaseUrl = activeAuthSession.supabaseUrl,
                            publishableKey = activeAuthSession.publishableKey,
                            accessToken = rotatedAccess,
                            refreshToken = rotatedRefresh
                        )
                        if (!isDestroyed &&
                            verification is SessionVerificationOutcome.Verified &&
                            verification.session.verifiedUserId == activeAuthSession.verifiedUserId
                        ) {
                            NativeGroupRideCredentialStore.syncVerifiedAuthSession(
                                applicationContext,
                                verification.session
                            )
                        }
                    }
                }
            },
            onChatSessionRevoked = { revokedSessionId ->
                NativeLiveShareCredentialStore.removeChatSessionId(applicationContext, revokedSessionId)
                enqueueStopReconcileFromRevocation("revoked_chat_share")
            },
            onFamilyAuthorizationRevoked = {
                NativeLiveShareCredentialStore.clearFamilySharing(applicationContext)
                enqueueStopReconcileFromRevocation("revoked_family_share")
            },
            onGroupRideRevoked = { revokedRideId ->
                clearGroupRideLivePublisher(revokedRideId)
            },
            onSessionAuthRevoked = {
                NativeLiveShareCredentialStore.clearAll(applicationContext)
                enqueueClearAllFromRevocation()
            },
            settingsInspector = { settingsInspector.isLocationEnabled() },
            permissionChecker = { permissionChecker.hasLocationPermission() },
            precisionProvider = { locationEngine.currentLocationPrecision() }
        ).also {
            liveLocationPublisher = it
        }

        publisher.updateAuth(
            supabaseUrl = saved.supabaseUrl,
            publishableKey = saved.publishableKey,
            accessToken = saved.accessToken,
            refreshToken = saved.refreshToken
        )
        publisher.updateTargets(
            chatSessionIds = desiredChatIds,
            familyEnabled = desiredFamily
        )
        publisher.syncEnvironmentState(
            locationServicesEnabled = settingsEnabled,
            locationPrecision = precision,
            chatStoppedByUser = stoppedByUser,
            chatStoppedSessionIds = stoppedSessionIds
        )
        registerConnectivityCallbackIfNeeded()

        if (desiredChatIds.isNotEmpty() && !isDestroyed) {
            val chatResult = controller.startLiveShareConsumer(
                consumerId = TrackingConsumerId.CHAT_LIVE_SHARE,
                observer = publisher,
                config = TrackingServiceController.DEFAULT_CHAT_LIVE_SHARE_CONFIG
            )
            if (chatResult is LocationEngineStartResult.Rejected) {
                Log.w(TAG, "Native Chat live-sharing GPS start rejected: ${chatResult.error.message}")
                publisher.onError(chatResult.error)
            }
        } else {
            controller.stopLiveShareConsumer(TrackingConsumerId.CHAT_LIVE_SHARE)
        }

        if (desiredFamily && !isDestroyed) {
            val familyResult = controller.startLiveShareConsumer(
                consumerId = TrackingConsumerId.FAMILY_LIVE_SHARE,
                observer = publisher,
                config = TrackingServiceController.DEFAULT_FAMILY_LIVE_SHARE_CONFIG
            )
            if (familyResult is LocationEngineStartResult.Rejected) {
                Log.w(TAG, "Native Family live-sharing GPS start rejected: ${familyResult.error.message}")
                publisher.onError(familyResult.error)
            }
        } else {
            controller.stopLiveShareConsumer(TrackingConsumerId.FAMILY_LIVE_SHARE)
        }

        if (!isDestroyed && hasPerm) {
            controller.reconcileLocationPermissionPrecision()
        }
    }

    private fun syncGroupRideLivePublisher(rideId: String, participantUserId: String?) {
        if (isDestroyed || rideId.isBlank()) return
        val creds = NativeGroupRideCredentialStore.resolveForRide(
            applicationContext,
            rideId,
            participantUserId
        ) ?: return
        if (creds.supabaseUrl.isBlank() || creds.publishableKey.isBlank() || creds.accessToken.isBlank()) {
            return
        }
        activeGroupRideLivePublishId = rideId
        val existingPublisher = liveLocationPublisher
        if (existingPublisher != null &&
            LiveLocationSampleValidator.evaluateTokenUpdate(
                existingPublisher.currentAccessToken(),
                creds.accessToken
            ) == LiveLocationSampleValidator.TokenUpdateDecision.ACCEPT_IDENTITY_CHANGED
        ) {
            controller.setGroupRideLivePublisherObserver(null)
            existingPublisher.close(preservePermissionDenied = false)
            liveLocationPublisher = null
        }

        val publisher = liveLocationPublisher ?: NativeLiveLocationPublisher(
            supabaseUrl = creds.supabaseUrl,
            publishableKey = creds.publishableKey,
            accessToken = creds.accessToken,
            refreshToken = creds.refreshToken,
            initialGroupRideIds = setOf(rideId),
            scope = serviceScope,
            onStatusChanged = { snapshot ->
                NativeLiveShareStatusRegistry.update { snapshot }
            },
            onTokensRotated = { rotatedAccess, rotatedRefresh ->
                NativeLiveShareCredentialStore.updateTokens(
                    applicationContext,
                    rotatedAccess,
                    rotatedRefresh
                )
                val activeAuthSession = NativeGroupRideCredentialStore.loadAuthSession(applicationContext)
                if (activeAuthSession != null && !isDestroyed) {
                    serviceScope.launch(Dispatchers.IO) {
                        val verification = sessionVerifier.verifyAccessToken(
                            supabaseUrl = activeAuthSession.supabaseUrl,
                            publishableKey = activeAuthSession.publishableKey,
                            accessToken = rotatedAccess,
                            refreshToken = rotatedRefresh
                        )
                        if (!isDestroyed &&
                            verification is SessionVerificationOutcome.Verified &&
                            verification.session.verifiedUserId == activeAuthSession.verifiedUserId
                        ) {
                            NativeGroupRideCredentialStore.syncVerifiedAuthSession(
                                applicationContext,
                                verification.session
                            )
                        }
                    }
                }
            },
            onChatSessionRevoked = { revokedSessionId ->
                NativeLiveShareCredentialStore.removeChatSessionId(applicationContext, revokedSessionId)
                enqueueStopReconcileFromRevocation("revoked_chat_share")
            },
            onFamilyAuthorizationRevoked = {
                NativeLiveShareCredentialStore.clearFamilySharing(applicationContext)
                enqueueStopReconcileFromRevocation("revoked_family_share")
            },
            onGroupRideRevoked = { revokedRideId ->
                clearGroupRideLivePublisher(revokedRideId)
            },
            onSessionAuthRevoked = {
                NativeLiveShareCredentialStore.clearAll(applicationContext)
                enqueueClearAllFromRevocation()
            },
            settingsInspector = { settingsInspector.isLocationEnabled() },
            permissionChecker = { permissionChecker.hasLocationPermission() },
            precisionProvider = { locationEngine.currentLocationPrecision() }
        ).also {
            liveLocationPublisher = it
        }

        publisher.updateAuth(
            supabaseUrl = creds.supabaseUrl,
            publishableKey = creds.publishableKey,
            accessToken = creds.accessToken,
            refreshToken = creds.refreshToken
        )
        publisher.updateGroupRideTargets(setOf(rideId))
        controller.setGroupRideLivePublisherObserver(publisher)
    }

    private fun clearGroupRideLivePublisher(rideId: String?) {
        if (rideId != null && activeGroupRideLivePublishId != rideId) return
        activeGroupRideLivePublishId = null
        controller.setGroupRideLivePublisherObserver(null)
        liveLocationPublisher?.updateGroupRideTargets(emptySet())
        val savedLiveShare = NativeLiveShareCredentialStore.load(applicationContext)
        val hasChatOrFamily = savedLiveShare != null &&
            (savedLiveShare.sessionIds.isNotEmpty() || savedLiveShare.familyEnabled)
        if (!hasChatOrFamily) {
            liveLocationPublisher?.close(preservePermissionDenied = false)
            liveLocationPublisher = null
        }
    }

    private fun registerConnectivityCallbackIfNeeded() {
        if (connectivityCallback != null || isDestroyed) return
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) return
        val manager = getSystemService(ConnectivityManager::class.java) ?: return
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                enqueueRetryLiveShare(-1)
                enqueueReconcileGroupRideRecording(-1)
            }
        }
        runCatching {
            manager.registerDefaultNetworkCallback(callback)
            connectivityCallback = callback
        }
    }

    private fun shouldMonitorConnectivity(): Boolean {
        return liveLocationPublisher != null ||
            controller.isGroupRideRecordingActive() ||
            pendingGroupRideRecovery
    }

    private fun maybeUnregisterConnectivityCallback() {
        if (!shouldMonitorConnectivity()) {
            unregisterConnectivityCallback()
        }
    }

    private fun unregisterConnectivityCallback() {
        val callback = connectivityCallback ?: return
        connectivityCallback = null
        val manager = getSystemService(ConnectivityManager::class.java) ?: return
        runCatching {
            manager.unregisterNetworkCallback(callback)
        }
    }

    private fun markUnrecoverableStickySessionsInterruptedAndStop(startId: Int) {
        val stickySeq = commandCoordinator.registerRecoveryFailureCommand()
        serviceScope.launch {
            try {
                controller.markUnrecoverableNativeSessionsInterrupted()
                reconcileGroupRideRecordsRemotely(allowResume = false)
            } finally {
                runOnMainThread {
                    if (isDestroyed) return@runOnMainThread
                    if (commandCoordinator.shouldStopAfterStickyFailure(stickySeq, isControllerActive())) {
                        stopSelfResult(startId)
                    }
                }
            }
        }
    }

    private fun detachIfCommandPermitsStartFailure(startSeq: Long, startId: Int) {
        runOnMainThread {
            if (isDestroyed) return@runOnMainThread
            if (commandCoordinator.shouldDetachAfterStartFailure(startSeq, isControllerActive())) {
                detachForegroundAndStop(stopSelfResultId = startId)
            } else {
                updateUnifiedNotification()
            }
        }
    }

    private fun detachForegroundAndStop(
        stopSelfResultId: Int? = null,
        stopSelfImmediately: Boolean = false
    ) {
        isForegroundActive = false
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        if (stopSelfImmediately) {
            stopSelf()
        } else if (stopSelfResultId != null && stopSelfResultId > 0) {
            stopSelfResult(stopSelfResultId)
        } else {
            stopSelf()
        }
    }

    private fun buildCurrentNotificationState(): TrackingNotificationState {
        val routeState = TrackingServiceStateRegistry.current()
        val liveStatus = NativeLiveShareStatusRegistry.current()
        val isRoute = controller.isRouteRecordingActive()
        val (_, groupRideNameSnapshot, groupRideSamplesSnapshot) = controller.activeGroupRideInfo()
        val isGroupRide = controller.isGroupRideRecordingActive()
        val isChat = controller.hasLiveShareConsumer(TrackingConsumerId.CHAT_LIVE_SHARE)
        val isFamily = controller.hasLiveShareConsumer(TrackingConsumerId.FAMILY_LIVE_SHARE)
        val settingsEnabled = settingsInspector.isLocationEnabled()
        val locationServicesDisabled = !settingsEnabled ||
            liveStatus.gpsStage == LiveShareStatusSnapshot.GPS_STAGE_LOCATION_SERVICES_DISABLED
        val locationAvailable = if (isRoute && !isChat && !isFamily) {
            currentRouteLocationAvailable && routeState.isLocationAvailable && settingsEnabled
        } else if (isGroupRide && !isRoute && !isChat && !isFamily) {
            currentGroupRideLocationAvailable && settingsEnabled
        } else {
            currentRouteLocationAvailable &&
                currentGroupRideLocationAvailable &&
                routeState.isLocationAvailable &&
                liveStatus.locationAvailable &&
                settingsEnabled
        }
        return TrackingNotificationState(
            isRouteRecording = isRoute,
            routeSessionName = currentRouteSessionName ?: routeState.activeSessionId,
            routeSampleCount = if (currentRouteSampleCount > 0) currentRouteSampleCount else routeState.sampleCount,
            isGroupRideRecording = isGroupRide,
            groupRideName = currentGroupRideName ?: groupRideNameSnapshot,
            groupRideSampleCount = maxOf(currentGroupRideSampleCount, groupRideSamplesSnapshot),
            isChatLiveSharing = isChat,
            chatSessionCount = liveStatus.chatSessionCount,
            isFamilyLiveSharing = isFamily,
            isLocationAvailable = locationAvailable,
            locationServicesDisabled = locationServicesDisabled
        )
    }

    private fun buildNotificationStateFromStore(
        saved: NativeLiveShareCredentialStore.Credentials? = NativeLiveShareCredentialStore.load(applicationContext),
        hintChat: Boolean = false,
        hintFamily: Boolean = false,
        hintRoute: Boolean = false
    ): TrackingNotificationState {
        val isRoute = controller.isRouteRecordingActive() || hintRoute
        val (_, groupRideNameSnapshot, groupRideSamplesSnapshot) = controller.activeGroupRideInfo()
        val isGroupRide = controller.isGroupRideRecordingActive()
        val chatCount = saved?.sessionIds?.size ?: if (hintChat) 1 else 0
        val isChat = chatCount > 0 || controller.hasLiveShareConsumer(TrackingConsumerId.CHAT_LIVE_SHARE)
        val isFamily = saved?.familyEnabled == true || hintFamily || controller.hasLiveShareConsumer(TrackingConsumerId.FAMILY_LIVE_SHARE)
        val settingsEnabled = settingsInspector.isLocationEnabled()
        return TrackingNotificationState(
            isRouteRecording = isRoute,
            routeSessionName = currentRouteSessionName,
            routeSampleCount = currentRouteSampleCount,
            isGroupRideRecording = isGroupRide,
            groupRideName = currentGroupRideName ?: groupRideNameSnapshot,
            groupRideSampleCount = maxOf(currentGroupRideSampleCount, groupRideSamplesSnapshot),
            isChatLiveSharing = isChat,
            chatSessionCount = chatCount,
            isFamilyLiveSharing = isFamily,
            isLocationAvailable = settingsEnabled,
            locationServicesDisabled = !settingsEnabled
        )
    }

    private fun updateUnifiedNotification() {
        if (!isControllerActive()) return
        notificationManager.updateNotificationIfPermitted(buildCurrentNotificationState())
    }

    private fun promoteBrieflyIfPreApi34ForStop(state: TrackingNotificationState) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
            Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE
        ) {
            if (promoteToForegroundSilently(state)) {
                ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
            }
        }
    }

    private fun promoteToForegroundSilently(state: TrackingNotificationState): Boolean {
        val notification = notificationManager.buildTrackingNotification(state)
        return runCatching {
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
        }.getOrDefault(false)
    }

    private fun promoteToForegroundOrFail(
        notificationState: TrackingNotificationState,
        startId: Int,
        stopSelfImmediately: Boolean
    ): Boolean {
        val notification = notificationManager.buildTrackingNotification(notificationState)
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
            isForegroundActive = true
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
            if (stopSelfImmediately) {
                stopSelfResult(startId)
            }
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
            if (stopSelfImmediately) {
                stopSelfResult(startId)
            }
            false
        }
    }

    private fun isControllerActive(): Boolean = controller.hasAnyLocationOwner()

    private fun runOnMainThread(block: () -> Unit) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            block()
        } else {
            mainHandler.post(block)
        }
    }

    override fun onDestroy() {
        isDestroyed = true
        isServiceRunning = false
        isServiceStartDispatched = false
        isForegroundActive = false
        groupRideMonitorJob?.cancel()
        groupRideMonitorJob = null
        commandWorkerJob?.cancel()
        commandWorkerJob = null
        commandChannel.close()
        unregisterConnectivityCallback()
        controller.setGroupRideLivePublisherObserver(null)
        activeGroupRideLivePublishId = null
        liveLocationPublisher?.close()
        liveLocationPublisher = null
        TrackingLifecycleCoordinator.shared.failAllPendingGroupRideStarts(
            "Tracking service destroyed before Group Ride recording started."
        )
        val hadPendingWork = controller.hasPendingTeardownWork()
        val pendingSession = controller.beginImmediateTeardown()
        if (!hadPendingWork && pendingSession == null) {
            serviceScope.cancel()
            teardownScope.cancel()
        } else {
            teardownScope.launch {
                try {
                    controller.handleServiceDestroyed()
                } finally {
                    serviceScope.cancel()
                    teardownScope.cancel()
                }
            }
        }
        super.onDestroy()
    }

    companion object {
        private const val TAG = "WaylineLiveShare"
        private const val GROUP_RIDE_MONITOR_INTERVAL_MS = 20_000L
        private const val GROUP_RIDE_MONITOR_MAX_BACKOFF_MS = 120_000L

        @Volatile
        var isServiceRunning: Boolean = false
            private set

        @Volatile
        private var isServiceStartDispatched: Boolean = false

        val isServiceStartingOrRunning: Boolean
            get() = isServiceRunning || isServiceStartDispatched

        internal fun markServiceStartDispatched(dispatched: Boolean) {
            isServiceStartDispatched = dispatched
        }

        const val ACTION_START_LIVE_SHARING = "com.wayline.gps.tracking.action.START_LIVE_SHARING"
        const val ACTION_STOP_LIVE_SHARING = "com.wayline.gps.tracking.action.STOP_LIVE_SHARING"
        const val ACTION_START_FAMILY_SHARING = "com.wayline.gps.tracking.action.START_FAMILY_SHARING"
        const val ACTION_STOP_FAMILY_SHARING = "com.wayline.gps.tracking.action.STOP_FAMILY_SHARING"
        const val ACTION_UPDATE_LIVE_SHARING_AUTH = "com.wayline.gps.tracking.action.UPDATE_LIVE_SHARING_AUTH"
        const val ACTION_CLEAR_ALL_LIVE_SHARING = "com.wayline.gps.tracking.action.CLEAR_ALL_LIVE_SHARING"
        const val ACTION_RETRY_LIVE_SHARING = "com.wayline.gps.tracking.action.RETRY_LIVE_SHARING"
        const val ACTION_NOTIFICATION_DISMISSED = "com.wayline.gps.tracking.action.NOTIFICATION_DISMISSED"

        const val ACTION_START_GROUP_RIDE_RECORDING = "com.wayline.gps.tracking.action.START_GROUP_RIDE_RECORDING"
        const val ACTION_UPDATE_GROUP_RIDE_RECORDING = "com.wayline.gps.tracking.action.UPDATE_GROUP_RIDE_RECORDING"
        const val ACTION_STOP_GROUP_RIDE_RECORDING = "com.wayline.gps.tracking.action.STOP_GROUP_RIDE_RECORDING"
        const val ACTION_RECONCILE_GROUP_RIDE_RECORDING = "com.wayline.gps.tracking.action.RECONCILE_GROUP_RIDE_RECORDING"

        const val EXTRA_GROUP_RIDE_ID = "com.wayline.gps.tracking.extra.GROUP_RIDE_ID"
        const val EXTRA_GROUP_RIDE_LOCAL_RECORD_ID = "com.wayline.gps.tracking.extra.GROUP_RIDE_LOCAL_RECORD_ID"
        const val EXTRA_GROUP_RIDE_PARTICIPANT_USER_ID = "com.wayline.gps.tracking.extra.GROUP_RIDE_PARTICIPANT_USER_ID"
        const val EXTRA_GROUP_RIDE_TRACKING_SESSION_ID = "com.wayline.gps.tracking.extra.GROUP_RIDE_TRACKING_SESSION_ID"
        const val EXTRA_GROUP_RIDE_NAME = "com.wayline.gps.tracking.extra.GROUP_RIDE_NAME"
        const val EXTRA_GROUP_RIDE_USERNAME = "com.wayline.gps.tracking.extra.GROUP_RIDE_USERNAME"
        const val EXTRA_GROUP_RIDE_DESTINATION = "com.wayline.gps.tracking.extra.GROUP_RIDE_DESTINATION"
        const val EXTRA_GROUP_RIDE_CATEGORY = "com.wayline.gps.tracking.extra.GROUP_RIDE_CATEGORY"
        const val EXTRA_GROUP_RIDE_ROLE = "com.wayline.gps.tracking.extra.GROUP_RIDE_ROLE"
        const val EXTRA_GROUP_RIDE_PARTICIPANT_COUNT = "com.wayline.gps.tracking.extra.GROUP_RIDE_PARTICIPANT_COUNT"
        const val EXTRA_GROUP_RIDE_PARTICIPANT_NAMES_JSON = "com.wayline.gps.tracking.extra.GROUP_RIDE_PARTICIPANT_NAMES_JSON"
        const val EXTRA_GROUP_RIDE_CREATED_AT_MS = "com.wayline.gps.tracking.extra.GROUP_RIDE_CREATED_AT_MS"
        const val EXTRA_GROUP_RIDE_ENDED_AT_MS = "com.wayline.gps.tracking.extra.GROUP_RIDE_ENDED_AT_MS"
        const val EXTRA_GROUP_RIDE_START_TOKEN = "com.wayline.gps.tracking.extra.GROUP_RIDE_START_TOKEN"

        internal fun parseGroupRideStartFromIntent(intent: Intent): NewGroupRideRecord? {
            val rideId = intent.getStringExtra(EXTRA_GROUP_RIDE_ID)?.trim().orEmpty()
            val name = intent.getStringExtra(EXTRA_GROUP_RIDE_NAME)?.trim().orEmpty()
            val participantUserId = intent.getStringExtra(EXTRA_GROUP_RIDE_PARTICIPANT_USER_ID)?.trim().orEmpty()
            if (rideId.isEmpty() || name.isEmpty() || participantUserId.isEmpty()) return null
            val createdAt = intent.getLongExtra(EXTRA_GROUP_RIDE_CREATED_AT_MS, System.currentTimeMillis())
                .takeIf { it > 0L } ?: System.currentTimeMillis()
            val trackingSessionId = intent.getStringExtra(EXTRA_GROUP_RIDE_TRACKING_SESSION_ID)
                ?.trim()?.takeIf { it.isNotEmpty() }
                ?: "grs-$rideId-$createdAt-${java.util.UUID.randomUUID().toString().take(8)}"
            val localRecordId = intent.getStringExtra(EXTRA_GROUP_RIDE_LOCAL_RECORD_ID)
                ?.trim()?.takeIf { it.isNotEmpty() }
                ?: "grr:$trackingSessionId"
            return NewGroupRideRecord(
                rideId = rideId,
                participantUserId = participantUserId,
                trackingSessionId = trackingSessionId,
                localRecordId = localRecordId,
                name = name,
                groupUsername = intent.getStringExtra(EXTRA_GROUP_RIDE_USERNAME),
                destination = intent.getStringExtra(EXTRA_GROUP_RIDE_DESTINATION),
                transportCategory = intent.getStringExtra(EXTRA_GROUP_RIDE_CATEGORY)?.trim()?.ifEmpty { "car" } ?: "car",
                role = intent.getStringExtra(EXTRA_GROUP_RIDE_ROLE)?.trim()?.ifEmpty { "rider" } ?: "rider",
                participantCount = maxOf(1, intent.getIntExtra(EXTRA_GROUP_RIDE_PARTICIPANT_COUNT, 1)),
                participantNamesJson = intent.getStringExtra(EXTRA_GROUP_RIDE_PARTICIPANT_NAMES_JSON)?.ifBlank { "[]" } ?: "[]",
                createdAt = createdAt,
                startedAt = createdAt,
                updatedAt = createdAt
            )
        }

        const val EXTRA_FROM_PLUGIN = "com.wayline.gps.tracking.extra.FROM_PLUGIN"

        const val ACTION_START_TRACKING = "com.wayline.gps.tracking.action.START"
        const val ACTION_STOP_TRACKING = "com.wayline.gps.tracking.action.STOP"

        const val EXTRA_SESSION_ID = "com.wayline.gps.tracking.extra.SESSION_ID"
        const val EXTRA_SESSION_NAME = "com.wayline.gps.tracking.extra.SESSION_NAME"
        const val EXTRA_SESSION_SOURCE = "com.wayline.gps.tracking.extra.SESSION_SOURCE"
        const val EXTRA_INTERVAL_MS = "com.wayline.gps.tracking.extra.INTERVAL_MS"
        const val EXTRA_MIN_UPDATE_INTERVAL_MS = "com.wayline.gps.tracking.extra.MIN_UPDATE_INTERVAL_MS"
        const val EXTRA_MAX_UPDATE_DELAY_MS = "com.wayline.gps.tracking.extra.MAX_UPDATE_DELAY_MS"
        const val EXTRA_MIN_DISTANCE_METERS = "com.wayline.gps.tracking.extra.MIN_DISTANCE_METERS"
        const val EXTRA_PRIORITY = "com.wayline.gps.tracking.extra.PRIORITY"
        const val EXTRA_WAIT_FOR_ACCURATE_LOCATION = "com.wayline.gps.tracking.extra.WAIT_FOR_ACCURATE_LOCATION"
        const val EXTRA_CREATED_AT_MS = "com.wayline.gps.tracking.extra.CREATED_AT_MS"
        const val EXTRA_START_DISPATCH_TOKEN = "com.wayline.gps.tracking.extra.START_DISPATCH_TOKEN"

        internal fun parseStartRequestFromIntent(intent: Intent): TrackingStartRequest? {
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
            val maxUpdateDelayMs = intent.getLongExtra(
                EXTRA_MAX_UPDATE_DELAY_MS,
                0L
            )
            val minDistanceMeters = intent.getFloatExtra(
                EXTRA_MIN_DISTANCE_METERS,
                LocationEngineConfig.DEFAULT_MIN_DISTANCE_METERS
            )
            val priority = intent.getIntExtra(
                EXTRA_PRIORITY,
                com.google.android.gms.location.Priority.PRIORITY_HIGH_ACCURACY
            )
            val waitForAccurateLocation = intent.getBooleanExtra(
                EXTRA_WAIT_FOR_ACCURATE_LOCATION,
                false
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
                    maxUpdateDelayMillis = maxUpdateDelayMs,
                    minUpdateDistanceMeters = minDistanceMeters,
                    priority = priority,
                    waitForAccurateLocation = waitForAccurateLocation
                ),
                createdAtMs = createdAtMs
            )
            return runCatching { candidate.validate() }.getOrNull()
        }
    }
}
