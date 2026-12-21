package com.wayline.gps.notifications

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import com.wayline.gps.voice.WaylineVoicePlugin
import org.json.JSONArray
import org.json.JSONObject
import java.util.Locale
import java.util.UUID

/**
 * Process-wide native Android TextToSpeech announcer for Group Ride events.
 *
 * Reliability guarantees:
 * - Authoritative cross-channel deduplication & event lifecycle state machine shared
 *   across both `speakFromBridge()` (Realtime/WebView) and `announceFromPush()` (FCM).
 * - Separates in-memory `cancelRideSpeech(rideId)` (selection changes) from persistent
 *   `markRideEnded(rideId)` (verified terminal ride lifecycle).
 * - Explicit audio-focus state machine that checks `requestAudioFocus()` return values,
 *   delivers focus callbacks on `mainHandler`, preserves queued `SOS`/`Help` across
 *   transient interruptions, applies real per-utterance TTS volume ducking via
 *   `KEY_PARAM_VOLUME` during `AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK` (restoring `1.0f` on
 *   `AUDIOFOCUS_GAIN`), and avoids interrupting active chat voice note recording.
 *   Note: Android `TextToSpeech` applies `KEY_PARAM_VOLUME` per utterance and cannot
 *   mutate the gain of an already-submitted utterance without stopping/restarting it.
 * - Recoverable TTS initialization with `engineGeneration` guard, bounded retry backoff
 *   (`5s`/`15s`/`30s`), and in-process `mainHandler` retry scheduling for eligible
 *   non-expired `SOS`/`Help` announcements (no extra foreground service).
 * - Never initializes TTS when voice announcements are disabled.
 * - Never speaks coordinates or unnecessary personal information.
 */
class GroupRideVoiceAnnouncer private constructor(context: Context) {

    data class VoiceSettings(
        val enabled: Boolean,
        val alertsEnabled: Boolean,
        val statusEnabled: Boolean,
    )

    data class EngineStatus(
        val ready: Boolean,
        val initializing: Boolean,
        val unavailableReason: String?,
    )

    private enum class EventState {
        QUEUED,
        SPEAKING,
        COMPLETED,
        FAILED,
        CANCELLED,
    }

    private data class EventRecord(
        val state: EventState,
        val recordedAtMs: Long,
        val attempts: Int,
        val lastAttemptAtMs: Long,
    )

    private enum class AudioFocusState {
        NONE,
        GRANTED,
        DUCKED,
        LOST_TRANSIENT,
        LOST_PERMANENT,
        DELAYED,
    }

    private data class QueuedSpeech(
        val utteranceId: String,
        val rideId: String,
        val eventId: String,
        val kind: String,
        val text: String,
        val priority: Int,
        val createdAtMs: Long,
        val expiresAtMs: Long,
        val onComplete: ((spoken: Boolean, reason: String?) -> Unit)?,
    )

    private val appContext: Context = context.applicationContext
    private val mainHandler = Handler(Looper.getMainLooper())
    private val prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    private val audioManager = appContext.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
    private val lock = Any()

    private val audioAttributes: AudioAttributes = AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_ASSISTANCE_NAVIGATION_GUIDANCE)
        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
        .build()

    private var tts: TextToSpeech? = null
    private var engineGeneration: Long = 0L
    private var isReady = false
    private var isInitializing = false
    private var unavailableReason: String? = null
    private var initFailureCount = 0
    private var nextInitRetryAtMs = 0L
    private var scheduledInitRetryRunnable: Runnable? = null

    private var focusRequest: AudioFocusRequest? = null
    private var audioFocusState: AudioFocusState = AudioFocusState.NONE
    private var lastUtteranceVolume: Float = NORMAL_TTS_VOLUME

    private val eventStates = LinkedHashMap<String, EventRecord>()
    private val initRecoveryAttemptsByEventId = mutableMapOf<String, Int>()
    private val queue = mutableListOf<QueuedSpeech>()
    private var activeSpeech: QueuedSpeech? = null

    private val focusChangeListener = AudioManager.OnAudioFocusChangeListener { focusChange ->
        // On API 26+ this already executes on mainHandler; post safely for API 24-25.
        if (Looper.myLooper() == Looper.getMainLooper()) {
            handleAudioFocusChange(focusChange)
        } else {
            mainHandler.post { handleAudioFocusChange(focusChange) }
        }
    }

    init {
        synchronized(lock) {
            hydrateCompletedDedupLocked(System.currentTimeMillis())
        }
    }

    fun getSettings(): VoiceSettings = synchronized(lock) {
        VoiceSettings(
            enabled = prefs.getBoolean(KEY_ENABLED, false),
            alertsEnabled = prefs.getBoolean(KEY_ALERTS_ENABLED, true),
            statusEnabled = prefs.getBoolean(KEY_STATUS_ENABLED, true),
        )
    }

    fun updateSettings(enabled: Boolean, alertsEnabled: Boolean, statusEnabled: Boolean) {
        synchronized(lock) {
            prefs.edit()
                .putBoolean(KEY_ENABLED, enabled)
                .putBoolean(KEY_ALERTS_ENABLED, alertsEnabled)
                .putBoolean(KEY_STATUS_ENABLED, statusEnabled)
                .apply()
        }

        if (!enabled) {
            mainHandler.post {
                cancelScheduledInitRetry()
                stopInternal(reason = "master_disabled", markEventsCancelled = false)
                shutdownTtsInternal(resetBackoff = false)
            }
            return
        }

        mainHandler.post {
            var shouldStopActive = false
            val removed = mutableListOf<QueuedSpeech>()
            synchronized(lock) {
                val iterator = queue.iterator()
                while (iterator.hasNext()) {
                    val item = iterator.next()
                    val isAlert = isAlertKind(item.kind)
                    if ((isAlert && !alertsEnabled) || (!isAlert && !statusEnabled)) {
                        iterator.remove()
                        removePendingEventStateLocked(item.eventId)
                        initRecoveryAttemptsByEventId.remove(item.eventId)
                        removed.add(item)
                    }
                }
                val current = activeSpeech
                if (current != null) {
                    val isAlert = isAlertKind(current.kind)
                    if ((isAlert && !alertsEnabled) || (!isAlert && !statusEnabled)) {
                        shouldStopActive = true
                    }
                }
                if (queue.isEmpty()) {
                    cancelScheduledInitRetryLocked()
                }
            }
            removed.forEach { it.onComplete?.invoke(false, "category_disabled") }
            if (shouldStopActive) {
                stopActiveOnlyInternal(reason = "category_disabled", nextEventState = null)
            }
        }
    }

    fun getStatus(): EngineStatus = synchronized(lock) {
        EngineStatus(
            ready = isReady,
            initializing = isInitializing,
            unavailableReason = unavailableReason,
        )
    }

    /**
     * Marks an already-seen, hydrated, or self-sent event as completed so duplicate
     * Realtime/FCM deliveries remain silent.
     */
    fun markEventAnnounced(eventId: String, timestampMs: Long = System.currentTimeMillis()) {
        if (eventId.isBlank() || timestampMs <= 0L) return
        synchronized(lock) {
            setEventStateLocked(eventId, EventState.COMPLETED, timestampMs, keepAttempts = false)
            persistCompletedDedupLocked(System.currentTimeMillis())
        }
    }

    /**
     * In-memory cancellation when deselecting/switching rides in the UI.
     * NEVER persists the ride to `ended_rides_json` so active rides stay eligible for alerts.
     */
    fun cancelRideSpeech(rideId: String) {
        if (rideId.isBlank()) return
        mainHandler.post {
            var shouldStopActive = false
            val removed = mutableListOf<QueuedSpeech>()
            synchronized(lock) {
                val iterator = queue.iterator()
                while (iterator.hasNext()) {
                    val item = iterator.next()
                    if (item.rideId == rideId) {
                        iterator.remove()
                        removePendingEventStateLocked(item.eventId)
                        initRecoveryAttemptsByEventId.remove(item.eventId)
                        removed.add(item)
                    }
                }
                if (activeSpeech?.rideId == rideId) {
                    shouldStopActive = true
                }
                if (queue.isEmpty()) {
                    cancelScheduledInitRetryLocked()
                }
            }
            removed.forEach { it.onComplete?.invoke(false, "cancelled") }
            if (shouldStopActive) {
                stopActiveOnlyInternal(reason = "cancelled", nextEventState = EventState.CANCELLED)
            }
        }
    }

    /**
     * Marks a ride as genuinely ended/cancelled/left/removed and cancels its pending/active speech.
     */
    fun markRideEnded(rideId: String) {
        if (rideId.isBlank()) return
        synchronized(lock) {
            recordEndedRideLocked(rideId)
        }
        mainHandler.post {
            var shouldStopActive = false
            val removed = mutableListOf<QueuedSpeech>()
            synchronized(lock) {
                val iterator = queue.iterator()
                while (iterator.hasNext()) {
                    val item = iterator.next()
                    if (item.rideId == rideId) {
                        iterator.remove()
                        setEventStateLocked(item.eventId, EventState.CANCELLED, System.currentTimeMillis(), keepAttempts = true)
                        initRecoveryAttemptsByEventId.remove(item.eventId)
                        removed.add(item)
                    }
                }
                if (activeSpeech?.rideId == rideId) {
                    shouldStopActive = true
                }
                if (queue.isEmpty()) {
                    cancelScheduledInitRetryLocked()
                }
            }
            removed.forEach { it.onComplete?.invoke(false, "ride_ended") }
            if (shouldStopActive) {
                stopActiveOnlyInternal(reason = "ride_ended", nextEventState = EventState.CANCELLED)
            }
        }
    }

    /**
     * Backwards-compatible alias mapped to safe in-memory cancellation (never blacklists active rides).
     */
    fun clearRide(rideId: String) {
        cancelRideSpeech(rideId)
    }

    /**
     * Removes a specific resolved/cancelled event from queued/active speech without touching
     * unrelated alerts.
     */
    fun cancelEvent(eventId: String) {
        val safeEventId = eventId.trim()
        if (safeEventId.isEmpty()) return
        mainHandler.post {
            var shouldStopActive = false
            val removed = mutableListOf<QueuedSpeech>()
            val nowMs = System.currentTimeMillis()
            synchronized(lock) {
                setEventStateLocked(safeEventId, EventState.CANCELLED, nowMs, keepAttempts = true)
                val iterator = queue.iterator()
                while (iterator.hasNext()) {
                    val item = iterator.next()
                    if (item.eventId == safeEventId) {
                        iterator.remove()
                        removed.add(item)
                    }
                }
                initRecoveryAttemptsByEventId.remove(safeEventId)
                if (activeSpeech?.eventId == safeEventId) {
                    shouldStopActive = true
                }
                if (queue.isEmpty()) {
                    cancelScheduledInitRetryLocked()
                }
            }
            removed.forEach { it.onComplete?.invoke(false, "cancelled") }
            if (shouldStopActive) {
                stopActiveOnlyInternal(reason = "cancelled", nextEventState = EventState.CANCELLED)
            }
        }
    }

    /**
     * Stops active speech, clears in-memory queues/dedup/ended-ride state, and disables
     * background native announcements on sign-out so a previous user's FCM token cannot
     * speak on a shared device.
     */
    fun clearForSignOut() {
        synchronized(lock) {
            prefs.edit()
                .putBoolean(KEY_ENABLED, false)
                .remove(KEY_DEDUP_MAP)
                .remove(KEY_ENDED_RIDES)
                .apply()
            eventStates.clear()
            initRecoveryAttemptsByEventId.clear()
            cancelScheduledInitRetryLocked()
        }
        mainHandler.post {
            stopInternal(reason = "cancelled", markEventsCancelled = false)
            shutdownTtsInternal(resetBackoff = true)
        }
    }

    /**
     * Speaks an announcement requested by the JS coordinator. Authoritatively enforces
     * settings, timestamp validity, ended-ride check, cross-channel dedup, chat voice
     * recording coexistence, audio focus, and atomic priority preemption.
     */
    fun speakFromBridge(
        utteranceId: String,
        rideId: String,
        eventId: String,
        kind: String,
        text: String,
        priority: Int,
        interrupt: Boolean,
        createdAtMs: Long,
        onComplete: (spoken: Boolean, reason: String?) -> Unit,
    ) {
        val cleanText = text.trim()
        if (cleanText.isEmpty()) {
            onComplete(false, "empty_text")
            return
        }

        val safeKind = kind.trim().lowercase(Locale.US)
        val settings = getSettings()
        if (!isAllowedBySettings(safeKind, settings)) {
            onComplete(false, if (!settings.enabled) "master_disabled" else "category_disabled")
            return
        }

        val nowMs = System.currentTimeMillis()
        val ttlMs = staleTtlMs(safeKind)
        if (!isValidEventTimestamp(createdAtMs, nowMs, ttlMs)) {
            onComplete(false, if (createdAtMs <= 0L || createdAtMs - nowMs > MAX_FUTURE_SKEW_MS) "invalid_timestamp" else "stale_event")
            return
        }

        val safeEventId = eventId.trim()
        val safeRideId = rideId.trim()
        if (WaylineVoicePlugin.isRecordingActive) {
            onComplete(false, "chat_recording_active")
            return
        }

        synchronized(lock) {
            if (safeRideId.isNotEmpty() && isRideEndedLocked(safeRideId)) {
                onComplete(false, "ride_ended")
                return
            }
            if (safeEventId.isNotEmpty()) {
                val rejection = claimEventForSpeechLocked(safeEventId, nowMs)
                if (rejection != null) {
                    onComplete(false, rejection)
                    return
                }
            }
        }

        val resolvedId = utteranceId.ifBlank { "gr-native-${UUID.randomUUID()}" }
        val request = QueuedSpeech(
            utteranceId = resolvedId,
            rideId = safeRideId,
            eventId = safeEventId,
            kind = safeKind,
            text = cleanText,
            priority = priority.coerceIn(1, 4),
            createdAtMs = createdAtMs,
            expiresAtMs = createdAtMs + ttlMs,
            onComplete = onComplete,
        )

        mainHandler.post {
            enqueueAndProcess(request, forceInterrupt = interrupt)
        }
    }

    /**
     * Announces a Group Ride alert or ride-start update received directly from FCM.
     * Safe to call even when the WebView is inactive. Never throws.
     */
    fun announceFromPush(
        rideId: String?,
        eventId: String?,
        kind: String?,
        riderName: String?,
        riderCount: Int?,
        createdAtMs: Long,
    ): Boolean {
        return try {
            val safeRideId = rideId?.trim().orEmpty()
            val safeEventId = eventId?.trim().orEmpty()
            val safeKind = kind?.trim()?.lowercase(Locale.US).orEmpty()
            if (safeRideId.isEmpty() || safeEventId.isEmpty() || safeKind.isEmpty()) {
                return false
            }

            val settings = getSettings()
            if (!isAllowedBySettings(safeKind, settings)) return false

            val nowMs = System.currentTimeMillis()
            val ttlMs = staleTtlMs(safeKind)
            if (!isValidEventTimestamp(createdAtMs, nowMs, ttlMs)) return false

            if (WaylineVoicePlugin.isRecordingActive) return false

            val spokenText = formatSpokenText(safeKind, riderName, riderCount) ?: return false

            synchronized(lock) {
                if (isRideEndedLocked(safeRideId)) return false
                val rejection = claimEventForSpeechLocked(safeEventId, nowMs)
                if (rejection != null) return false
            }

            val priority = priorityForKind(safeKind)
            val request = QueuedSpeech(
                utteranceId = "gr-push-${UUID.randomUUID()}",
                rideId = safeRideId,
                eventId = safeEventId,
                kind = safeKind,
                text = spokenText,
                priority = priority,
                createdAtMs = createdAtMs,
                expiresAtMs = createdAtMs + ttlMs,
                onComplete = null,
            )

            mainHandler.post {
                enqueueAndProcess(request, forceInterrupt = false)
            }
            true
        } catch (_: Exception) {
            false
        }
    }

    fun stop() {
        mainHandler.post {
            stopInternal(reason = "stopped", markEventsCancelled = true)
        }
    }

    fun shutdown() {
        mainHandler.post {
            stopInternal(reason = "shutdown", markEventsCancelled = false)
            shutdownTtsInternal(resetBackoff = true)
        }
    }

    private fun enqueueAndProcess(request: QueuedSpeech, forceInterrupt: Boolean) {
        val settings = getSettings()
        if (!isAllowedBySettings(request.kind, settings)) {
            synchronized(lock) {
                removePendingEventStateLocked(request.eventId)
            }
            request.onComplete?.invoke(false, if (!settings.enabled) "master_disabled" else "category_disabled")
            return
        }

        if (request.rideId.isNotEmpty() && synchronized(lock) { isRideEndedLocked(request.rideId) }) {
            synchronized(lock) {
                setEventStateLocked(request.eventId, EventState.CANCELLED, System.currentTimeMillis(), keepAttempts = true)
            }
            request.onComplete?.invoke(false, "ride_ended")
            return
        }

        if (WaylineVoicePlugin.isRecordingActive) {
            synchronized(lock) {
                setEventStateLocked(request.eventId, EventState.FAILED, System.currentTimeMillis(), keepAttempts = true)
            }
            request.onComplete?.invoke(false, "chat_recording_active")
            return
        }

        val superseded = mutableListOf<QueuedSpeech>()
        val interruptedActive: QueuedSpeech?

        synchronized(lock) {
            // If an SOS arrives, drop strictly lower-priority queued items while keeping equal-priority SOS.
            if (request.priority >= PRIORITY_SOS) {
                val iterator = queue.iterator()
                while (iterator.hasNext()) {
                    val item = iterator.next()
                    if (item.priority < request.priority) {
                        iterator.remove()
                        setEventStateLocked(item.eventId, EventState.CANCELLED, System.currentTimeMillis(), keepAttempts = true)
                        superseded.add(item)
                    }
                }
            }

            val current = activeSpeech
            val highestQueuedPriority = queue.firstOrNull()?.priority ?: 0
            val shouldInterrupt = current != null &&
                request.priority >= highestQueuedPriority &&
                (request.priority > current.priority || (forceInterrupt && request.priority >= current.priority))

            if (shouldInterrupt) {
                queue.add(0, request)
                interruptedActive = current
                activeSpeech = null
                if (current != null && current.eventId.isNotEmpty()) {
                    setEventStateLocked(current.eventId, EventState.CANCELLED, System.currentTimeMillis(), keepAttempts = true)
                }
            } else {
                insertSortedLocked(request)
                interruptedActive = null
            }
        }

        superseded.forEach { it.onComplete?.invoke(false, "superseded_by_sos") }

        if (interruptedActive != null) {
            try {
                tts?.stop()
            } catch (_: Exception) {
                // Ignore transient TTS stop errors.
            }
            interruptedActive.onComplete?.invoke(false, "interrupted")
        }

        if (!ensureTtsInitialized()) {
            val nowMs = System.currentTimeMillis()
            val reason = synchronized(lock) { unavailableReason ?: "tts_unavailable" }
            val dropped = synchronized(lock) {
                val (retained, rejected) = retainRecoverableHighPriorityLocked(
                    nowMs = nowMs,
                    settings = getSettings(),
                    incrementAttempt = false,
                )
                queue.clear()
                queue.addAll(retained)
                rejected.forEach { item ->
                    if (item.eventId.isNotEmpty()) {
                        setEventStateLocked(item.eventId, EventState.FAILED, nowMs, keepAttempts = true)
                        initRecoveryAttemptsByEventId.remove(item.eventId)
                    }
                }
                if (queue.isNotEmpty()) {
                    scheduleInitRetryLocked(nowMs)
                } else {
                    cancelScheduledInitRetryLocked()
                }
                rejected
            }
            dropped.forEach { it.onComplete?.invoke(false, reason) }
            return
        }

        drainQueueInternal()
    }

    private fun ensureTtsInitialized(): Boolean {
        val myGeneration: Long
        synchronized(lock) {
            if (tts != null && (isReady || isInitializing)) {
                return true
            }
            val nowMs = System.currentTimeMillis()
            if (nextInitRetryAtMs > 0L && nowMs < nextInitRetryAtMs) {
                if (unavailableReason == null) {
                    unavailableReason = "tts_init_backoff"
                }
                return false
            }
            myGeneration = ++engineGeneration
            isInitializing = true
            isReady = false
            unavailableReason = null
        }

        return try {
            val instance = TextToSpeech(appContext) { status ->
                mainHandler.post {
                    handleTtsInit(myGeneration, status)
                }
            }
            instance.setAudioAttributes(audioAttributes)
            instance.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                override fun onStart(utteranceId: String?) {
                    // No-op.
                }

                override fun onDone(utteranceId: String?) {
                    mainHandler.post {
                        if (!isCurrentGeneration(myGeneration)) return@post
                        completeActiveUtterance(utteranceId, spoken = true, reason = null)
                    }
                }

                @Deprecated("Deprecated in Java")
                override fun onError(utteranceId: String?) {
                    mainHandler.post {
                        if (!isCurrentGeneration(myGeneration)) return@post
                        completeActiveUtterance(utteranceId, spoken = false, reason = "tts_error")
                    }
                }

                override fun onError(utteranceId: String?, errorCode: Int) {
                    mainHandler.post {
                        if (!isCurrentGeneration(myGeneration)) return@post
                        completeActiveUtterance(
                            utteranceId,
                            spoken = false,
                            reason = "tts_error_$errorCode"
                        )
                    }
                }
            })
            synchronized(lock) {
                if (myGeneration == engineGeneration) {
                    tts = instance
                } else {
                    shutdownEngineQuietly(instance)
                    return false
                }
            }
            true
        } catch (_: Exception) {
            handleInitFailure(myGeneration, "tts_init_failed", engineToRelease = null)
            false
        }
    }

    private fun isCurrentGeneration(gen: Long): Boolean = synchronized(lock) {
        gen == engineGeneration
    }

    private fun handleTtsInit(gen: Long, status: Int) {
        val engine = synchronized(lock) {
            if (gen != engineGeneration) return
            isInitializing = false
            tts
        }

        if (status != TextToSpeech.SUCCESS || engine == null) {
            handleInitFailure(gen, "tts_init_failed", engineToRelease = engine)
            return
        }

        // Do not finish initializing/draining if user disabled voice while TTS was binding.
        if (!getSettings().enabled) {
            val dropped = synchronized(lock) {
                val snapshot = queue.toList()
                queue.clear()
                snapshot.forEach { removePendingEventStateLocked(it.eventId) }
                snapshot
            }
            shutdownTtsInternal(resetBackoff = false)
            dropped.forEach { it.onComplete?.invoke(false, "master_disabled") }
            return
        }

        val languageResult = try {
            val preferred = engine.setLanguage(Locale.getDefault())
            if (isLanguageUsable(preferred)) {
                preferred
            } else {
                engine.setLanguage(Locale.US)
            }
        } catch (_: Exception) {
            TextToSpeech.LANG_NOT_SUPPORTED
        }

        if (!isLanguageUsable(languageResult)) {
            handleInitFailure(gen, "missing_language_data", engineToRelease = engine)
            return
        }

        synchronized(lock) {
            if (gen != engineGeneration) {
                shutdownEngineQuietly(engine)
                return
            }
            isReady = true
            unavailableReason = null
            initFailureCount = 0
            nextInitRetryAtMs = 0L
            cancelScheduledInitRetryLocked()
        }
        drainQueueInternal()
    }

    private fun handleInitFailure(gen: Long, reason: String, engineToRelease: TextToSpeech?) {
        val nowMs = System.currentTimeMillis()
        val settings = getSettings()
        val dropped: List<QueuedSpeech>
        synchronized(lock) {
            if (gen != engineGeneration) {
                shutdownEngineQuietly(engineToRelease)
                return
            }
            tts = null
            isReady = false
            isInitializing = false
            unavailableReason = reason
            initFailureCount += 1
            val backoffIndex = (initFailureCount - 1).coerceIn(0, INIT_RETRY_BACKOFF_MS.lastIndex)
            nextInitRetryAtMs = nowMs + INIT_RETRY_BACKOFF_MS[backoffIndex]

            val (retained, rejected) = retainRecoverableHighPriorityLocked(
                nowMs = nowMs,
                settings = settings,
                incrementAttempt = true,
            )
            queue.clear()
            queue.addAll(retained)
            rejected.forEach { item ->
                if (item.eventId.isNotEmpty()) {
                    setEventStateLocked(item.eventId, EventState.FAILED, nowMs, keepAttempts = true)
                    initRecoveryAttemptsByEventId.remove(item.eventId)
                }
            }
            if (queue.isNotEmpty()) {
                scheduleInitRetryLocked(nowMs)
            } else {
                cancelScheduledInitRetryLocked()
            }
            dropped = rejected
        }
        shutdownEngineQuietly(engineToRelease)
        abandonAudioFocus()
        dropped.forEach { it.onComplete?.invoke(false, reason) }
    }

    /**
     * Retains only eligible non-expired SOS/Help announcements across TTS initialization
     * failures while dropping low-priority, expired, disabled, ended-ride, cancelled,
     * completed, or retry-exhausted items. Retained items remain in `EventState.QUEUED`
     * so duplicate FCM/WebView deliveries cannot double-speak.
     */
    private fun retainRecoverableHighPriorityLocked(
        nowMs: Long,
        settings: VoiceSettings,
        incrementAttempt: Boolean,
    ): Pair<List<QueuedSpeech>, List<QueuedSpeech>> {
        if (!settings.enabled) {
            return emptyList<QueuedSpeech>() to queue.toList()
        }
        val retained = mutableListOf<QueuedSpeech>()
        val rejected = mutableListOf<QueuedSpeech>()
        for (item in queue) {
            val state = eventStates[item.eventId]?.state
            val previousAttempts = initRecoveryAttemptsByEventId[item.eventId] ?: 0
            val nextAttempts = if (incrementAttempt && item.eventId.isNotEmpty()) {
                previousAttempts + 1
            } else {
                previousAttempts
            }
            val eligible =
                item.priority >= PRIORITY_HELP &&
                    isAllowedBySettings(item.kind, settings) &&
                    nowMs <= item.expiresAtMs &&
                    (item.rideId.isEmpty() || !isRideEndedLocked(item.rideId)) &&
                    state != EventState.CANCELLED &&
                    state != EventState.COMPLETED &&
                    nextAttempts <= MAX_INIT_RECOVERY_ATTEMPTS

            if (eligible) {
                if (item.eventId.isNotEmpty()) {
                    initRecoveryAttemptsByEventId[item.eventId] = nextAttempts
                    setEventStateLocked(item.eventId, EventState.QUEUED, nowMs, keepAttempts = true)
                }
                retained.add(item)
            } else {
                rejected.add(item)
            }
        }
        retained.sortWith(compareByDescending<QueuedSpeech> { it.priority }.thenBy { it.createdAtMs })
        return retained to rejected
    }

    private fun scheduleInitRetryLocked(nowMs: Long) {
        if (!prefs.getBoolean(KEY_ENABLED, false) || queue.isEmpty()) {
            cancelScheduledInitRetryLocked()
            return
        }
        val latestExpiryMs = queue.maxOfOrNull { it.expiresAtMs } ?: return
        val delayMs = (nextInitRetryAtMs - nowMs).coerceAtLeast(MIN_INIT_RETRY_DELAY_MS)
        if (nowMs + delayMs > latestExpiryMs) {
            // Every pending item will have expired before the retry backoff completes.
            val expired = queue.toList()
            queue.clear()
            expired.forEach { item ->
                if (item.eventId.isNotEmpty()) {
                    setEventStateLocked(item.eventId, EventState.CANCELLED, nowMs, keepAttempts = true)
                    initRecoveryAttemptsByEventId.remove(item.eventId)
                }
            }
            cancelScheduledInitRetryLocked()
            mainHandler.post {
                expired.forEach { it.onComplete?.invoke(false, "stale_event") }
            }
            return
        }
        if (scheduledInitRetryRunnable != null) {
            return
        }
        val runnable = Runnable {
            runScheduledInitRetry()
        }
        scheduledInitRetryRunnable = runnable
        mainHandler.postDelayed(runnable, delayMs)
    }

    private fun cancelScheduledInitRetry() {
        synchronized(lock) {
            cancelScheduledInitRetryLocked()
        }
    }

    private fun cancelScheduledInitRetryLocked() {
        val existing = scheduledInitRetryRunnable ?: return
        scheduledInitRetryRunnable = null
        mainHandler.removeCallbacks(existing)
    }

    private fun runScheduledInitRetry() {
        val nowMs = System.currentTimeMillis()
        val settings = getSettings()
        val dropped = mutableListOf<Pair<QueuedSpeech, String>>()
        val shouldAttemptInit: Boolean

        synchronized(lock) {
            scheduledInitRetryRunnable = null
            if (!settings.enabled) {
                val snapshot = queue.toList()
                queue.clear()
                snapshot.forEach {
                    removePendingEventStateLocked(it.eventId)
                    initRecoveryAttemptsByEventId.remove(it.eventId)
                    dropped.add(it to "master_disabled")
                }
                shouldAttemptInit = false
            } else {
                val iterator = queue.iterator()
                while (iterator.hasNext()) {
                    val item = iterator.next()
                    val state = eventStates[item.eventId]?.state
                    when {
                        !isAllowedBySettings(item.kind, settings) -> {
                            iterator.remove()
                            removePendingEventStateLocked(item.eventId)
                            initRecoveryAttemptsByEventId.remove(item.eventId)
                            dropped.add(item to "category_disabled")
                        }
                        nowMs > item.expiresAtMs -> {
                            iterator.remove()
                            setEventStateLocked(item.eventId, EventState.CANCELLED, nowMs, keepAttempts = true)
                            initRecoveryAttemptsByEventId.remove(item.eventId)
                            dropped.add(item to "stale_event")
                        }
                        item.rideId.isNotEmpty() && isRideEndedLocked(item.rideId) -> {
                            iterator.remove()
                            setEventStateLocked(item.eventId, EventState.CANCELLED, nowMs, keepAttempts = true)
                            initRecoveryAttemptsByEventId.remove(item.eventId)
                            dropped.add(item to "ride_ended")
                        }
                        state == EventState.CANCELLED || state == EventState.COMPLETED -> {
                            iterator.remove()
                            initRecoveryAttemptsByEventId.remove(item.eventId)
                        }
                    }
                }
                shouldAttemptInit = queue.isNotEmpty()
            }
        }

        dropped.forEach { (item, reason) -> item.onComplete?.invoke(false, reason) }

        if (!shouldAttemptInit) return

        if (ensureTtsInitialized()) {
            drainQueueInternal()
        } else {
            synchronized(lock) {
                if (queue.isNotEmpty()) {
                    scheduleInitRetryLocked(System.currentTimeMillis())
                }
            }
        }
    }

    private fun drainQueueInternal() {
        val engine = synchronized(lock) {
            if (!isReady || tts == null || activeSpeech != null) return
            if (audioFocusState == AudioFocusState.LOST_TRANSIENT ||
                audioFocusState == AudioFocusState.DELAYED
            ) {
                return
            }
            tts
        } ?: return

        val settings = getSettings()
        val nowMs = System.currentTimeMillis()
        val rejected = mutableListOf<Pair<QueuedSpeech, String>>()

        val next = synchronized(lock) {
            var candidate: QueuedSpeech? = null
            val iterator = queue.iterator()
            while (iterator.hasNext()) {
                val item = iterator.next()
                iterator.remove()
                when {
                    !isAllowedBySettings(item.kind, settings) -> {
                        removePendingEventStateLocked(item.eventId)
                        rejected.add(item to if (!settings.enabled) "master_disabled" else "category_disabled")
                    }
                    nowMs > item.expiresAtMs -> {
                        setEventStateLocked(item.eventId, EventState.CANCELLED, nowMs, keepAttempts = true)
                        rejected.add(item to "stale_event")
                    }
                    item.rideId.isNotEmpty() && isRideEndedLocked(item.rideId) -> {
                        setEventStateLocked(item.eventId, EventState.CANCELLED, nowMs, keepAttempts = true)
                        rejected.add(item to "ride_ended")
                    }
                    WaylineVoicePlugin.isRecordingActive -> {
                        setEventStateLocked(item.eventId, EventState.FAILED, nowMs, keepAttempts = true)
                        rejected.add(item to "chat_recording_active")
                    }
                    else -> {
                        candidate = item
                        break
                    }
                }
            }
            if (candidate != null) {
                activeSpeech = candidate
                if (candidate.eventId.isNotEmpty()) {
                    setEventStateLocked(candidate.eventId, EventState.SPEAKING, nowMs, keepAttempts = true)
                }
            }
            candidate
        }

        rejected.forEach { (item, reason) ->
            item.onComplete?.invoke(false, reason)
        }

        if (next == null) {
            abandonAudioFocus()
            return
        }

        val focusOutcome = requestAudioFocus()
        when (focusOutcome) {
            AudioFocusState.GRANTED, AudioFocusState.DUCKED -> {
                // Safe to proceed with playback.
            }
            AudioFocusState.DELAYED -> {
                // Put utterance back at the front and wait for AUDIOFOCUS_GAIN.
                synchronized(lock) {
                    if (activeSpeech?.utteranceId == next.utteranceId) {
                        activeSpeech = null
                    }
                    queue.add(0, next)
                    if (next.eventId.isNotEmpty()) {
                        setEventStateLocked(next.eventId, EventState.QUEUED, System.currentTimeMillis(), keepAttempts = true)
                    }
                }
                return
            }
            else -> {
                // Focus denied: never speak as though granted.
                synchronized(lock) {
                    if (activeSpeech?.utteranceId == next.utteranceId) {
                        activeSpeech = null
                    }
                    if (next.eventId.isNotEmpty()) {
                        setEventStateLocked(next.eventId, EventState.FAILED, System.currentTimeMillis(), keepAttempts = true)
                    }
                }
                next.onComplete?.invoke(false, "audio_focus_lost")
                // Still check remaining queue? No, focus is denied right now.
                val remaining = synchronized(lock) {
                    val snapshot = queue.toList()
                    queue.clear()
                    snapshot.forEach { item ->
                        if (item.eventId.isNotEmpty()) {
                            setEventStateLocked(item.eventId, EventState.FAILED, System.currentTimeMillis(), keepAttempts = true)
                        }
                    }
                    snapshot
                }
                remaining.forEach { it.onComplete?.invoke(false, "audio_focus_lost") }
                return
            }
        }

        val utteranceVolume = synchronized(lock) {
            resolveUtteranceVolume(next.priority, focusOutcome).also {
                lastUtteranceVolume = it
            }
        }
        val params = Bundle().apply {
            putString(TextToSpeech.Engine.KEY_PARAM_UTTERANCE_ID, next.utteranceId)
            putFloat(TextToSpeech.Engine.KEY_PARAM_VOLUME, utteranceVolume)
        }

        val speakResult = try {
            engine.speak(next.text, TextToSpeech.QUEUE_FLUSH, params, next.utteranceId)
        } catch (_: Exception) {
            TextToSpeech.ERROR
        }

        if (speakResult != TextToSpeech.SUCCESS) {
            completeActiveUtterance(next.utteranceId, spoken = false, reason = "tts_speak_failed")
        }
    }

    private fun handleAudioFocusChange(focusChange: Int) {
        when (focusChange) {
            AudioManager.AUDIOFOCUS_GAIN -> {
                synchronized(lock) {
                    audioFocusState = AudioFocusState.GRANTED
                    lastUtteranceVolume = NORMAL_TTS_VOLUME
                }
                drainQueueInternal()
            }
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK -> {
                // Real per-utterance ducking policy: upcoming utterances reduce KEY_PARAM_VOLUME
                // while DUCKED and restore 1.0f on AUDIOFOCUS_GAIN. Active utterances are not
                // stopped/restarted because Android TTS cannot mutate gain mid-utterance safely.
                // SOS and Help retain higher audibility (0.7f) and are never cleared.
                synchronized(lock) {
                    if (audioFocusState == AudioFocusState.GRANTED || audioFocusState == AudioFocusState.NONE) {
                        audioFocusState = AudioFocusState.DUCKED
                    }
                }
            }
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> {
                val interrupted: QueuedSpeech?
                val nowMs = System.currentTimeMillis()
                synchronized(lock) {
                    audioFocusState = AudioFocusState.LOST_TRANSIENT
                    interrupted = activeSpeech
                    activeSpeech = null
                    // Retain eligible non-expired high-priority alerts (SOS/Help) across transient loss.
                    if (interrupted != null && interrupted.priority >= PRIORITY_HELP && nowMs <= interrupted.expiresAtMs) {
                        queue.add(0, interrupted)
                        if (interrupted.eventId.isNotEmpty()) {
                            setEventStateLocked(interrupted.eventId, EventState.QUEUED, nowMs, keepAttempts = true)
                        }
                    } else if (interrupted != null && interrupted.eventId.isNotEmpty()) {
                        setEventStateLocked(interrupted.eventId, EventState.FAILED, nowMs, keepAttempts = true)
                    }
                    // Prune expired items from queue while waiting to regain focus.
                    val iterator = queue.iterator()
                    while (iterator.hasNext()) {
                        val item = iterator.next()
                        if (nowMs > item.expiresAtMs) {
                            iterator.remove()
                            setEventStateLocked(item.eventId, EventState.CANCELLED, nowMs, keepAttempts = true)
                        }
                    }
                }
                try {
                    tts?.stop()
                } catch (_: Exception) {
                    // Ignore transient TTS stop errors.
                }
                if (interrupted != null && interrupted.priority < PRIORITY_HELP) {
                    interrupted.onComplete?.invoke(false, "audio_focus_lost")
                }
            }
            AudioManager.AUDIOFOCUS_LOSS -> {
                synchronized(lock) {
                    audioFocusState = AudioFocusState.LOST_PERMANENT
                }
                // Permanent focus loss stops active speech and clears pending items so unrelated
                // permanent interruptions never unexpectedly resume later.
                stopInternal(reason = "audio_focus_lost", markEventsCancelled = false)
            }
        }
    }

    private fun completeActiveUtterance(utteranceId: String?, spoken: Boolean, reason: String?) {
        val nowMs = System.currentTimeMillis()
        val finished = synchronized(lock) {
            val current = activeSpeech ?: return
            if (utteranceId != null && current.utteranceId != utteranceId) return
            activeSpeech = null
            if (current.eventId.isNotEmpty()) {
                initRecoveryAttemptsByEventId.remove(current.eventId)
                if (spoken) {
                    setEventStateLocked(current.eventId, EventState.COMPLETED, nowMs, keepAttempts = true)
                    persistCompletedDedupLocked(nowMs)
                } else {
                    setEventStateLocked(current.eventId, EventState.FAILED, nowMs, keepAttempts = true)
                }
            }
            current
        }

        finished.onComplete?.invoke(spoken, reason)

        val hasMore = synchronized(lock) { queue.isNotEmpty() }
        if (hasMore) {
            drainQueueInternal()
        } else {
            abandonAudioFocus()
        }
    }

    private fun stopActiveOnlyInternal(reason: String, nextEventState: EventState?) {
        val nowMs = System.currentTimeMillis()
        val interrupted = synchronized(lock) {
            val old = activeSpeech
            activeSpeech = null
            if (old != null && old.eventId.isNotEmpty()) {
                if (nextEventState != null) {
                    setEventStateLocked(old.eventId, nextEventState, nowMs, keepAttempts = true)
                } else {
                    removePendingEventStateLocked(old.eventId)
                }
            }
            old
        }
        try {
            tts?.stop()
        } catch (_: Exception) {
            // Ignore TTS stop errors.
        }
        interrupted?.onComplete?.invoke(false, reason)

        val hasMore = synchronized(lock) { queue.isNotEmpty() }
        if (hasMore) {
            drainQueueInternal()
        } else {
            abandonAudioFocus()
        }
    }

    private fun stopInternal(reason: String, markEventsCancelled: Boolean) {
        val nowMs = System.currentTimeMillis()
        val cleared = synchronized(lock) {
            val oldActive = activeSpeech
            activeSpeech = null
            val pending = queue.toList()
            queue.clear()
            val targetState = if (markEventsCancelled) EventState.CANCELLED else EventState.FAILED
            if (oldActive != null && oldActive.eventId.isNotEmpty()) {
                if (reason == "master_disabled" || reason == "shutdown") {
                    removePendingEventStateLocked(oldActive.eventId)
                } else {
                    setEventStateLocked(oldActive.eventId, targetState, nowMs, keepAttempts = true)
                }
            }
            pending.forEach { item ->
                if (item.eventId.isNotEmpty()) {
                    initRecoveryAttemptsByEventId.remove(item.eventId)
                    if (reason == "master_disabled" || reason == "shutdown") {
                        removePendingEventStateLocked(item.eventId)
                    } else {
                        setEventStateLocked(item.eventId, targetState, nowMs, keepAttempts = true)
                    }
                }
            }
            if (oldActive != null && oldActive.eventId.isNotEmpty()) {
                initRecoveryAttemptsByEventId.remove(oldActive.eventId)
            }
            cancelScheduledInitRetryLocked()
            oldActive to pending
        }
        try {
            tts?.stop()
        } catch (_: Exception) {
            // Ignore TTS stop errors.
        }
        abandonAudioFocus()
        cleared.first?.onComplete?.invoke(false, reason)
        cleared.second.forEach { it.onComplete?.invoke(false, reason) }
    }

    private fun shutdownTtsInternal(resetBackoff: Boolean) {
        val engine = synchronized(lock) {
            cancelScheduledInitRetryLocked()
            engineGeneration += 1
            val old = tts
            tts = null
            isReady = false
            isInitializing = false
            if (resetBackoff) {
                initFailureCount = 0
                nextInitRetryAtMs = 0L
                unavailableReason = null
            }
            old
        }
        shutdownEngineQuietly(engine)
        abandonAudioFocus()
    }

    private fun shutdownEngineQuietly(engine: TextToSpeech?) {
        if (engine == null) return
        try {
            engine.stop()
        } catch (_: Exception) {
            // Ignore TTS stop errors.
        }
        try {
            engine.shutdown()
        } catch (_: Exception) {
            // Ignore TTS shutdown errors.
        }
    }

    private fun requestAudioFocus(): AudioFocusState {
        val manager = audioManager ?: return AudioFocusState.GRANTED
        synchronized(lock) {
            if (audioFocusState == AudioFocusState.GRANTED || audioFocusState == AudioFocusState.DUCKED) {
                return audioFocusState
            }
        }
        return try {
            val result = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                val request = focusRequest ?: AudioFocusRequest.Builder(
                    AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK
                )
                    .setAudioAttributes(audioAttributes)
                    .setAcceptsDelayedFocusGain(true)
                    .setOnAudioFocusChangeListener(focusChangeListener, mainHandler)
                    .build()
                    .also { focusRequest = it }
                manager.requestAudioFocus(request)
            } else {
                @Suppress("DEPRECATION")
                manager.requestAudioFocus(
                    focusChangeListener,
                    AudioManager.STREAM_MUSIC,
                    AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK
                )
            }
            val newState = when (result) {
                AudioManager.AUDIOFOCUS_REQUEST_GRANTED -> AudioFocusState.GRANTED
                AudioManager.AUDIOFOCUS_REQUEST_DELAYED -> AudioFocusState.DELAYED
                else -> AudioFocusState.NONE
            }
            synchronized(lock) {
                audioFocusState = newState
            }
            newState
        } catch (_: Exception) {
            synchronized(lock) {
                audioFocusState = AudioFocusState.NONE
            }
            AudioFocusState.NONE
        }
    }

    private fun abandonAudioFocus() {
        val manager = audioManager
        val currentRequest: AudioFocusRequest?
        val hadFocus: Boolean
        synchronized(lock) {
            hadFocus = audioFocusState != AudioFocusState.NONE
            audioFocusState = AudioFocusState.NONE
            currentRequest = focusRequest
        }
        if (manager == null || !hadFocus) return
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                currentRequest?.let { manager.abandonAudioFocusRequest(it) }
            } else {
                @Suppress("DEPRECATION")
                manager.abandonAudioFocus(focusChangeListener)
            }
        } catch (_: Exception) {
            // Ignore audio focus abandonment failures.
        }
    }

    private fun insertSortedLocked(item: QueuedSpeech) {
        queue.add(item)
        queue.sortWith(compareByDescending<QueuedSpeech> { it.priority }.thenBy { it.createdAtMs })
    }

    private fun claimEventForSpeechLocked(eventId: String, nowMs: Long): String? {
        pruneEventStatesLocked(nowMs)
        val existing = eventStates[eventId]
        if (existing != null) {
            when (existing.state) {
                EventState.COMPLETED -> return "duplicate_event"
                EventState.QUEUED, EventState.SPEAKING -> return "in_progress"
                EventState.CANCELLED -> return "cancelled"
                EventState.FAILED -> {
                    if (existing.attempts >= MAX_PLAYBACK_ATTEMPTS) return "retry_exhausted"
                    if (nowMs - existing.lastAttemptAtMs < RETRY_COOLDOWN_MS) return "in_progress"
                }
            }
        }
        val attempts = (existing?.attempts ?: 0) + 1
        eventStates.remove(eventId)
        eventStates[eventId] = EventRecord(
            state = EventState.QUEUED,
            recordedAtMs = nowMs,
            attempts = attempts,
            lastAttemptAtMs = nowMs,
        )
        pruneEventStatesLocked(nowMs)
        return null
    }

    private fun setEventStateLocked(
        eventId: String,
        state: EventState,
        timestampMs: Long,
        keepAttempts: Boolean,
    ) {
        if (eventId.isEmpty()) return
        val existing = eventStates[eventId]
        val attempts = if (keepAttempts) {
            existing?.attempts ?: 0
        } else if (state == EventState.COMPLETED) {
            maxOf(existing?.attempts ?: 0, 1)
        } else {
            existing?.attempts ?: 0
        }
        eventStates.remove(eventId)
        eventStates[eventId] = EventRecord(
            state = state,
            recordedAtMs = timestampMs,
            attempts = attempts,
            lastAttemptAtMs = existing?.lastAttemptAtMs ?: timestampMs,
        )
        pruneEventStatesLocked(timestampMs)
    }

    private fun removePendingEventStateLocked(eventId: String) {
        val existing = eventStates[eventId] ?: return
        if (existing.state == EventState.QUEUED || existing.state == EventState.SPEAKING) {
            eventStates.remove(eventId)
        }
    }

    private fun pruneEventStatesLocked(nowMs: Long) {
        val iterator = eventStates.entries.iterator()
        while (iterator.hasNext()) {
            val entry = iterator.next()
            if (nowMs - entry.value.recordedAtMs > DEDUP_TTL_MS) {
                iterator.remove()
            }
        }
        while (eventStates.size > MAX_DEDUP_ENTRIES) {
            val firstKey = eventStates.keys.firstOrNull() ?: break
            eventStates.remove(firstKey)
        }
    }

    private fun hydrateCompletedDedupLocked(nowMs: Long) {
        val raw = prefs.getString(KEY_DEDUP_MAP, null) ?: return
        try {
            val parsed = JSONObject(raw)
            val entries = mutableListOf<Pair<String, Long>>()
            val keys = parsed.keys()
            while (keys.hasNext()) {
                val k = keys.next()
                val ts = parsed.optLong(k, 0L)
                if (ts > 0L && nowMs - ts <= DEDUP_TTL_MS) {
                    entries.add(k to ts)
                }
            }
            entries.sortedBy { it.second }.takeLast(MAX_DEDUP_ENTRIES).forEach { (k, ts) ->
                eventStates[k] = EventRecord(
                    state = EventState.COMPLETED,
                    recordedAtMs = ts,
                    attempts = 1,
                    lastAttemptAtMs = ts,
                )
            }
        } catch (_: Exception) {
            // Recover cleanly from malformed preferences JSON.
        }
    }

    private fun persistCompletedDedupLocked(nowMs: Long) {
        pruneEventStatesLocked(nowMs)
        val completed = eventStates.entries
            .filter { it.value.state == EventState.COMPLETED }
            .sortedByDescending { it.value.recordedAtMs }
            .take(MAX_DEDUP_ENTRIES)
        val out = JSONObject()
        completed.forEach { (id, record) -> out.put(id, record.recordedAtMs) }
        prefs.edit().putString(KEY_DEDUP_MAP, out.toString()).apply()
    }

    private fun isRideEndedLocked(rideId: String): Boolean {
        val raw = prefs.getString(KEY_ENDED_RIDES, null) ?: return false
        return try {
            val arr = JSONArray(raw)
            for (i in 0 until arr.length()) {
                if (arr.optString(i) == rideId) return true
            }
            false
        } catch (_: Exception) {
            false
        }
    }

    private fun recordEndedRideLocked(rideId: String) {
        val list = mutableListOf<String>()
        val raw = prefs.getString(KEY_ENDED_RIDES, null)
        if (raw != null) {
            try {
                val arr = JSONArray(raw)
                for (i in 0 until arr.length()) {
                    val value = arr.optString(i)
                    if (value.isNotBlank() && value != rideId) list.add(value)
                }
            } catch (_: Exception) {
                // Recover with a fresh list.
            }
        }
        list.add(rideId)
        val out = JSONArray()
        list.takeLast(MAX_ENDED_RIDES).forEach { out.put(it) }
        prefs.edit().putString(KEY_ENDED_RIDES, out.toString()).apply()
    }

    companion object {
        private const val PREFS_NAME = "wayline_group_ride_voice_prefs"
        private const val KEY_ENABLED = "enabled"
        private const val KEY_ALERTS_ENABLED = "alerts_enabled"
        private const val KEY_STATUS_ENABLED = "status_enabled"
        private const val KEY_DEDUP_MAP = "dedup_ids_json"
        private const val KEY_ENDED_RIDES = "ended_rides_json"

        private const val MAX_DEDUP_ENTRIES = 256
        private const val DEDUP_TTL_MS = 30 * 60 * 1000L
        private const val MAX_ENDED_RIDES = 20
        private const val MAX_FUTURE_SKEW_MS = 30_000L
        private const val MAX_PLAYBACK_ATTEMPTS = 2
        private const val RETRY_COOLDOWN_MS = 1_000L
        private const val MAX_INIT_RECOVERY_ATTEMPTS = 6
        private const val MIN_INIT_RETRY_DELAY_MS = 1_000L

        private const val NORMAL_TTS_VOLUME = 1.0f
        private const val DUCKED_TTS_VOLUME = 0.25f
        private const val EMERGENCY_DUCKED_TTS_VOLUME = 0.7f

        private val INIT_RETRY_BACKOFF_MS = longArrayOf(5_000L, 15_000L, 30_000L)

        private const val PRIORITY_SOS = 4
        private const val PRIORITY_HELP = 3
        private const val PRIORITY_ALERT = 2
        private const val PRIORITY_STATUS = 1

        private fun resolveUtteranceVolume(priority: Int, focusState: AudioFocusState): Float {
            if (focusState != AudioFocusState.DUCKED) return NORMAL_TTS_VOLUME
            return if (priority >= PRIORITY_HELP) EMERGENCY_DUCKED_TTS_VOLUME else DUCKED_TTS_VOLUME
        }

        private val COORDINATE_PAIR_REGEX = Regex("(-?\\d{1,3}\\.\\d{2,})\\s*[,;/]\\s*(-?\\d{1,3}\\.\\d{2,})")
        private val LONG_DECIMAL_REGEX = Regex("-?\\d{1,3}\\.\\d{4,}")
        private val EMAIL_REGEX = Regex("\\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\\.[A-Z]{2,}\\b", RegexOption.IGNORE_CASE)
        private val URL_REGEX = Regex("\\bhttps?://\\S+", RegexOption.IGNORE_CASE)
        private val CONTROL_CHARS_REGEX = Regex("[\\u0000-\\u001F\\u007F]")

        @Volatile
        private var instance: GroupRideVoiceAnnouncer? = null

        fun getInstance(context: Context): GroupRideVoiceAnnouncer {
            return instance ?: synchronized(this) {
                instance ?: GroupRideVoiceAnnouncer(context.applicationContext).also {
                    instance = it
                }
            }
        }

        private fun isLanguageUsable(result: Int): Boolean {
            return result == TextToSpeech.LANG_AVAILABLE ||
                result == TextToSpeech.LANG_COUNTRY_AVAILABLE ||
                result == TextToSpeech.LANG_COUNTRY_VAR_AVAILABLE
        }

        private fun isValidEventTimestamp(createdAtMs: Long, nowMs: Long, ttlMs: Long): Boolean {
            if (createdAtMs <= 0L) return false
            if (nowMs - createdAtMs > ttlMs) return false
            if (createdAtMs - nowMs > MAX_FUTURE_SKEW_MS) return false
            return true
        }

        private fun isAlertKind(kind: String): Boolean {
            return kind == "fuel" || kind == "break" || kind == "help" || kind == "sos"
        }

        private fun isAllowedBySettings(kind: String, settings: VoiceSettings): Boolean {
            if (!settings.enabled) return false
            return if (isAlertKind(kind)) settings.alertsEnabled else settings.statusEnabled
        }

        private fun priorityForKind(kind: String): Int = when (kind) {
            "sos" -> PRIORITY_SOS
            "help" -> PRIORITY_HELP
            "fuel", "break" -> PRIORITY_ALERT
            else -> PRIORITY_STATUS
        }

        private fun staleTtlMs(kind: String): Long = when (kind) {
            "sos" -> 300_000L
            "help" -> 180_000L
            "fuel", "break" -> 90_000L
            else -> 60_000L
        }

        private fun isLikelyCoordinatePair(firstRaw: String, secondRaw: String): Boolean {
            val first = firstRaw.toDoubleOrNull() ?: return false
            val second = secondRaw.toDoubleOrNull() ?: return false
            if (!first.isFinite() || !second.isFinite()) return false
            val latLon = kotlin.math.abs(first) <= 90.0 && kotlin.math.abs(second) <= 180.0
            val lonLat = kotlin.math.abs(second) <= 90.0 && kotlin.math.abs(first) <= 180.0
            return latLon || lonLat
        }

        private fun sanitizeRiderName(raw: String?): String {
            if (raw.isNullOrBlank()) return "A rider"
            var cleaned = raw
                .replace(CONTROL_CHARS_REGEX, " ")
                .replace(URL_REGEX, "")
                .replace(EMAIL_REGEX, "")
                .replace(COORDINATE_PAIR_REGEX) { match ->
                    val a = match.groupValues.getOrNull(1).orEmpty()
                    val b = match.groupValues.getOrNull(2).orEmpty()
                    if (isLikelyCoordinatePair(a, b)) "" else match.value
                }
                .replace(LONG_DECIMAL_REGEX, "")
                .replace(Regex("\\s+"), " ")
                .trim()
            if (cleaned.startsWith("@")) {
                cleaned = cleaned.removePrefix("@").trim()
            }
            if (cleaned.isEmpty()) return "A rider"
            return if (cleaned.length > 40) cleaned.substring(0, 40).trim() else cleaned
        }

        private fun formatSpokenText(
            kind: String,
            riderName: String?,
            riderCount: Int?,
        ): String? = when (kind) {
            "ride_started" -> {
                if (riderCount == null || riderCount < 1) null
                else if (riderCount == 1) "Ride started with 1 rider."
                else "Ride started with $riderCount riders."
            }
            "rider_stopped" -> "${sanitizeRiderName(riderName)} has stopped."
            "fuel" -> "${sanitizeRiderName(riderName)} needs fuel."
            "break" -> "${sanitizeRiderName(riderName)} is taking a break."
            "help" -> "${sanitizeRiderName(riderName)} needs help."
            "sos" -> "S O S from ${sanitizeRiderName(riderName)}."
            else -> null
        }
    }
}
