package com.wayline.gps.tracking.bridge

import android.Manifest
import android.content.Context
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.os.Build
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.app.ActivityCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.wayline.gps.tracking.db.GroupRideRepository
import com.wayline.gps.tracking.db.NewGroupRideRecord
import com.wayline.gps.tracking.db.TrackingRepository
import com.wayline.gps.tracking.location.AndroidLocationPermissionChecker
import com.wayline.gps.tracking.location.AndroidLocationSettingsInspector
import com.wayline.gps.tracking.location.LocationEngineError
import com.wayline.gps.tracking.location.LocationEngineStartResult
import com.wayline.gps.tracking.service.GroupRideCredentialStateMachine
import com.wayline.gps.tracking.service.GroupRideIdentityVerifier
import com.wayline.gps.tracking.service.GroupRideRecoveryCoordinator
import com.wayline.gps.tracking.service.HttpUrlConnectionGroupRideStatusTransport
import com.wayline.gps.tracking.service.HttpUrlConnectionSupabaseSessionVerifier
import com.wayline.gps.tracking.service.LiveShareCredentialStateMachine
import com.wayline.gps.tracking.service.LiveShareStatusSnapshot
import com.wayline.gps.tracking.service.NativeGroupRideCredentialStore
import com.wayline.gps.tracking.service.NativeLiveShareCredentialStore
import com.wayline.gps.tracking.service.NativeLiveShareStatusRegistry
import com.wayline.gps.tracking.service.SharedPreferencesTrackingConfigStore
import com.wayline.gps.tracking.service.SupabaseSessionVerifier
import com.wayline.gps.tracking.service.TrackingConfigStore
import com.wayline.gps.tracking.service.TrackingLifecycleCoordinator
import com.wayline.gps.tracking.service.TrackingServiceLauncher
import com.wayline.gps.tracking.service.TrackingServiceStateRegistry
import com.wayline.gps.tracking.service.WaylineLocationForegroundService
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

/**
 * Custom Capacitor bridge plugin exposing the Stage 2.4 native Android foreground GPS
 * tracking service and Android 10–14+ runtime permission flows to Capacitor.
 *
 * Delegates exclusively to [TrackingServiceLauncher], [TrackingServiceStateRegistry],
 * and [AndroidLocationSettingsInspector]. Does not implement a second location engine or store.
 */
@CapacitorPlugin(
    name = WaylineTrackingBridgeMapper.PLUGIN_NAME,
    permissions = [
        Permission(
            alias = WaylineTrackingBridgeMapper.PERMISSION_ALIAS_COARSE_LOCATION,
            strings = [Manifest.permission.ACCESS_COARSE_LOCATION]
        ),
        Permission(
            alias = WaylineTrackingBridgeMapper.PERMISSION_ALIAS_FINE_LOCATION,
            strings = [Manifest.permission.ACCESS_FINE_LOCATION]
        ),
        Permission(
            alias = WaylineTrackingBridgeMapper.PERMISSION_ALIAS_NOTIFICATIONS,
            strings = [Manifest.permission.POST_NOTIFICATIONS]
        )
    ]
)
open class WaylineTrackingPlugin : Plugin() {

    private var stateObserver: WaylineTrackingStateObserver? = null
    private var permissionLauncher: ActivityResultLauncher<Array<String>>? = null
    private val permissionCallLock = Any()
    private var pendingPermissionCall: PluginCall? = null
    private val repositoryLock = Any()
    @Volatile
    private var repositoryOverride: TrackingRepository? = null
    @Volatile
    private var groupRideRepositoryOverride: GroupRideRepository? = null
    @Volatile
    private var configStoreOverride: TrackingConfigStore? = null
    @Volatile
    private var lifecycleCoordinatorOverride: TrackingLifecycleCoordinator? = null
    @Volatile
    private var clockMsOverride: (() -> Long)? = null
    @Volatile
    private var sessionVerifierOverride: SupabaseSessionVerifier? = null
    private var pluginIoScope: CoroutineScope? = null
    private var liveShareStatusJob: Job? = null
    private var liveShareTokenJob: Job? = null
    @Volatile
    private var isPluginDestroyed: Boolean = false

    override fun load() {
        super.load()
        isPluginDestroyed = false
        liveShareStatusJob?.cancel()
        liveShareTokenJob?.cancel()
        pluginIoScope?.cancel()
        pluginIoScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

        permissionLauncher = bridge.registerForActivityResult(
            ActivityResultContracts.RequestMultiplePermissions()
        ) { results ->
            handlePermissionLauncherResult(results)
        }

        initializeStateObserver(Dispatchers.Main.immediate)
        startLiveShareObservers()
    }

    private fun startLiveShareObservers() {
        val scope = pluginIoScope ?: return
        liveShareStatusJob?.cancel()
        liveShareStatusJob = scope.launch {
            var lastEmitted: LiveShareStatusSnapshot? = null
            NativeLiveShareStatusRegistry.status
                .collect { snapshot ->
                    if (lastEmitted == null) {
                        lastEmitted = snapshot
                        return@collect
                    }
                    lastEmitted = snapshot
                    dispatchToPluginExecutor {
                        if (!isPluginDestroyed && hasListeners(WaylineTrackingBridgeMapper.EVENT_LIVE_SHARE_STATUS_CHANGED)) {
                            notifyListeners(
                                WaylineTrackingBridgeMapper.EVENT_LIVE_SHARE_STATUS_CHANGED,
                                WaylineTrackingJsonAdapter.mapToJSObject(snapshot.toWireMap())
                            )
                        }
                    }
                }
        }
        liveShareTokenJob?.cancel()
        liveShareTokenJob = scope.launch {
            NativeLiveShareStatusRegistry.rotatedCredentials.collect { rotated ->
                dispatchToPluginExecutor {
                    if (!isPluginDestroyed && hasListeners(WaylineTrackingBridgeMapper.EVENT_LIVE_SHARE_CREDENTIALS_ROTATED)) {
                        notifyListeners(
                            WaylineTrackingBridgeMapper.EVENT_LIVE_SHARE_CREDENTIALS_ROTATED,
                            WaylineTrackingJsonAdapter.mapToJSObject(rotated.toWireMap())
                        )
                    }
                }
            }
        }
    }

    protected open fun getTrackingRepository(): TrackingRepository {
        val existing = repositoryOverride
        if (existing != null) return existing
        return synchronized(repositoryLock) {
            repositoryOverride ?: TrackingRepository.create(context.applicationContext).also { created ->
                repositoryOverride = created
            }
        }
    }

    protected open fun getGroupRideRepository(): GroupRideRepository {
        val existing = groupRideRepositoryOverride
        if (existing != null) return existing
        return synchronized(repositoryLock) {
            groupRideRepositoryOverride ?: GroupRideRepository.create(context.applicationContext).also { created ->
                groupRideRepositoryOverride = created
            }
        }
    }

    protected open fun getTrackingConfigStore(): TrackingConfigStore {
        val existing = configStoreOverride
        if (existing != null) return existing
        return synchronized(repositoryLock) {
            configStoreOverride ?: SharedPreferencesTrackingConfigStore(context.applicationContext).also { created ->
                configStoreOverride = created
            }
        }
    }

    protected open fun getLifecycleCoordinator(): TrackingLifecycleCoordinator {
        return lifecycleCoordinatorOverride ?: TrackingLifecycleCoordinator.shared
    }

    protected open fun getSessionVerifier(): SupabaseSessionVerifier {
        return sessionVerifierOverride ?: HttpUrlConnectionSupabaseSessionVerifier(clockMs = getClockMs())
    }

    private fun getClockMs(): () -> Long {
        return clockMsOverride ?: { System.currentTimeMillis() }
    }

    private fun ioScope(): CoroutineScope {
        return pluginIoScope ?: CoroutineScope(SupervisorJob() + Dispatchers.IO).also {
            pluginIoScope = it
        }
    }

    internal fun setRepositoryForTesting(repository: TrackingRepository?) {
        synchronized(repositoryLock) {
            repositoryOverride = repository
        }
    }

    internal fun setGroupRideRepositoryForTesting(repository: GroupRideRepository?) {
        synchronized(repositoryLock) {
            groupRideRepositoryOverride = repository
        }
    }

    internal fun setConfigStoreForTesting(configStore: TrackingConfigStore?) {
        synchronized(repositoryLock) {
            configStoreOverride = configStore
        }
    }

    internal fun setLifecycleCoordinatorForTesting(coordinator: TrackingLifecycleCoordinator?) {
        lifecycleCoordinatorOverride = coordinator
    }

    internal fun setSessionVerifierForTesting(verifier: SupabaseSessionVerifier?) {
        sessionVerifierOverride = verifier
    }

    internal fun setClockMsForTesting(clockMs: (() -> Long)?) {
        clockMsOverride = clockMs
    }

    protected fun initializeStateObserver(
        dispatcher: CoroutineDispatcher = Dispatchers.Main.immediate
    ) {
        isPluginDestroyed = false
        val existing = stateObserver
        if (existing != null) {
            existing.startIfNeeded()
            return
        }

        val observer = WaylineTrackingStateObserver(
            stateFlow = TrackingServiceStateRegistry.state,
            dispatcher = dispatcher,
            emitInitialSnapshotOnStart = false,
            onStateChanged = { payload ->
                dispatchToPluginExecutor {
                    if (!isPluginDestroyed && hasListeners(WaylineTrackingBridgeMapper.EVENT_TRACKING_STATE_CHANGED)) {
                        notifyListeners(
                            WaylineTrackingBridgeMapper.EVENT_TRACKING_STATE_CHANGED,
                            WaylineTrackingJsonAdapter.mapToJSObject(payload)
                        )
                    }
                }
            },
            onError = { payload ->
                dispatchToPluginExecutor {
                    if (!isPluginDestroyed && hasListeners(WaylineTrackingBridgeMapper.EVENT_TRACKING_ERROR)) {
                        notifyListeners(
                            WaylineTrackingBridgeMapper.EVENT_TRACKING_ERROR,
                            WaylineTrackingJsonAdapter.mapToJSObject(payload)
                        )
                    }
                }
            }
        )
        stateObserver = observer
        observer.startIfNeeded()
    }

    protected open fun dispatchToPluginExecutor(action: () -> Unit) {
        if (bridge != null) {
            execute(action)
        } else {
            action()
        }
    }

    internal fun isStateObserverActiveForTesting(): Boolean {
        return stateObserver?.isObserving() == true
    }

    @PluginMethod
    override fun checkPermissions(call: PluginCall) {
        val status = evaluateCurrentPermissionStatus()
        syncEnvironmentToRegistryAndServiceIfNeeded(reconcileServiceIfNeeded = false)
        call.resolve(
            WaylineTrackingJsonAdapter.mapToJSObject(
                WaylineTrackingBridgeMapper.serializePermissionStatus(status)
            )
        )
    }

    @PluginMethod
    override fun requestPermissions(call: PluginCall) {
        val rawAliases = extractRequestedAliases(call)
        val parsed = WaylineTrackingBridgeMapper.parseRequestedPermissionAliases(rawAliases)
        if (parsed is WaylineTrackingBridgeMapper.PermissionAliasParseResult.Invalid) {
            call.reject(parsed.message, parsed.code)
            return
        }

        val scopes = (parsed as WaylineTrackingBridgeMapper.PermissionAliasParseResult.Valid).scopes
        val permissionsToRequest = buildList {
            if (scopes.requestFineLocation) {
                add(Manifest.permission.ACCESS_FINE_LOCATION)
            }
            if (scopes.requestCoarseLocation) {
                add(Manifest.permission.ACCESS_COARSE_LOCATION)
            }
            if (scopes.requestNotifications && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                add(Manifest.permission.POST_NOTIFICATIONS)
            }
        }

        // E.g. caller requested only "notifications" on Android < 13 where POST_NOTIFICATIONS
        // has no runtime prompt; resolve immediately with current evaluated status.
        if (permissionsToRequest.isEmpty()) {
            val status = evaluateCurrentPermissionStatus()
            call.resolve(
                WaylineTrackingJsonAdapter.mapToJSObject(
                    WaylineTrackingBridgeMapper.serializePermissionStatus(status)
                )
            )
            return
        }

        val launcher = permissionLauncher
        if (launcher == null || activity == null || activity.isFinishing || activity.isDestroyed) {
            call.reject(
                "Android activity is unavailable to present runtime permission dialog.",
                WaylineTrackingBridgeMapper.ERROR_UNAVAILABLE
            )
            return
        }

        synchronized(permissionCallLock) {
            if (pendingPermissionCall != null) {
                call.reject(
                    "Another WaylineTracking permission request is already in progress.",
                    WaylineTrackingBridgeMapper.ERROR_PERMISSION_REQUEST_IN_PROGRESS
                )
                return
            }
            pendingPermissionCall = call
        }

        try {
            launcher.launch(permissionsToRequest.toTypedArray())
        } catch (failure: Throwable) {
            synchronized(permissionCallLock) {
                if (pendingPermissionCall === call) {
                    pendingPermissionCall = null
                }
            }
            call.reject(
                failure.message ?: "Failed to launch Android runtime permission prompt.",
                WaylineTrackingBridgeMapper.ERROR_UNAVAILABLE
            )
        }
    }

    @PluginMethod
    fun startLiveSharing(call: PluginCall) {
        if (isPluginDestroyed) {
            call.reject("WaylineTracking plugin is no longer active.", WaylineTrackingBridgeMapper.ERROR_UNAVAILABLE)
            return
        }
        val url = call.getString("supabaseUrl")?.trim().orEmpty()
        val key = call.getString("publishableKey")?.trim().orEmpty()
        val accessToken = call.getString("accessToken")?.trim().orEmpty()
        val refreshToken = call.getString("refreshToken")?.trim().orEmpty()
        val sessionsArray = call.getArray("sessionIds")
        val sessionIds = buildSet {
            if (sessionsArray != null) {
                for (index in 0 until sessionsArray.length()) {
                    val sessionId = sessionsArray.optString(index).trim()
                    if (sessionId.isNotEmpty()) add(sessionId)
                }
            }
        }
        if (url.isBlank() || key.isBlank() || accessToken.isBlank() || refreshToken.isBlank() || sessionIds.isEmpty()) {
            call.reject("Supabase session and at least one active share session are required.", "INVALID_LIVE_SHARE_REQUEST")
            return
        }
        val appContext = context.applicationContext
        if (!AndroidLocationPermissionChecker(appContext).hasLocationPermission()) {
            call.reject("Location permission is required for background sharing.", WaylineTrackingBridgeMapper.ERROR_PERMISSION_MISSING)
            return
        }
        val settingsEnabled = AndroidLocationSettingsInspector(appContext).isLocationEnabled()
        val precision = resolveLocationPrecision(appContext)
        try {
            NativeLiveShareCredentialStore.saveChatSharing(
                appContext,
                url,
                key,
                accessToken,
                refreshToken,
                sessionIds
            )
            val remainingStopped = NativeLiveShareCredentialStore.loadStoppedChatState(appContext)
            NativeLiveShareStatusRegistry.update { current ->
                current.copy(
                    locationServicesEnabled = settingsEnabled,
                    locationPrecision = precision,
                    locationAvailable = settingsEnabled,
                    gpsStage = if (!settingsEnabled) {
                        LiveShareStatusSnapshot.GPS_STAGE_LOCATION_SERVICES_DISABLED
                    } else if (current.gpsStage == LiveShareStatusSnapshot.GPS_STAGE_PERMISSION_DENIED ||
                        current.gpsStage == LiveShareStatusSnapshot.GPS_STAGE_LOCATION_SERVICES_DISABLED ||
                        current.gpsStage == LiveShareStatusSnapshot.GPS_STAGE_IDLE
                    ) {
                        LiveShareStatusSnapshot.GPS_STAGE_ACQUIRING
                    } else {
                        current.gpsStage
                    },
                    gpsError = if (!settingsEnabled) {
                        "Device location services are turned off. Enable Location in system settings."
                    } else {
                        null
                    },
                    chatSessionCount = sessionIds.size,
                    activeChatSessionIds = sessionIds.sorted(),
                    chatRetrying = false,
                    chatStoppedByUser = remainingStopped?.stoppedByUser == true && remainingStopped.sessionIds.isNotEmpty(),
                    chatStoppedSessionIds = remainingStopped?.sessionIds?.sorted().orEmpty()
                )
            }
            WaylineLocationForegroundService.markServiceStartDispatched(true)
            val serviceIntent = android.content.Intent(appContext, WaylineLocationForegroundService::class.java).apply {
                action = WaylineLocationForegroundService.ACTION_START_LIVE_SHARING
                putExtra(WaylineLocationForegroundService.EXTRA_FROM_PLUGIN, true)
            }
            ContextCompat.startForegroundService(appContext, serviceIntent)
            call.resolve(JSObject().put("started", true).put("sessionCount", sessionIds.size))
        } catch (failure: Throwable) {
            WaylineLocationForegroundService.markServiceStartDispatched(false)
            NativeLiveShareCredentialStore.clearChatSharing(appContext)
            val hasPerm = AndroidLocationPermissionChecker(appContext).hasLocationPermission()
            NativeLiveShareStatusRegistry.clearChatWhenServiceInactive(
                hasPermission = hasPerm,
                locationServicesEnabled = settingsEnabled,
                locationPrecision = precision,
                chatStoppedByUser = false,
                chatStoppedSessionIds = emptyList()
            )
            val code = if (
                Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
                failure is android.app.ForegroundServiceStartNotAllowedException
            ) {
                WaylineTrackingBridgeMapper.ERROR_FOREGROUND_START_NOT_ALLOWED
            } else {
                "LIVE_SHARE_START_FAILED"
            }
            call.reject(failure.message ?: "Could not start native background location sharing.", code)
        }
    }

    @PluginMethod
    fun stopLiveSharing(call: PluginCall) {
        val appContext = context.applicationContext
        try {
            NativeLiveShareCredentialStore.clearChatSharing(appContext)
            var notifiedService = false
            if (WaylineLocationForegroundService.isServiceStartingOrRunning) {
                val serviceIntent = android.content.Intent(appContext, WaylineLocationForegroundService::class.java).apply {
                    action = WaylineLocationForegroundService.ACTION_STOP_LIVE_SHARING
                    putExtra(WaylineLocationForegroundService.EXTRA_FROM_PLUGIN, true)
                }
                notifiedService = runCatching { appContext.startService(serviceIntent) }.isSuccess
            }
            if (!notifiedService) {
                val hasPerm = AndroidLocationPermissionChecker(appContext).hasLocationPermission()
                val settingsEnabled = AndroidLocationSettingsInspector(appContext).isLocationEnabled()
                val precision = resolveLocationPrecision(appContext)
                val stoppedState = NativeLiveShareCredentialStore.loadStoppedChatState(appContext)
                val stoppedByUser = stoppedState?.stoppedByUser == true && stoppedState.sessionIds.isNotEmpty()
                val stoppedIds = stoppedState?.sessionIds?.sorted().orEmpty()
                NativeLiveShareStatusRegistry.clearChatWhenServiceInactive(
                    hasPermission = hasPerm,
                    locationServicesEnabled = settingsEnabled,
                    locationPrecision = precision,
                    chatStoppedByUser = stoppedByUser,
                    chatStoppedSessionIds = stoppedIds
                )
            }
            call.resolve(JSObject().put("stopped", true))
        } catch (failure: Throwable) {
            call.reject(failure.message ?: "Could not stop native background location sharing.", "LIVE_SHARE_STOP_FAILED")
        }
    }

    @PluginMethod
    fun startFamilyLiveSharing(call: PluginCall) {
        if (isPluginDestroyed) {
            call.reject("WaylineTracking plugin is no longer active.", WaylineTrackingBridgeMapper.ERROR_UNAVAILABLE)
            return
        }
        val url = call.getString("supabaseUrl")?.trim().orEmpty()
        val key = call.getString("publishableKey")?.trim().orEmpty()
        val accessToken = call.getString("accessToken")?.trim().orEmpty()
        val refreshToken = call.getString("refreshToken")?.trim().orEmpty()
        if (url.isBlank() || key.isBlank() || accessToken.isBlank() || refreshToken.isBlank()) {
            call.reject("Supabase session credentials are required for Family location sharing.", "INVALID_LIVE_SHARE_REQUEST")
            return
        }
        val appContext = context.applicationContext
        if (!AndroidLocationPermissionChecker(appContext).hasLocationPermission()) {
            call.reject("Location permission is required for Family background sharing.", WaylineTrackingBridgeMapper.ERROR_PERMISSION_MISSING)
            return
        }
        val settingsEnabled = AndroidLocationSettingsInspector(appContext).isLocationEnabled()
        val precision = resolveLocationPrecision(appContext)
        try {
            NativeLiveShareCredentialStore.saveFamilySharing(
                appContext,
                url,
                key,
                accessToken,
                refreshToken
            )
            NativeLiveShareStatusRegistry.update { current ->
                current.copy(
                    locationServicesEnabled = settingsEnabled,
                    locationPrecision = precision,
                    locationAvailable = settingsEnabled,
                    gpsStage = if (!settingsEnabled) {
                        LiveShareStatusSnapshot.GPS_STAGE_LOCATION_SERVICES_DISABLED
                    } else if (current.gpsStage == LiveShareStatusSnapshot.GPS_STAGE_PERMISSION_DENIED ||
                        current.gpsStage == LiveShareStatusSnapshot.GPS_STAGE_LOCATION_SERVICES_DISABLED ||
                        current.gpsStage == LiveShareStatusSnapshot.GPS_STAGE_IDLE
                    ) {
                        LiveShareStatusSnapshot.GPS_STAGE_ACQUIRING
                    } else {
                        current.gpsStage
                    },
                    gpsError = if (!settingsEnabled) {
                        "Device location services are turned off. Enable Location in system settings."
                    } else {
                        null
                    },
                    familyEnabled = true,
                    familyRetrying = false
                )
            }
            WaylineLocationForegroundService.markServiceStartDispatched(true)
            val serviceIntent = android.content.Intent(appContext, WaylineLocationForegroundService::class.java).apply {
                action = WaylineLocationForegroundService.ACTION_START_FAMILY_SHARING
                putExtra(WaylineLocationForegroundService.EXTRA_FROM_PLUGIN, true)
            }
            ContextCompat.startForegroundService(appContext, serviceIntent)
            call.resolve(JSObject().put("started", true))
        } catch (failure: Throwable) {
            WaylineLocationForegroundService.markServiceStartDispatched(false)
            NativeLiveShareCredentialStore.clearFamilySharing(appContext)
            val hasPerm = AndroidLocationPermissionChecker(appContext).hasLocationPermission()
            NativeLiveShareStatusRegistry.clearFamilyWhenServiceInactive(
                hasPermission = hasPerm,
                locationServicesEnabled = settingsEnabled,
                locationPrecision = precision
            )
            val code = if (
                Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
                failure is android.app.ForegroundServiceStartNotAllowedException
            ) {
                WaylineTrackingBridgeMapper.ERROR_FOREGROUND_START_NOT_ALLOWED
            } else {
                "LIVE_SHARE_START_FAILED"
            }
            call.reject(failure.message ?: "Could not start native Family location sharing.", code)
        }
    }

    @PluginMethod
    fun stopFamilyLiveSharing(call: PluginCall) {
        val appContext = context.applicationContext
        try {
            NativeLiveShareCredentialStore.clearFamilySharing(appContext)
            var notifiedService = false
            if (WaylineLocationForegroundService.isServiceStartingOrRunning) {
                val serviceIntent = android.content.Intent(appContext, WaylineLocationForegroundService::class.java).apply {
                    action = WaylineLocationForegroundService.ACTION_STOP_FAMILY_SHARING
                    putExtra(WaylineLocationForegroundService.EXTRA_FROM_PLUGIN, true)
                }
                notifiedService = runCatching { appContext.startService(serviceIntent) }.isSuccess
            }
            if (!notifiedService) {
                val hasPerm = AndroidLocationPermissionChecker(appContext).hasLocationPermission()
                val settingsEnabled = AndroidLocationSettingsInspector(appContext).isLocationEnabled()
                val precision = resolveLocationPrecision(appContext)
                NativeLiveShareStatusRegistry.clearFamilyWhenServiceInactive(
                    hasPermission = hasPerm,
                    locationServicesEnabled = settingsEnabled,
                    locationPrecision = precision
                )
            }
            call.resolve(JSObject().put("stopped", true))
        } catch (failure: Throwable) {
            call.reject(failure.message ?: "Could not stop native Family location sharing.", "LIVE_SHARE_STOP_FAILED")
        }
    }

    @PluginMethod
    fun updateLiveSharingAuth(call: PluginCall) {
        if (isPluginDestroyed) {
            call.resolve(JSObject().put("updated", false))
            return
        }
        val accessToken = call.getString("accessToken")?.trim().orEmpty()
        val refreshToken = call.getString("refreshToken")?.trim().orEmpty()
        val supabaseUrl = call.getString("supabaseUrl")?.trim()
        val publishableKey = call.getString("publishableKey")?.trim()
        if (accessToken.isBlank() || refreshToken.isBlank()) {
            call.resolve(JSObject().put("updated", false))
            return
        }
        val appContext = context.applicationContext
        val verifier = getSessionVerifier()
        ioScope().launch {
            try {
                val nowMs = getClockMs().invoke()
                val verification = GroupRideIdentityVerifier.verifyCallerSession(
                    explicitAccessTokenProvided = true,
                    explicitAccessToken = accessToken,
                    explicitRefreshToken = refreshToken,
                    explicitSupabaseUrl = supabaseUrl,
                    explicitPublishableKey = publishableKey,
                    storedSession = NativeGroupRideCredentialStore.loadAuthSession(appContext),
                    requestedParticipantUserId = null,
                    verifier = verifier,
                    nowMs = nowMs
                )
                if (isPluginDestroyed) return@launch
                if (verification !is GroupRideIdentityVerifier.IdentityVerificationResult.Verified) {
                    call.resolve(JSObject().put("updated", false))
                    return@launch
                }

                val verifiedSession = verification.session.copy(refreshToken = refreshToken)
                val groupRideAuthSync = NativeGroupRideCredentialStore.syncVerifiedAuthSession(
                    appContext,
                    verifiedSession,
                    nowMs = nowMs
                )
                if (groupRideAuthSync.status == GroupRideCredentialStateMachine.UpdateStatus.CLEARED_IDENTITY_CHANGED &&
                    WaylineLocationForegroundService.isServiceStartingOrRunning
                ) {
                    val stopRideIntent = android.content.Intent(appContext, WaylineLocationForegroundService::class.java).apply {
                        action = WaylineLocationForegroundService.ACTION_STOP_GROUP_RIDE_RECORDING
                        putExtra(WaylineLocationForegroundService.EXTRA_FROM_PLUGIN, true)
                    }
                    runCatching { appContext.startService(stopRideIntent) }
                }

                val result = NativeLiveShareCredentialStore.updateAuthEnvelopeResult(
                    appContext,
                    verifiedSession.supabaseUrl,
                    verifiedSession.publishableKey,
                    verifiedSession.accessToken,
                    verifiedSession.refreshToken
                )
                when (result.status) {
                    LiveShareCredentialStateMachine.AuthEnvelopeUpdateStatus.UPDATED -> {
                        if (WaylineLocationForegroundService.isServiceStartingOrRunning) {
                            val serviceIntent = android.content.Intent(appContext, WaylineLocationForegroundService::class.java).apply {
                                action = WaylineLocationForegroundService.ACTION_UPDATE_LIVE_SHARING_AUTH
                                putExtra(WaylineLocationForegroundService.EXTRA_FROM_PLUGIN, true)
                            }
                            runCatching { appContext.startService(serviceIntent) }
                        }
                        call.resolve(JSObject().put("updated", true))
                    }
                    LiveShareCredentialStateMachine.AuthEnvelopeUpdateStatus.CLEARED_IDENTITY_CHANGED -> {
                        var notifiedService = false
                        if (WaylineLocationForegroundService.isServiceStartingOrRunning) {
                            val serviceIntent = android.content.Intent(appContext, WaylineLocationForegroundService::class.java).apply {
                                action = WaylineLocationForegroundService.ACTION_CLEAR_ALL_LIVE_SHARING
                                putExtra(WaylineLocationForegroundService.EXTRA_FROM_PLUGIN, true)
                            }
                            notifiedService = runCatching { appContext.startService(serviceIntent) }.isSuccess
                        }
                        if (!notifiedService) {
                            val hasPerm = AndroidLocationPermissionChecker(appContext).hasLocationPermission()
                            val settingsEnabled = AndroidLocationSettingsInspector(appContext).isLocationEnabled()
                            val precision = resolveLocationPrecision(appContext)
                            NativeLiveShareStatusRegistry.clearAllWhenServiceInactive(
                                hasPermission = hasPerm,
                                locationServicesEnabled = settingsEnabled,
                                locationPrecision = precision
                            )
                        }
                        call.resolve(JSObject().put("updated", false))
                    }
                    LiveShareCredentialStateMachine.AuthEnvelopeUpdateStatus.IGNORED_STALE_TOKEN,
                    LiveShareCredentialStateMachine.AuthEnvelopeUpdateStatus.IGNORED_NO_TARGETS -> {
                        call.resolve(
                            JSObject().put(
                                "updated",
                                groupRideAuthSync.status == GroupRideCredentialStateMachine.UpdateStatus.UPDATED ||
                                    groupRideAuthSync.status == GroupRideCredentialStateMachine.UpdateStatus.IGNORED_NONE
                            )
                        )
                    }
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Throwable) {
                if (!isPluginDestroyed) {
                    call.resolve(JSObject().put("updated", false))
                }
            }
        }
    }

    @PluginMethod
    fun clearLiveSharingAuth(call: PluginCall) {
        val appContext = context.applicationContext
        try {
            NativeLiveShareCredentialStore.clearAll(appContext)
            NativeGroupRideCredentialStore.clearAll(appContext)
            var notifiedService = false
            if (WaylineLocationForegroundService.isServiceStartingOrRunning) {
                val serviceIntent = android.content.Intent(appContext, WaylineLocationForegroundService::class.java).apply {
                    action = WaylineLocationForegroundService.ACTION_CLEAR_ALL_LIVE_SHARING
                    putExtra(WaylineLocationForegroundService.EXTRA_FROM_PLUGIN, true)
                }
                notifiedService = runCatching { appContext.startService(serviceIntent) }.isSuccess
                val stopGroupRideIntent = android.content.Intent(appContext, WaylineLocationForegroundService::class.java).apply {
                    action = WaylineLocationForegroundService.ACTION_STOP_GROUP_RIDE_RECORDING
                    putExtra(WaylineLocationForegroundService.EXTRA_FROM_PLUGIN, true)
                }
                runCatching { appContext.startService(stopGroupRideIntent) }
            }
            if (!notifiedService) {
                val hasPerm = AndroidLocationPermissionChecker(appContext).hasLocationPermission()
                val settingsEnabled = AndroidLocationSettingsInspector(appContext).isLocationEnabled()
                val precision = resolveLocationPrecision(appContext)
                NativeLiveShareStatusRegistry.clearAllWhenServiceInactive(
                    hasPermission = hasPerm,
                    locationServicesEnabled = settingsEnabled,
                    locationPrecision = precision
                )
            }
            call.resolve(JSObject().put("cleared", true))
        } catch (failure: Throwable) {
            call.reject(failure.message ?: "Could not clear native live-sharing auth.", "LIVE_SHARE_STOP_FAILED")
        }
    }

    @PluginMethod
    fun getLiveSharingCredentials(call: PluginCall) {
        val credentials = NativeLiveShareCredentialStore.load(context.applicationContext)
        if (credentials == null) {
            call.resolve(JSObject().put("available", false))
            return
        }
        call.resolve(
            JSObject()
                .put("available", true)
                .put("accessToken", credentials.accessToken)
                .put("refreshToken", credentials.refreshToken)
        )
    }

    @PluginMethod
    fun getLiveSharingStatus(call: PluginCall) {
        val snapshot = NativeLiveShareStatusRegistry.current()
        call.resolve(WaylineTrackingJsonAdapter.mapToJSObject(snapshot.toWireMap()))
    }

    @PluginMethod
    fun startTracking(call: PluginCall) {
        val optionsMap = WaylineTrackingJsonAdapter.jsObjectToMap(call.data)
        val parsed = WaylineTrackingBridgeMapper.parseStartRequest(optionsMap)
        if (parsed is WaylineTrackingBridgeMapper.StartRequestParseResult.Invalid) {
            call.reject(parsed.message, parsed.code)
            return
        }

        val request = (parsed as WaylineTrackingBridgeMapper.StartRequestParseResult.Valid).request
        val appContext = context.applicationContext
        val outcome = TrackingServiceLauncher.startTracking(
            context = appContext,
            request = request,
            lifecycleCoordinator = getLifecycleCoordinator()
        )
        val currentState = TrackingServiceStateRegistry.current()
        val bridged = WaylineTrackingBridgeMapper.mapStartOutcome(
            outcome = outcome,
            requestedSessionId = request.sessionId,
            currentState = currentState
        )
        resolveOrRejectCall(call, bridged)
    }

    @PluginMethod
    fun stopTracking(call: PluginCall) {
        val appContext = context.applicationContext
        val outcome = TrackingServiceLauncher.dispatchStop(appContext)
        val currentState = TrackingServiceStateRegistry.current()
        val bridged = WaylineTrackingBridgeMapper.mapStopOutcome(
            outcome = outcome,
            currentState = currentState
        )
        resolveOrRejectCall(call, bridged)
    }

    @PluginMethod
    fun getTrackingState(call: PluginCall) {
        val payload = WaylineTrackingBridgeMapper.serializeTrackingState(
            TrackingServiceStateRegistry.current()
        )
        call.resolve(WaylineTrackingJsonAdapter.mapToJSObject(payload))
    }

    @PluginMethod
    fun getSamples(call: PluginCall) {
        val optionsMap = WaylineTrackingJsonAdapter.jsObjectToMap(call.data)
        val parsed = WaylineTrackingBridgeMapper.parseGetSamplesRequest(optionsMap)
        if (parsed is WaylineTrackingBridgeMapper.GetSamplesRequestParseResult.Invalid) {
            call.reject(parsed.message, parsed.code)
            return
        }

        if (isPluginDestroyed) {
            call.reject(
                "WaylineTracking plugin is no longer active.",
                WaylineTrackingBridgeMapper.ERROR_UNAVAILABLE
            )
            return
        }

        val request = (parsed as WaylineTrackingBridgeMapper.GetSamplesRequestParseResult.Valid).request
        val scope = pluginIoScope ?: CoroutineScope(SupervisorJob() + Dispatchers.IO).also {
            pluginIoScope = it
        }
        val repository = getTrackingRepository()

        scope.launch {
            try {
                val page = repository.getSamplesPage(
                    sessionId = request.sessionId,
                    afterSampleId = request.afterSampleId,
                    limit = request.limit
                )
                if (isPluginDestroyed) {
                    return@launch
                }
                val payload = WaylineTrackingBridgeMapper.serializeSamplePage(page)
                call.resolve(WaylineTrackingJsonAdapter.mapToJSObject(payload))
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Throwable) {
                if (isPluginDestroyed) {
                    return@launch
                }
                resolveOrRejectCall(
                    call = call,
                    outcome = WaylineTrackingBridgeMapper.mapGetSamplesFailure(failure)
                )
            }
        }
    }

    @PluginMethod
    fun getSessions(call: PluginCall) {
        val optionsMap = WaylineTrackingJsonAdapter.jsObjectToMap(call.data)
        val parsed = WaylineTrackingBridgeMapper.parseGetSessionsRequest(optionsMap)
        if (parsed is WaylineTrackingBridgeMapper.GetSessionsRequestParseResult.Invalid) {
            call.reject(parsed.message, parsed.code)
            return
        }

        if (isPluginDestroyed) {
            call.reject(
                "WaylineTracking plugin is no longer active.",
                WaylineTrackingBridgeMapper.ERROR_UNAVAILABLE
            )
            return
        }

        val request = (parsed as WaylineTrackingBridgeMapper.GetSessionsRequestParseResult.Valid).request
        val scope = pluginIoScope ?: CoroutineScope(SupervisorJob() + Dispatchers.IO).also {
            pluginIoScope = it
        }
        val repository = getTrackingRepository()

        scope.launch {
            try {
                val sessions = if (request.statuses == null) {
                    repository.getAllSessions()
                } else {
                    repository.getSessionsByStatuses(request.statuses)
                }
                if (isPluginDestroyed) {
                    return@launch
                }
                val currentState = TrackingServiceStateRegistry.current()
                val payload = WaylineTrackingBridgeMapper.serializeSessionsResponse(
                    sessions = sessions,
                    currentState = currentState
                )
                call.resolve(WaylineTrackingJsonAdapter.mapToJSObject(payload))
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Throwable) {
                if (isPluginDestroyed) {
                    return@launch
                }
                resolveOrRejectCall(
                    call = call,
                    outcome = WaylineTrackingBridgeMapper.mapGetSessionsFailure(failure)
                )
            }
        }
    }

    @PluginMethod
    fun reconcileOrphanedSessions(call: PluginCall) {
        if (isPluginDestroyed) {
            call.reject(
                "WaylineTracking plugin is no longer active.",
                WaylineTrackingBridgeMapper.ERROR_UNAVAILABLE
            )
            return
        }

        val scope = pluginIoScope ?: CoroutineScope(SupervisorJob() + Dispatchers.IO).also {
            pluginIoScope = it
        }
        val repository = getTrackingRepository()
        val configStore = getTrackingConfigStore()
        val coordinator = getLifecycleCoordinator()
        val clockMs = getClockMs()

        scope.launch {
            try {
                val result = coordinator.reconcileOrphanedNativeSessions(
                    repository = repository,
                    configStore = configStore,
                    stateRegistry = TrackingServiceStateRegistry,
                    clockMs = clockMs,
                    protectStickyCandidate = true,
                    ignoreNotFound = true,
                    throwOnStorageError = true
                )
                if (isPluginDestroyed) {
                    return@launch
                }
                val currentState = TrackingServiceStateRegistry.current()
                val payload = WaylineTrackingBridgeMapper.serializeReconciliationResult(
                    result = result,
                    currentState = currentState
                )
                call.resolve(WaylineTrackingJsonAdapter.mapToJSObject(payload))
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Throwable) {
                if (isPluginDestroyed) {
                    return@launch
                }
                resolveOrRejectCall(
                    call = call,
                    outcome = WaylineTrackingBridgeMapper.mapReconcileFailure(failure)
                )
            }
        }
    }

    @PluginMethod
    fun startGroupRideRecording(call: PluginCall) {
        if (isPluginDestroyed) {
            call.reject("WaylineTracking plugin is no longer active.", WaylineTrackingBridgeMapper.ERROR_UNAVAILABLE)
            return
        }
        val rideId = call.getString("rideId")?.trim().orEmpty()
        val name = call.getString("name")?.trim().orEmpty()
        if (rideId.isEmpty() || name.isEmpty()) {
            call.reject("rideId and name are required to start Group Ride recording.", WaylineTrackingBridgeMapper.ERROR_INVALID_START_REQUEST)
            return
        }
        val appContext = context.applicationContext
        if (!AndroidLocationPermissionChecker(appContext).hasLocationPermission()) {
            call.reject("Location permission is required to record Group Ride.", WaylineTrackingBridgeMapper.ERROR_PERMISSION_MISSING)
            return
        }

        val createdAtMs = call.getDouble("createdAtMs")?.toLong() ?: getClockMs().invoke()
        val trackingSessionId = call.getString("trackingSessionId")
            ?.trim()?.takeIf { it.isNotEmpty() }
            ?: "grs-$rideId-$createdAtMs-${java.util.UUID.randomUUID().toString().take(8)}"
        val localRecordId = call.getString("localRecordId")
            ?.trim()?.takeIf { it.isNotEmpty() }
            ?: "grr:$trackingSessionId"
        val groupUsername = call.getString("groupUsername")?.trim()
        val destination = call.getString("destination")?.trim()
        val transportCategory = call.getString("transportCategory")?.trim()
        val role = call.getString("role")?.trim()
        val participantCount = call.getInt("participantCount") ?: 1
        val participantNamesJson = call.getString("participantNamesJson")

        ioScope().launch {
            try {
                val verification = resolveGroupRideCallerSession(call, appContext)
                if (isPluginDestroyed) return@launch
                if (verification !is GroupRideIdentityVerifier.IdentityVerificationResult.Verified) {
                    val reason = (verification as GroupRideIdentityVerifier.IdentityVerificationResult.Rejected).reason
                    call.reject(reason, WaylineTrackingBridgeMapper.ERROR_INVALID_START_REQUEST)
                    return@launch
                }
                val verifiedSession = verification.session
                val participantUserId = verifiedSession.verifiedUserId
                val nowMs = getClockMs().invoke()

                NativeGroupRideCredentialStore.saveAuthSession(appContext, verifiedSession, nowMs = nowMs)
                if (verifiedSession.refreshToken.isNotBlank()) {
                    NativeGroupRideCredentialStore.saveActiveRideAuth(
                        context = appContext,
                        verifiedSession = verifiedSession,
                        refreshToken = verifiedSession.refreshToken,
                        activeRideId = rideId,
                        trackingSessionId = trackingSessionId,
                        localRecordId = localRecordId,
                        nowMs = nowMs
                    )
                }

                val coordinator = getLifecycleCoordinator()
                val (startToken, startDeferred) = coordinator.registerPendingGroupRideStart()
                try {
                    WaylineLocationForegroundService.markServiceStartDispatched(true)
                    val serviceIntent = android.content.Intent(appContext, WaylineLocationForegroundService::class.java).apply {
                        action = WaylineLocationForegroundService.ACTION_START_GROUP_RIDE_RECORDING
                        putExtra(WaylineLocationForegroundService.EXTRA_FROM_PLUGIN, true)
                        putExtra(WaylineLocationForegroundService.EXTRA_GROUP_RIDE_START_TOKEN, startToken)
                        putExtra(WaylineLocationForegroundService.EXTRA_GROUP_RIDE_ID, rideId)
                        putExtra(WaylineLocationForegroundService.EXTRA_GROUP_RIDE_LOCAL_RECORD_ID, localRecordId)
                        putExtra(WaylineLocationForegroundService.EXTRA_GROUP_RIDE_PARTICIPANT_USER_ID, participantUserId)
                        putExtra(WaylineLocationForegroundService.EXTRA_GROUP_RIDE_TRACKING_SESSION_ID, trackingSessionId)
                        putExtra(WaylineLocationForegroundService.EXTRA_GROUP_RIDE_NAME, name)
                        groupUsername?.let { putExtra(WaylineLocationForegroundService.EXTRA_GROUP_RIDE_USERNAME, it) }
                        destination?.let { putExtra(WaylineLocationForegroundService.EXTRA_GROUP_RIDE_DESTINATION, it) }
                        transportCategory?.let { putExtra(WaylineLocationForegroundService.EXTRA_GROUP_RIDE_CATEGORY, it) }
                        role?.let { putExtra(WaylineLocationForegroundService.EXTRA_GROUP_RIDE_ROLE, it) }
                        putExtra(WaylineLocationForegroundService.EXTRA_GROUP_RIDE_PARTICIPANT_COUNT, participantCount)
                        participantNamesJson?.let { putExtra(WaylineLocationForegroundService.EXTRA_GROUP_RIDE_PARTICIPANT_NAMES_JSON, it) }
                        putExtra(WaylineLocationForegroundService.EXTRA_GROUP_RIDE_CREATED_AT_MS, createdAtMs)
                    }
                    ContextCompat.startForegroundService(appContext, serviceIntent)
                } catch (failure: Throwable) {
                    WaylineLocationForegroundService.markServiceStartDispatched(false)
                    coordinator.failPendingGroupRideStart(
                        startToken,
                        LocationEngineError.ProviderFailure(failure.message ?: "Failed to start native Group Ride recording.", failure)
                    )
                    NativeGroupRideCredentialStore.clearRide(appContext, rideId, participantUserId)
                    val code = if (
                        Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
                        failure is android.app.ForegroundServiceStartNotAllowedException
                    ) {
                        WaylineTrackingBridgeMapper.ERROR_FOREGROUND_START_NOT_ALLOWED
                    } else {
                        WaylineTrackingBridgeMapper.ERROR_SERVICE_START_FAILED
                    }
                    call.reject(failure.message ?: "Failed to start native Group Ride recording.", code)
                    return@launch
                }

                val result = withTimeoutOrNull(GROUP_RIDE_START_CONFIRMATION_TIMEOUT_MS) {
                    startDeferred.await()
                }
                if (isPluginDestroyed) return@launch
                when (result) {
                    is LocationEngineStartResult.Started -> {
                        call.resolve(
                            JSObject()
                                .put("started", true)
                                .put("rideId", rideId)
                                .put("localRecordId", localRecordId)
                                .put("trackingSessionId", trackingSessionId)
                                .put("participantUserId", participantUserId)
                        )
                    }
                    is LocationEngineStartResult.Rejected -> {
                        NativeGroupRideCredentialStore.clearRide(appContext, rideId, participantUserId)
                        val code = when (result.error) {
                            is LocationEngineError.PermissionDenied -> WaylineTrackingBridgeMapper.ERROR_PERMISSION_MISSING
                            is LocationEngineError.InvalidConfiguration -> WaylineTrackingBridgeMapper.ERROR_INVALID_START_REQUEST
                            is LocationEngineError.AlreadyRunning -> WaylineTrackingBridgeMapper.ERROR_SESSION_CONFLICT
                            is LocationEngineError.LocationServicesDisabled,
                            is LocationEngineError.ProviderFailure -> WaylineTrackingBridgeMapper.ERROR_LOCATION_ENGINE_FAILURE
                        }
                        call.reject(result.error.message, code)
                    }
                    null -> {
                        coordinator.failPendingGroupRideStart(
                            startToken,
                            LocationEngineError.ProviderFailure("Timed out waiting for native Group Ride GPS confirmation.")
                        )
                        call.reject(
                            "Timed out waiting for native Group Ride GPS recording to confirm startup.",
                            WaylineTrackingBridgeMapper.ERROR_SERVICE_START_FAILED
                        )
                    }
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Throwable) {
                if (!isPluginDestroyed) {
                    call.reject(
                        failure.message ?: "Failed to start native Group Ride recording.",
                        WaylineTrackingBridgeMapper.ERROR_SERVICE_START_FAILED
                    )
                }
            }
        }
    }

    @PluginMethod
    fun updateGroupRideRecordingMetadata(call: PluginCall) {
        if (isPluginDestroyed) {
            call.reject("WaylineTracking plugin is no longer active.", WaylineTrackingBridgeMapper.ERROR_UNAVAILABLE)
            return
        }
        val rideId = call.getString("rideId")?.trim().orEmpty()
        if (rideId.isEmpty()) {
            call.reject("rideId is required.", WaylineTrackingBridgeMapper.ERROR_INVALID_START_REQUEST)
            return
        }
        val appContext = context.applicationContext
        val name = call.getString("name")?.trim()
        val groupUsername = call.getString("groupUsername")?.trim()
        val destination = call.getString("destination")?.trim()
        val transportCategory = call.getString("transportCategory")?.trim()
        val role = call.getString("role")?.trim()
        val participantCount = call.getInt("participantCount")
        val participantNamesJson = call.getString("participantNamesJson")

        ioScope().launch {
            try {
                val verification = resolveGroupRideCallerSession(call, appContext)
                if (isPluginDestroyed) return@launch
                if (verification !is GroupRideIdentityVerifier.IdentityVerificationResult.Verified) {
                    val reason = (verification as GroupRideIdentityVerifier.IdentityVerificationResult.Rejected).reason
                    call.reject(
                        reason.ifBlank { "Authenticated participantUserId is required to update Group Ride metadata." },
                        WaylineTrackingBridgeMapper.ERROR_INVALID_START_REQUEST
                    )
                    return@launch
                }
                val participantUserId = verification.subject
                if (WaylineLocationForegroundService.isServiceStartingOrRunning) {
                    val serviceIntent = android.content.Intent(appContext, WaylineLocationForegroundService::class.java).apply {
                        action = WaylineLocationForegroundService.ACTION_UPDATE_GROUP_RIDE_RECORDING
                        putExtra(WaylineLocationForegroundService.EXTRA_FROM_PLUGIN, true)
                        putExtra(WaylineLocationForegroundService.EXTRA_GROUP_RIDE_ID, rideId)
                        putExtra(WaylineLocationForegroundService.EXTRA_GROUP_RIDE_PARTICIPANT_USER_ID, participantUserId)
                        name?.let { putExtra(WaylineLocationForegroundService.EXTRA_GROUP_RIDE_NAME, it) }
                        groupUsername?.let { putExtra(WaylineLocationForegroundService.EXTRA_GROUP_RIDE_USERNAME, it) }
                        destination?.let { putExtra(WaylineLocationForegroundService.EXTRA_GROUP_RIDE_DESTINATION, it) }
                        transportCategory?.let { putExtra(WaylineLocationForegroundService.EXTRA_GROUP_RIDE_CATEGORY, it) }
                        role?.let { putExtra(WaylineLocationForegroundService.EXTRA_GROUP_RIDE_ROLE, it) }
                        participantCount?.let { putExtra(WaylineLocationForegroundService.EXTRA_GROUP_RIDE_PARTICIPANT_COUNT, it) }
                        participantNamesJson?.let { putExtra(WaylineLocationForegroundService.EXTRA_GROUP_RIDE_PARTICIPANT_NAMES_JSON, it) }
                    }
                    runCatching { appContext.startService(serviceIntent) }
                }
                call.resolve(JSObject().put("updated", true))
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Throwable) {
                if (!isPluginDestroyed) {
                    call.reject(
                        failure.message ?: "Failed to update Group Ride metadata.",
                        WaylineTrackingBridgeMapper.ERROR_INVALID_START_REQUEST
                    )
                }
            }
        }
    }

    @PluginMethod
    fun stopGroupRideRecording(call: PluginCall) {
        if (isPluginDestroyed) {
            call.reject("WaylineTracking plugin is no longer active.", WaylineTrackingBridgeMapper.ERROR_UNAVAILABLE)
            return
        }
        val appContext = context.applicationContext
        val rideId = call.getString("rideId")?.trim()?.takeIf { it.isNotEmpty() }
        val endedAtMs = call.getDouble("endedAtMs")?.toLong()?.takeIf { it > 0L }
        val repo = getGroupRideRepository()

        ioScope().launch {
            try {
                val verification = resolveGroupRideCallerSession(call, appContext)
                if (isPluginDestroyed) return@launch
                if (verification !is GroupRideIdentityVerifier.IdentityVerificationResult.Verified) {
                    val reason = (verification as GroupRideIdentityVerifier.IdentityVerificationResult.Rejected).reason
                    call.reject(
                        reason.ifBlank { "Authenticated participantUserId is required to stop Group Ride recording." },
                        WaylineTrackingBridgeMapper.ERROR_INVALID_START_REQUEST
                    )
                    return@launch
                }
                val participantUserId = verification.subject
                NativeGroupRideCredentialStore.clearRide(appContext, rideId, participantUserId)
                var notifiedService = false
                if (WaylineLocationForegroundService.isServiceStartingOrRunning) {
                    val serviceIntent = android.content.Intent(appContext, WaylineLocationForegroundService::class.java).apply {
                        action = WaylineLocationForegroundService.ACTION_STOP_GROUP_RIDE_RECORDING
                        putExtra(WaylineLocationForegroundService.EXTRA_FROM_PLUGIN, true)
                        if (rideId != null) {
                            putExtra(WaylineLocationForegroundService.EXTRA_GROUP_RIDE_ID, rideId)
                        }
                        putExtra(WaylineLocationForegroundService.EXTRA_GROUP_RIDE_PARTICIPANT_USER_ID, participantUserId)
                        if (endedAtMs != null) {
                            putExtra(WaylineLocationForegroundService.EXTRA_GROUP_RIDE_ENDED_AT_MS, endedAtMs)
                        }
                    }
                    notifiedService = runCatching { appContext.startService(serviceIntent) }.isSuccess
                }
                if (!notifiedService && rideId != null) {
                    runCatching {
                        if (endedAtMs != null) {
                            repo.finalizeRideForParticipant(rideId, participantUserId, endedAt = endedAtMs)
                        } else {
                            repo.finalizeRideForParticipant(rideId, participantUserId)
                        }
                    }
                }
                if (isPluginDestroyed) return@launch
                call.resolve(JSObject().put("stopped", true))
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Throwable) {
                if (!isPluginDestroyed) {
                    call.reject(
                        failure.message ?: "Failed to stop Group Ride recording.",
                        WaylineTrackingBridgeMapper.ERROR_INVALID_START_REQUEST
                    )
                }
            }
        }
    }

    @PluginMethod
    fun getGroupRideRecordingStatus(call: PluginCall) {
        val appContext = context.applicationContext
        if (!call.data.has("accessToken")) {
            val storedVerification = GroupRideIdentityVerifier.verifyStoredSession(
                storedSession = NativeGroupRideCredentialStore.loadAuthSession(appContext),
                requestedParticipantUserId = call.getString("participantUserId"),
                nowMs = getClockMs().invoke()
            )
            val callerUserId = (storedVerification as? GroupRideIdentityVerifier.IdentityVerificationResult.Verified)?.subject
            resolveScopedGroupRideStatus(call, appContext, callerUserId)
            return
        }
        ioScope().launch {
            try {
                val verification = resolveGroupRideCallerSession(call, appContext)
                if (isPluginDestroyed) return@launch
                val callerUserId = (verification as? GroupRideIdentityVerifier.IdentityVerificationResult.Verified)?.subject
                resolveScopedGroupRideStatus(call, appContext, callerUserId)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Throwable) {
                if (!isPluginDestroyed) {
                    resolveScopedGroupRideStatus(call, appContext, null)
                }
            }
        }
    }

    private fun resolveScopedGroupRideStatus(
        call: PluginCall,
        appContext: Context,
        callerUserId: String?
    ) {
        val hasPerm = AndroidLocationPermissionChecker(appContext).hasLocationPermission()
        val settingsEnabled = AndroidLocationSettingsInspector(appContext).isLocationEnabled()
        val snapshot = com.wayline.gps.tracking.service.GroupRideRecordingStateRegistry.shared.current()

        // Account isolation: never leak another account's active rideId, sampleCount, or error.
        val belongsToDifferentAccount = snapshot.activeParticipantUserId != null &&
            (callerUserId == null || snapshot.activeParticipantUserId != callerUserId)
        val scopedSnapshot = if (belongsToDifferentAccount || callerUserId == null) {
            com.wayline.gps.tracking.service.GroupRideRecordingStatusSnapshot(
                phase = com.wayline.gps.tracking.service.GroupRideRecordingStatusSnapshot.PHASE_IDLE,
                isLocationAvailable = hasPerm && settingsEnabled,
                locationServicesEnabled = settingsEnabled
            )
        } else {
            val effectivePhase = when {
                !hasPerm -> com.wayline.gps.tracking.service.GroupRideRecordingStatusSnapshot.PHASE_PERMISSION_MISSING
                !settingsEnabled && snapshot.activeRideId != null ->
                    com.wayline.gps.tracking.service.GroupRideRecordingStatusSnapshot.PHASE_LOCATION_DISABLED
                else -> snapshot.phase
            }
            snapshot.copy(
                phase = effectivePhase,
                locationServicesEnabled = settingsEnabled,
                isLocationAvailable = hasPerm && settingsEnabled && snapshot.isLocationAvailable
            )
        }
        call.resolve(WaylineTrackingJsonAdapter.mapToJSObject(scopedSnapshot.toWireMap()))
    }

    @PluginMethod
    fun reconcileGroupRideRecording(call: PluginCall) {
        if (isPluginDestroyed) {
            call.reject("WaylineTracking plugin is no longer active.", WaylineTrackingBridgeMapper.ERROR_UNAVAILABLE)
            return
        }
        val appContext = context.applicationContext
        val verifier = getSessionVerifier()
        val repo = getGroupRideRepository()

        ioScope().launch {
            try {
                val verification = resolveGroupRideCallerSession(call, appContext)
                if (isPluginDestroyed) return@launch
                if (verification !is GroupRideIdentityVerifier.IdentityVerificationResult.Verified) {
                    call.resolve(
                        JSObject()
                            .put("checked", false)
                            .put("inspectedCount", 0)
                            .put("resumedCount", 0)
                            .put("finalizedCount", 0)
                            .put("pendingRetryCount", 0)
                    )
                    return@launch
                }
                val verifiedSession = verification.session
                val callerUserId = verifiedSession.verifiedUserId
                val syncResult = NativeGroupRideCredentialStore.syncVerifiedAuthSession(
                    appContext,
                    verifiedSession,
                    nowMs = getClockMs().invoke()
                )
                if (syncResult.status == GroupRideCredentialStateMachine.UpdateStatus.CLEARED_IDENTITY_CHANGED &&
                    WaylineLocationForegroundService.isServiceStartingOrRunning
                ) {
                    val stopRideIntent = android.content.Intent(appContext, WaylineLocationForegroundService::class.java).apply {
                        action = WaylineLocationForegroundService.ACTION_STOP_GROUP_RIDE_RECORDING
                        putExtra(WaylineLocationForegroundService.EXTRA_FROM_PLUGIN, true)
                    }
                    runCatching { appContext.startService(stopRideIntent) }
                }

                if (WaylineLocationForegroundService.isServiceStartingOrRunning) {
                    val serviceIntent = android.content.Intent(appContext, WaylineLocationForegroundService::class.java).apply {
                        action = WaylineLocationForegroundService.ACTION_RECONCILE_GROUP_RIDE_RECORDING
                        putExtra(WaylineLocationForegroundService.EXTRA_FROM_PLUGIN, true)
                    }
                    runCatching { appContext.startService(serviceIntent) }
                    call.resolve(
                        JSObject()
                            .put("checked", true)
                            .put("dispatchedToService", true)
                    )
                    return@launch
                }

                val coordinator = GroupRideRecoveryCoordinator(
                    repository = repo,
                    transport = HttpUrlConnectionGroupRideStatusTransport(
                        sessionVerifier = verifier,
                        clockMs = getClockMs()
                    ),
                    clockMs = getClockMs(),
                    sessionVerifier = verifier
                )
                val summary = coordinator.reconcileUnfinishedRecords(
                    participantUserId = callerUserId,
                    loadCredentials = { recordRideId, expectedUserId ->
                        NativeGroupRideCredentialStore.resolveForRide(
                            appContext,
                            recordRideId,
                            expectedUserId,
                            nowMs = getClockMs().invoke()
                        ) ?: if (verifiedSession.verifiedUserId == expectedUserId &&
                            verifiedSession.refreshToken.isNotBlank()
                        ) {
                            NativeGroupRideCredentialStore.GroupRideCredentials(
                                supabaseUrl = verifiedSession.supabaseUrl,
                                publishableKey = verifiedSession.publishableKey,
                                accessToken = verifiedSession.accessToken,
                                refreshToken = verifiedSession.refreshToken,
                                activeRideId = recordRideId,
                                participantUserId = verifiedSession.verifiedUserId
                            )
                        } else {
                            null
                        }
                    },
                    onVerifiedSessionRotated = { rotatedSession ->
                        if (rotatedSession.verifiedUserId == callerUserId) {
                            NativeGroupRideCredentialStore.syncVerifiedAuthSession(
                                appContext,
                                rotatedSession,
                                nowMs = getClockMs().invoke()
                            )
                        }
                    },
                    onResumeRide = { record, outcome ->
                        val ownerId = record.participantUserId
                        if (ownerId.isNullOrBlank() || !AndroidLocationPermissionChecker(appContext).hasLocationPermission()) {
                            false
                        } else {
                            val resumeIntent = android.content.Intent(appContext, WaylineLocationForegroundService::class.java).apply {
                                action = WaylineLocationForegroundService.ACTION_START_GROUP_RIDE_RECORDING
                                putExtra(WaylineLocationForegroundService.EXTRA_FROM_PLUGIN, true)
                                putExtra(WaylineLocationForegroundService.EXTRA_GROUP_RIDE_ID, record.rideId)
                                putExtra(WaylineLocationForegroundService.EXTRA_GROUP_RIDE_LOCAL_RECORD_ID, record.localRecordId)
                                putExtra(WaylineLocationForegroundService.EXTRA_GROUP_RIDE_PARTICIPANT_USER_ID, ownerId)
                                putExtra(WaylineLocationForegroundService.EXTRA_GROUP_RIDE_TRACKING_SESSION_ID, record.trackingSessionId)
                                putExtra(WaylineLocationForegroundService.EXTRA_GROUP_RIDE_NAME, outcome.name ?: record.name)
                                record.groupUsername?.let { putExtra(WaylineLocationForegroundService.EXTRA_GROUP_RIDE_USERNAME, it) }
                                record.destination?.let { putExtra(WaylineLocationForegroundService.EXTRA_GROUP_RIDE_DESTINATION, it) }
                                putExtra(WaylineLocationForegroundService.EXTRA_GROUP_RIDE_CATEGORY, record.transportCategory)
                                putExtra(WaylineLocationForegroundService.EXTRA_GROUP_RIDE_ROLE, record.role)
                                putExtra(WaylineLocationForegroundService.EXTRA_GROUP_RIDE_PARTICIPANT_COUNT, outcome.participantCount)
                                putExtra(WaylineLocationForegroundService.EXTRA_GROUP_RIDE_PARTICIPANT_NAMES_JSON, record.participantNamesJson)
                                putExtra(WaylineLocationForegroundService.EXTRA_GROUP_RIDE_CREATED_AT_MS, record.createdAt)
                            }
                            runCatching {
                                ContextCompat.startForegroundService(appContext, resumeIntent)
                            }.isSuccess
                        }
                    },
                    onRideFinalized = { finalizedRideId, _ ->
                        NativeGroupRideCredentialStore.clearRide(appContext, finalizedRideId, callerUserId)
                    }
                )
                if (isPluginDestroyed) return@launch
                call.resolve(
                    JSObject()
                        .put("checked", true)
                        .put("inspectedCount", summary.inspectedCount)
                        .put("resumedCount", summary.resumedRideIds.size)
                        .put("finalizedCount", summary.finalizedRideIds.size)
                        .put("pendingRetryCount", summary.pendingRetryRideIds.size)
                )
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Throwable) {
                if (isPluginDestroyed) return@launch
                resolveOrRejectCall(call, WaylineTrackingBridgeMapper.mapReconcileFailure(failure))
            }
        }
    }

    @PluginMethod
    fun getGroupRideRecords(call: PluginCall) {
        if (isPluginDestroyed) {
            call.reject("WaylineTracking plugin is no longer active.", WaylineTrackingBridgeMapper.ERROR_UNAVAILABLE)
            return
        }
        val appContext = context.applicationContext
        val repo = getGroupRideRepository()
        ioScope().launch {
            try {
                val verification = resolveGroupRideCallerSession(call, appContext)
                if (isPluginDestroyed) return@launch
                val callerUserId = (verification as? GroupRideIdentityVerifier.IdentityVerificationResult.Verified)?.subject
                if (callerUserId.isNullOrBlank()) {
                    call.resolve(WaylineTrackingJsonAdapter.mapToJSObject(WaylineTrackingBridgeMapper.serializeGroupRideRecordsResponse(emptyList())))
                    return@launch
                }
                val records = repo.getRecordsForParticipant(callerUserId)
                if (isPluginDestroyed) return@launch
                val payload = WaylineTrackingBridgeMapper.serializeGroupRideRecordsResponse(records)
                call.resolve(WaylineTrackingJsonAdapter.mapToJSObject(payload))
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Throwable) {
                if (isPluginDestroyed) return@launch
                resolveOrRejectCall(call, WaylineTrackingBridgeMapper.mapGetSessionsFailure(failure))
            }
        }
    }

    @PluginMethod
    fun getGroupRideSamples(call: PluginCall) {
        if (isPluginDestroyed) {
            call.reject("WaylineTracking plugin is no longer active.", WaylineTrackingBridgeMapper.ERROR_UNAVAILABLE)
            return
        }
        val rideId = call.getString("rideId")?.trim().orEmpty()
        if (rideId.isEmpty()) {
            call.reject("rideId is required to load Group Ride samples.", WaylineTrackingBridgeMapper.ERROR_INVALID_SAMPLES_REQUEST)
            return
        }
        val appContext = context.applicationContext
        val localRecordId = call.getString("localRecordId")?.trim()?.takeIf { it.isNotEmpty() }
        val afterSampleId = call.getDouble("afterSampleId")?.toLong() ?: 0L
        val limit = call.getInt("limit") ?: WaylineTrackingBridgeMapper.DEFAULT_SAMPLES_LIMIT
        val repo = getGroupRideRepository()
        ioScope().launch {
            try {
                val verification = resolveGroupRideCallerSession(call, appContext)
                if (isPluginDestroyed) return@launch
                val callerUserId = (verification as? GroupRideIdentityVerifier.IdentityVerificationResult.Verified)?.subject
                if (callerUserId.isNullOrBlank()) {
                    call.reject(
                        "Authenticated participantUserId is required to load Group Ride samples.",
                        WaylineTrackingBridgeMapper.ERROR_INVALID_SAMPLES_REQUEST
                    )
                    return@launch
                }
                val page = repo.getSamplesPageForParticipant(
                    rideId = rideId,
                    participantUserId = callerUserId,
                    localRecordId = localRecordId,
                    afterSampleId = afterSampleId,
                    limit = limit
                )
                if (isPluginDestroyed) return@launch
                val payload = WaylineTrackingBridgeMapper.serializeGroupRideSamplePage(page)
                call.resolve(WaylineTrackingJsonAdapter.mapToJSObject(payload))
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Throwable) {
                if (isPluginDestroyed) return@launch
                resolveOrRejectCall(call, WaylineTrackingBridgeMapper.mapGetSamplesFailure(failure))
            }
        }
    }

    @PluginMethod
    fun deleteGroupRideRecord(call: PluginCall) {
        if (isPluginDestroyed) {
            call.reject("WaylineTracking plugin is no longer active.", WaylineTrackingBridgeMapper.ERROR_UNAVAILABLE)
            return
        }
        val rideId = call.getString("rideId")?.trim().orEmpty()
        if (rideId.isEmpty()) {
            call.reject("rideId is required to delete Group Ride record.", WaylineTrackingBridgeMapper.ERROR_INVALID_SESSIONS_REQUEST)
            return
        }
        val appContext = context.applicationContext
        val localRecordId = call.getString("localRecordId")?.trim()?.takeIf { it.isNotEmpty() }
        val repo = getGroupRideRepository()
        ioScope().launch {
            try {
                val verification = resolveGroupRideCallerSession(call, appContext)
                if (isPluginDestroyed) return@launch
                val callerUserId = (verification as? GroupRideIdentityVerifier.IdentityVerificationResult.Verified)?.subject
                if (callerUserId.isNullOrBlank()) {
                    call.resolve(JSObject().put("deleted", false))
                    return@launch
                }
                val deleted = repo.deleteRecordForParticipant(
                    rideId = rideId,
                    participantUserId = callerUserId,
                    localRecordId = localRecordId
                )
                if (isPluginDestroyed) return@launch
                call.resolve(JSObject().put("deleted", deleted))
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Throwable) {
                if (isPluginDestroyed) return@launch
                resolveOrRejectCall(call, WaylineTrackingBridgeMapper.mapReconcileFailure(failure))
            }
        }
    }

    private fun resolveGroupRideCallerSession(
        call: PluginCall,
        appContext: Context
    ): GroupRideIdentityVerifier.IdentityVerificationResult {
        val nowMs = getClockMs().invoke()
        return GroupRideIdentityVerifier.verifyCallerSession(
            explicitAccessTokenProvided = call.data.has("accessToken"),
            explicitAccessToken = call.getString("accessToken"),
            explicitRefreshToken = call.getString("refreshToken"),
            explicitSupabaseUrl = call.getString("supabaseUrl"),
            explicitPublishableKey = call.getString("publishableKey"),
            storedSession = NativeGroupRideCredentialStore.loadAuthSession(appContext),
            requestedParticipantUserId = call.getString("participantUserId"),
            verifier = getSessionVerifier(),
            nowMs = nowMs
        )
    }

    @PluginMethod(returnType = PluginMethod.RETURN_NONE)
    override fun addListener(call: PluginCall) {
        super.addListener(call)
        stateObserver?.startIfNeeded()
        val eventName = call.getString("eventName")
        if (eventName == WaylineTrackingBridgeMapper.EVENT_TRACKING_STATE_CHANGED && !isPluginDestroyed) {
            val snapshot = TrackingServiceStateRegistry.current()
            val payload = WaylineTrackingBridgeMapper.serializeTrackingState(snapshot)
            call.resolve(WaylineTrackingJsonAdapter.mapToJSObject(payload))
        }
    }

    override fun handleOnResume() {
        super.handleOnResume()
        if (isPluginDestroyed || context == null) return
        evaluateCurrentPermissionStatus()
        syncEnvironmentToRegistryAndServiceIfNeeded(reconcileServiceIfNeeded = true)
        reconcileGroupRideOnResume()
    }

    private fun reconcileGroupRideOnResume() {
        val appContext = context?.applicationContext ?: return
        if (WaylineLocationForegroundService.isServiceStartingOrRunning) {
            val serviceIntent = android.content.Intent(appContext, WaylineLocationForegroundService::class.java).apply {
                action = WaylineLocationForegroundService.ACTION_RECONCILE_GROUP_RIDE_RECORDING
                putExtra(WaylineLocationForegroundService.EXTRA_FROM_PLUGIN, true)
            }
            runCatching { appContext.startService(serviceIntent) }
            return
        }
        val currentUserId = NativeGroupRideCredentialStore.resolveRecoverableUserId(
            appContext,
            nowMs = getClockMs().invoke()
        )?.takeIf { it.isNotBlank() } ?: return
        val scope = pluginIoScope ?: return
        val repo = getGroupRideRepository()
        val verifier = getSessionVerifier()
        scope.launch {
            runCatching {
                val coordinator = GroupRideRecoveryCoordinator(
                    repository = repo,
                    transport = HttpUrlConnectionGroupRideStatusTransport(
                        sessionVerifier = verifier,
                        clockMs = getClockMs()
                    ),
                    clockMs = getClockMs(),
                    sessionVerifier = verifier
                )
                coordinator.reconcileUnfinishedRecords(
                    participantUserId = currentUserId,
                    loadCredentials = { rideId, expectedUserId ->
                        NativeGroupRideCredentialStore.resolveForRide(
                            appContext,
                            rideId,
                            expectedUserId,
                            nowMs = getClockMs().invoke()
                        )
                    },
                    onVerifiedSessionRotated = { rotatedSession ->
                        if (rotatedSession.verifiedUserId == currentUserId) {
                            NativeGroupRideCredentialStore.syncVerifiedAuthSession(
                                appContext,
                                rotatedSession,
                                nowMs = getClockMs().invoke()
                            )
                        }
                    },
                    onResumeRide = { _, _ -> false },
                    onRideFinalized = { finalizedRideId, _ ->
                        NativeGroupRideCredentialStore.clearRide(appContext, finalizedRideId, currentUserId)
                    }
                )
            }
        }
    }

    override fun handleOnDestroy() {
        isPluginDestroyed = true
        val orphanedCall = synchronized(permissionCallLock) {
            pendingPermissionCall.also { pendingPermissionCall = null }
        }
        if (orphanedCall != null) {
            orphanedCall.reject(
                "Plugin destroyed before permission request completed.",
                WaylineTrackingBridgeMapper.ERROR_UNAVAILABLE
            )
        }
        stateObserver?.destroy()
        stateObserver = null
        liveShareStatusJob?.cancel()
        liveShareStatusJob = null
        liveShareTokenJob?.cancel()
        liveShareTokenJob = null
        pluginIoScope?.cancel()
        pluginIoScope = null
        permissionLauncher = null
        super.handleOnDestroy()
    }

    private fun handlePermissionLauncherResult(results: Map<String, Boolean>) {
        val activeCall = synchronized(permissionCallLock) {
            pendingPermissionCall.also { pendingPermissionCall = null }
        } ?: return

        val appContext = context.applicationContext
        val prefs = permissionPrefs(appContext)
        val currentActivity = activity

        if (results.isNotEmpty()) {
            val editor = prefs.edit()
            for ((permission, isGranted) in results) {
                if (isGranted) {
                    editor.remove(permission)
                } else {
                    val showRationale = currentActivity != null &&
                        ActivityCompat.shouldShowRequestPermissionRationale(currentActivity, permission)
                    val cached = if (showRationale) {
                        WaylineTrackingBridgeMapper.PERMISSION_STATE_PROMPT_WITH_RATIONALE
                    } else {
                        WaylineTrackingBridgeMapper.PERMISSION_STATE_DENIED
                    }
                    editor.putString(permission, cached)
                }
            }
            editor.apply()
        }

        val status = evaluateCurrentPermissionStatus()
        syncEnvironmentToRegistryAndServiceIfNeeded(reconcileServiceIfNeeded = status.locationGranted)
        activeCall.resolve(
            WaylineTrackingJsonAdapter.mapToJSObject(
                WaylineTrackingBridgeMapper.serializePermissionStatus(status)
            )
        )
    }

    private fun resolveLocationPrecision(appContext: Context): String {
        val fineGranted = isPermissionGranted(appContext, Manifest.permission.ACCESS_FINE_LOCATION)
        val coarseGranted = isPermissionGranted(appContext, Manifest.permission.ACCESS_COARSE_LOCATION)
        return when {
            fineGranted -> LiveShareStatusSnapshot.PRECISION_FINE
            coarseGranted -> LiveShareStatusSnapshot.PRECISION_COARSE
            else -> LiveShareStatusSnapshot.PRECISION_NONE
        }
    }

    private fun syncEnvironmentToRegistryAndServiceIfNeeded(reconcileServiceIfNeeded: Boolean) {
        val appContext = context?.applicationContext ?: return
        val hasPerm = AndroidLocationPermissionChecker(appContext).hasLocationPermission()
        val settingsEnabled = AndroidLocationSettingsInspector(appContext).isLocationEnabled()
        val precision = resolveLocationPrecision(appContext)
        val stoppedState = NativeLiveShareCredentialStore.loadStoppedChatState(appContext)
        val stoppedByUser = stoppedState?.stoppedByUser == true && stoppedState.sessionIds.isNotEmpty()
        val stoppedIds = stoppedState?.sessionIds?.sorted().orEmpty()

        NativeLiveShareStatusRegistry.update { current ->
            val hasActiveTargets = current.chatSessionCount > 0 || current.familyEnabled
            val nextGpsStage = when {
                !hasPerm && (hasActiveTargets || current.gpsStage == LiveShareStatusSnapshot.GPS_STAGE_PERMISSION_DENIED) ->
                    LiveShareStatusSnapshot.GPS_STAGE_PERMISSION_DENIED
                !settingsEnabled && (hasActiveTargets || current.gpsStage == LiveShareStatusSnapshot.GPS_STAGE_LOCATION_SERVICES_DISABLED || current.gpsStage == LiveShareStatusSnapshot.GPS_STAGE_PERMISSION_DENIED) ->
                    LiveShareStatusSnapshot.GPS_STAGE_LOCATION_SERVICES_DISABLED
                hasPerm && settingsEnabled && (
                    current.gpsStage == LiveShareStatusSnapshot.GPS_STAGE_PERMISSION_DENIED ||
                        current.gpsStage == LiveShareStatusSnapshot.GPS_STAGE_LOCATION_SERVICES_DISABLED
                    ) -> if (hasActiveTargets) {
                    LiveShareStatusSnapshot.GPS_STAGE_ACQUIRING
                } else {
                    LiveShareStatusSnapshot.GPS_STAGE_IDLE
                }
                else -> current.gpsStage
            }
            val nextGpsError = when (nextGpsStage) {
                LiveShareStatusSnapshot.GPS_STAGE_PERMISSION_DENIED ->
                    "Location permission is required for background sharing."
                LiveShareStatusSnapshot.GPS_STAGE_LOCATION_SERVICES_DISABLED ->
                    "Device location services are turned off. Enable Location in system settings."
                LiveShareStatusSnapshot.GPS_STAGE_ACQUIRING,
                LiveShareStatusSnapshot.GPS_STAGE_IDLE,
                LiveShareStatusSnapshot.GPS_STAGE_ACTIVE -> null
                else -> current.gpsError
            }
            current.copy(
                gpsStage = nextGpsStage,
                gpsError = nextGpsError,
                locationAvailable = hasPerm && settingsEnabled,
                locationServicesEnabled = settingsEnabled,
                locationPrecision = precision,
                chatStoppedByUser = stoppedByUser,
                chatStoppedSessionIds = stoppedIds
            )
        }

        if (!reconcileServiceIfNeeded || !hasPerm) return

        val saved = NativeLiveShareCredentialStore.load(appContext)
        if (WaylineLocationForegroundService.isServiceStartingOrRunning) {
            val serviceIntent = android.content.Intent(appContext, WaylineLocationForegroundService::class.java).apply {
                action = WaylineLocationForegroundService.ACTION_UPDATE_LIVE_SHARING_AUTH
                putExtra(WaylineLocationForegroundService.EXTRA_FROM_PLUGIN, true)
            }
            runCatching { appContext.startService(serviceIntent) }
        } else if (saved != null && saved.hasAnyTarget) {
            val action = if (saved.sessionIds.isNotEmpty()) {
                WaylineLocationForegroundService.ACTION_START_LIVE_SHARING
            } else {
                WaylineLocationForegroundService.ACTION_START_FAMILY_SHARING
            }
            WaylineLocationForegroundService.markServiceStartDispatched(true)
            val serviceIntent = android.content.Intent(appContext, WaylineLocationForegroundService::class.java).apply {
                this.action = action
                putExtra(WaylineLocationForegroundService.EXTRA_FROM_PLUGIN, true)
            }
            val started = runCatching {
                ContextCompat.startForegroundService(appContext, serviceIntent)
            }
            if (started.isFailure) {
                WaylineLocationForegroundService.markServiceStartDispatched(false)
            }
        }
    }

    private fun evaluateCurrentPermissionStatus(): WaylineTrackingBridgeMapper.PermissionStatusSnapshot {
        val appContext = context.applicationContext
        val prefs = permissionPrefs(appContext)
        val currentActivity = activity

        val fineGranted = isPermissionGranted(appContext, Manifest.permission.ACCESS_FINE_LOCATION)
        val coarseGranted = isPermissionGranted(appContext, Manifest.permission.ACCESS_COARSE_LOCATION)
        val fineRationale = !fineGranted && currentActivity != null &&
            ActivityCompat.shouldShowRequestPermissionRationale(
                currentActivity,
                Manifest.permission.ACCESS_FINE_LOCATION
            )
        val coarseRationale = !coarseGranted && currentActivity != null &&
            ActivityCompat.shouldShowRequestPermissionRationale(
                currentActivity,
                Manifest.permission.ACCESS_COARSE_LOCATION
            )

        val notificationsGranted = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            isPermissionGranted(appContext, Manifest.permission.POST_NOTIFICATIONS)
        } else {
            false
        }
        val notificationRationale = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && !notificationsGranted) {
            currentActivity != null && ActivityCompat.shouldShowRequestPermissionRationale(
                currentActivity,
                Manifest.permission.POST_NOTIFICATIONS
            )
        } else {
            false
        }

        // Clear stale cached denials if user granted permission via OS Settings.
        val prefsEditor = prefs.edit()
        var prefsDirty = false
        if (fineGranted && prefs.contains(Manifest.permission.ACCESS_FINE_LOCATION)) {
            prefsEditor.remove(Manifest.permission.ACCESS_FINE_LOCATION)
            prefsDirty = true
        }
        if (coarseGranted && prefs.contains(Manifest.permission.ACCESS_COARSE_LOCATION)) {
            prefsEditor.remove(Manifest.permission.ACCESS_COARSE_LOCATION)
            prefsDirty = true
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            notificationsGranted &&
            prefs.contains(Manifest.permission.POST_NOTIFICATIONS)
        ) {
            prefsEditor.remove(Manifest.permission.POST_NOTIFICATIONS)
            prefsDirty = true
        }
        if (prefsDirty) {
            prefsEditor.apply()
        }

        val notificationsEnabledCompat = runCatching {
            NotificationManagerCompat.from(appContext).areNotificationsEnabled()
        }.getOrDefault(true)
        val locationServicesEnabled = AndroidLocationSettingsInspector(appContext).isLocationEnabled()

        val input = WaylineTrackingBridgeMapper.PermissionEvaluationInput(
            sdkInt = Build.VERSION.SDK_INT,
            fineLocationGranted = fineGranted,
            coarseLocationGranted = coarseGranted,
            fineShouldShowRationale = fineRationale,
            coarseShouldShowRationale = coarseRationale,
            fineCachedDenialState = prefs.getString(Manifest.permission.ACCESS_FINE_LOCATION, null),
            coarseCachedDenialState = prefs.getString(Manifest.permission.ACCESS_COARSE_LOCATION, null),
            notificationPermissionGranted = notificationsGranted,
            notificationShouldShowRationale = notificationRationale,
            notificationCachedDenialState = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                prefs.getString(Manifest.permission.POST_NOTIFICATIONS, null)
            } else {
                null
            },
            notificationsEnabledCompat = notificationsEnabledCompat,
            locationServicesEnabled = locationServicesEnabled
        )

        return WaylineTrackingBridgeMapper.evaluatePermissionStatus(input)
    }

    private fun extractRequestedAliases(call: PluginCall): List<Any?>? {
        val array = call.getArray("permissions") ?: return null
        val list = ArrayList<Any?>(array.length())
        for (i in 0 until array.length()) {
            val value = array.opt(i)
            list.add(if (value === JSONObject.NULL) null else value)
        }
        return list
    }

    private fun resolveOrRejectCall(
        call: PluginCall,
        outcome: WaylineTrackingBridgeMapper.BridgedCallOutcome
    ) {
        when (outcome) {
            is WaylineTrackingBridgeMapper.BridgedCallOutcome.Resolve -> {
                call.resolve(WaylineTrackingJsonAdapter.mapToJSObject(outcome.payload))
            }
            is WaylineTrackingBridgeMapper.BridgedCallOutcome.Reject -> {
                val dataObj = outcome.data?.let(WaylineTrackingJsonAdapter::mapToJSObject)
                if (dataObj != null) {
                    call.reject(outcome.message, outcome.code, dataObj)
                } else {
                    call.reject(outcome.message, outcome.code)
                }
            }
        }
    }

    private fun isPermissionGranted(context: Context, permission: String): Boolean {
        return ContextCompat.checkSelfPermission(context, permission) == PackageManager.PERMISSION_GRANTED
    }

    private fun permissionPrefs(context: Context): SharedPreferences {
        return context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    }

    companion object {
        private const val PREFS_NAME = "wayline_tracking_permission_prefs"
        private const val GROUP_RIDE_START_CONFIRMATION_TIMEOUT_MS = 8_000L
    }
}

internal object WaylineTrackingJsonAdapter {

    fun jsObjectToMap(obj: JSObject?): Map<String, Any?>? {
        if (obj == null) return null
        return jsonObjectToMap(obj)
    }

    fun jsonObjectToMap(obj: JSONObject): Map<String, Any?> {
        val result = LinkedHashMap<String, Any?>()
        val keys = obj.keys()
        while (keys.hasNext()) {
            val key = keys.next()
            result[key] = convertJsonValue(obj.opt(key))
        }
        return result
    }

    fun mapToJSObject(map: Map<String, Any?>): JSObject {
        val jsObject = JSObject()
        for ((key, value) in map) {
            putSafeValue(jsObject, key, value)
        }
        return jsObject
    }

    private fun convertJsonValue(value: Any?): Any? {
        return when (value) {
            null, JSONObject.NULL -> null
            is JSONObject -> jsonObjectToMap(value)
            is JSONArray -> {
                val list = ArrayList<Any?>(value.length())
                for (i in 0 until value.length()) {
                    list.add(convertJsonValue(value.opt(i)))
                }
                list
            }
            else -> value
        }
    }

    private fun listToJSArray(list: List<*>): JSArray {
        val jsArray = JSArray()
        for (item in list) {
            jsArray.put(toJsonElement(item))
        }
        return jsArray
    }

    private fun toJsonElement(value: Any?): Any {
        return when (value) {
            null -> JSONObject.NULL
            is Map<*, *> -> {
                val nested = LinkedHashMap<String, Any?>()
                for ((k, v) in value) {
                    if (k is String) {
                        nested[k] = v
                    }
                }
                mapToJSObject(nested)
            }
            is List<*> -> listToJSArray(value)
            else -> value
        }
    }

    private fun putSafeValue(target: JSObject, key: String, value: Any?) {
        try {
            target.putSafe(key, toJsonElement(value))
        } catch (_: JSONException) {
            // Unrepresentable values (such as non-finite floats) should not survive mapper validation
            target.put(key, JSONObject.NULL)
        }
    }
}
