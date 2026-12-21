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
import org.json.JSONArray
import org.json.JSONObject
import java.util.Locale
import java.util.UUID

/**
 * Process-wide native Android TextToSpeech announcer for Group Ride events.
 *
 * Design notes:
 * - Does NOT create any extra GPS service or foreground service; runs safely inside
 *   the existing app process (foreground, background with WaylineLocationForegroundService
 *   active, or briefly woken by high-priority FCM when Android permits execution).
 * - Requests transient ducking audio focus (USAGE_ASSISTANCE_NAVIGATION_GUIDANCE) so
 *   navigation/voice output routes to active speaker, wired headset, or Bluetooth where
 *   Android allows, then abandons focus when speech completes.
 * - Shares persisted settings and bounded event-ID deduplication via SharedPreferences
 *   so Realtime and FCM deliveries never speak the same alert twice.
 * - Never speaks coordinates or unnecessary personal information.
 * - TTS failures are isolated and never affect visual alerts, chimes, or push notifications.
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
    private var isReady = false
    private var isInitializing = false
    private var unavailableReason: String? = null
    private var focusRequest: AudioFocusRequest? = null
    private var hasAudioFocus = false

    private val queue = mutableListOf<QueuedSpeech>()
    private var activeSpeech: QueuedSpeech? = null

    private val focusChangeListener = AudioManager.OnAudioFocusChangeListener { focusChange ->
        when (focusChange) {
            AudioManager.AUDIOFOCUS_LOSS,
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> {
                mainHandler.post {
                    stopInternal(reason = "audio_focus_lost")
                }
            }
            // Ducking is handled automatically by the system for navigation usage when permitted.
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
                stopInternal(reason = "master_disabled")
                shutdownTtsInternal()
            }
            return
        }

        mainHandler.post {
            synchronized(lock) {
                val iterator = queue.iterator()
                while (iterator.hasNext()) {
                    val item = iterator.next()
                    val isAlert = isAlertKind(item.kind)
                    if ((isAlert && !alertsEnabled) || (!isAlert && !statusEnabled)) {
                        iterator.remove()
                        item.onComplete?.invoke(false, "category_disabled")
                    }
                }
                val current = activeSpeech
                if (current != null) {
                    val isAlert = isAlertKind(current.kind)
                    if ((isAlert && !alertsEnabled) || (!isAlert && !statusEnabled)) {
                        stopActiveOnlyInternal(reason = "category_disabled")
                    }
                }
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

    fun markEventAnnounced(eventId: String, timestampMs: Long = System.currentTimeMillis()) {
        if (eventId.isBlank()) return
        synchronized(lock) {
            recordDedupLocked(eventId, timestampMs)
        }
    }

    fun clearRide(rideId: String) {
        if (rideId.isBlank()) return
        synchronized(lock) {
            recordEndedRideLocked(rideId)
        }
        mainHandler.post {
            var shouldStopActive = false
            synchronized(lock) {
                val iterator = queue.iterator()
                while (iterator.hasNext()) {
                    val item = iterator.next()
                    if (item.rideId == rideId) {
                        iterator.remove()
                        item.onComplete?.invoke(false, "ride_ended")
                    }
                }
                if (activeSpeech?.rideId == rideId) {
                    shouldStopActive = true
                }
            }
            if (shouldStopActive) {
                stopActiveOnlyInternal(reason = "ride_ended")
            }
        }
    }

    /**
     * Speaks an announcement requested by the JS coordinator (which already performed
     * ride scoping, formatting, and deduplication). Still guards settings, stale TTL,
     * audio focus, and priority interruption natively.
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

        val settings = getSettings()
        if (!isAllowedBySettings(kind, settings)) {
            onComplete(false, if (!settings.enabled) "master_disabled" else "category_disabled")
            return
        }

        val nowMs = System.currentTimeMillis()
        val ttlMs = staleTtlMs(kind)
        if (createdAtMs > 0L && nowMs - createdAtMs > ttlMs) {
            onComplete(false, "stale_event")
            return
        }

        synchronized(lock) {
            if (rideId.isNotBlank() && isRideEndedLocked(rideId)) {
                onComplete(false, "ride_ended")
                return
            }
            if (eventId.isNotBlank()) {
                recordDedupLocked(eventId, nowMs)
            }
        }

        val resolvedId = utteranceId.ifBlank { "gr-native-${UUID.randomUUID()}" }
        val request = QueuedSpeech(
            utteranceId = resolvedId,
            rideId = rideId,
            eventId = eventId,
            kind = kind,
            text = cleanText,
            priority = priority.coerceIn(1, 4),
            createdAtMs = if (createdAtMs > 0L) createdAtMs else nowMs,
            expiresAtMs = (if (createdAtMs > 0L) createdAtMs else nowMs) + ttlMs,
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
            val effectiveCreatedAt = if (createdAtMs > 0L) createdAtMs else nowMs
            val ttlMs = staleTtlMs(safeKind)
            if (nowMs - effectiveCreatedAt > ttlMs) return false

            val spokenText = formatSpokenText(safeKind, riderName, riderCount) ?: return false

            synchronized(lock) {
                if (isRideEndedLocked(safeRideId)) return false
                if (isDedupHitLocked(safeEventId, nowMs)) return false
                recordDedupLocked(safeEventId, nowMs)
            }

            val priority = priorityForKind(safeKind)
            val request = QueuedSpeech(
                utteranceId = "gr-push-${UUID.randomUUID()}",
                rideId = safeRideId,
                eventId = safeEventId,
                kind = safeKind,
                text = spokenText,
                priority = priority,
                createdAtMs = effectiveCreatedAt,
                expiresAtMs = effectiveCreatedAt + ttlMs,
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
            stopInternal(reason = "stopped")
        }
    }

    fun shutdown() {
        mainHandler.post {
            stopInternal(reason = "shutdown")
            shutdownTtsInternal()
        }
    }

    private fun enqueueAndProcess(request: QueuedSpeech, forceInterrupt: Boolean) {
        val current = synchronized(lock) { activeSpeech }
        val shouldInterrupt = current != null && (forceInterrupt || request.priority > current.priority)

        synchronized(lock) {
            if (request.priority >= PRIORITY_SOS) {
                val iterator = queue.iterator()
                while (iterator.hasNext()) {
                    val item = iterator.next()
                    if (item.priority < request.priority) {
                        iterator.remove()
                        item.onComplete?.invoke(false, "superseded_by_sos")
                    }
                }
            }

            if (shouldInterrupt) {
                queue.add(0, request)
            } else {
                insertSortedLocked(request)
            }
        }

        if (shouldInterrupt) {
            val interrupted = synchronized(lock) {
                val old = activeSpeech
                activeSpeech = null
                old
            }
            try {
                tts?.stop()
            } catch (_: Exception) {
                // Ignore transient TTS stop errors.
            }
            // Do not mark interrupted speech as a failure to JS callers.
            interrupted?.onComplete?.invoke(true, "interrupted")
        }

        if (!ensureTtsInitialized()) {
            val reason = synchronized(lock) { unavailableReason ?: "tts_unavailable" }
            val failed = synchronized(lock) {
                val snapshot = queue.toList()
                queue.clear()
                snapshot
            }
            failed.forEach { it.onComplete?.invoke(false, reason) }
            return
        }

        drainQueueInternal()
    }

    private fun ensureTtsInitialized(): Boolean {
        synchronized(lock) {
            if (tts != null) {
                return isReady || isInitializing
            }
            isInitializing = true
            isReady = false
            unavailableReason = null
        }

        return try {
            val instance = TextToSpeech(appContext) { status ->
                mainHandler.post {
                    handleTtsInit(status)
                }
            }
            instance.setAudioAttributes(audioAttributes)
            instance.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                override fun onStart(utteranceId: String?) {
                    // No-op.
                }

                override fun onDone(utteranceId: String?) {
                    mainHandler.post {
                        completeActiveUtterance(utteranceId, spoken = true, reason = null)
                    }
                }

                @Deprecated("Deprecated in Java")
                override fun onError(utteranceId: String?) {
                    mainHandler.post {
                        completeActiveUtterance(utteranceId, spoken = false, reason = "tts_error")
                    }
                }

                override fun onError(utteranceId: String?, errorCode: Int) {
                    mainHandler.post {
                        completeActiveUtterance(
                            utteranceId,
                            spoken = false,
                            reason = "tts_error_$errorCode"
                        )
                    }
                }
            })
            synchronized(lock) {
                tts = instance
            }
            true
        } catch (_: Exception) {
            synchronized(lock) {
                tts = null
                isReady = false
                isInitializing = false
                unavailableReason = "tts_init_failed"
            }
            false
        }
    }

    private fun handleTtsInit(status: Int) {
        val engine = synchronized(lock) {
            isInitializing = false
            tts
        }

        if (status != TextToSpeech.SUCCESS || engine == null) {
            val failed = synchronized(lock) {
                isReady = false
                unavailableReason = "tts_init_failed"
                val snapshot = queue.toList()
                queue.clear()
                snapshot
            }
            failed.forEach { it.onComplete?.invoke(false, "tts_init_failed") }
            return
        }

        val languageResult = try {
            val preferred = engine.setLanguage(Locale.getDefault())
            if (preferred == TextToSpeech.LANG_MISSING_DATA || preferred == TextToSpeech.LANG_NOT_SUPPORTED) {
                engine.setLanguage(Locale.US)
            } else {
                preferred
            }
        } catch (_: Exception) {
            TextToSpeech.LANG_NOT_SUPPORTED
        }

        if (languageResult == TextToSpeech.LANG_MISSING_DATA ||
            languageResult == TextToSpeech.LANG_NOT_SUPPORTED
        ) {
            val failed = synchronized(lock) {
                isReady = false
                unavailableReason = "missing_language_data"
                val snapshot = queue.toList()
                queue.clear()
                snapshot
            }
            failed.forEach { it.onComplete?.invoke(false, "missing_language_data") }
            return
        }

        synchronized(lock) {
            isReady = true
            unavailableReason = null
        }
        drainQueueInternal()
    }

    private fun drainQueueInternal() {
        val engine = synchronized(lock) {
            if (!isReady || tts == null || activeSpeech != null) return
            tts
        } ?: return

        val settings = getSettings()
        val nowMs = System.currentTimeMillis()
        val expiredOrRejected = mutableListOf<Pair<QueuedSpeech, String>>()

        val next = synchronized(lock) {
            var candidate: QueuedSpeech? = null
            val iterator = queue.iterator()
            while (iterator.hasNext()) {
                val item = iterator.next()
                iterator.remove()
                when {
                    !isAllowedBySettings(item.kind, settings) ->
                        expiredOrRejected.add(item to if (!settings.enabled) "master_disabled" else "category_disabled")
                    nowMs > item.expiresAtMs ->
                        expiredOrRejected.add(item to "stale_event")
                    item.rideId.isNotBlank() && isRideEndedLocked(item.rideId) ->
                        expiredOrRejected.add(item to "ride_ended")
                    else -> {
                        candidate = item
                        break
                    }
                }
            }
            if (candidate != null) {
                activeSpeech = candidate
            }
            candidate
        }

        expiredOrRejected.forEach { (item, reason) ->
            item.onComplete?.invoke(false, reason)
        }

        if (next == null) {
            abandonAudioFocus()
            return
        }

        requestAudioFocus()
        val params = Bundle().apply {
            putString(TextToSpeech.Engine.KEY_PARAM_UTTERANCE_ID, next.utteranceId)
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

    private fun completeActiveUtterance(utteranceId: String?, spoken: Boolean, reason: String?) {
        val finished = synchronized(lock) {
            val current = activeSpeech ?: return
            if (utteranceId != null && current.utteranceId != utteranceId) return
            activeSpeech = null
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

    private fun stopActiveOnlyInternal(reason: String) {
        val interrupted = synchronized(lock) {
            val old = activeSpeech
            activeSpeech = null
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

    private fun stopInternal(reason: String) {
        val cleared = synchronized(lock) {
            val oldActive = activeSpeech
            activeSpeech = null
            val pending = queue.toList()
            queue.clear()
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

    private fun shutdownTtsInternal() {
        val engine = synchronized(lock) {
            val old = tts
            tts = null
            isReady = false
            isInitializing = false
            old
        }
        try {
            engine?.stop()
            engine?.shutdown()
        } catch (_: Exception) {
            // Ignore TTS shutdown errors.
        }
        abandonAudioFocus()
    }

    private fun requestAudioFocus() {
        val manager = audioManager ?: return
        if (hasAudioFocus) return
        try {
            val result = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                val request = focusRequest ?: AudioFocusRequest.Builder(
                    AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK
                )
                    .setAudioAttributes(audioAttributes)
                    .setAcceptsDelayedFocusGain(false)
                    .setOnAudioFocusChangeListener(focusChangeListener)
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
            hasAudioFocus = result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
        } catch (_: Exception) {
            hasAudioFocus = false
        }
    }

    private fun abandonAudioFocus() {
        val manager = audioManager ?: return
        if (!hasAudioFocus) return
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                focusRequest?.let { manager.abandonAudioFocusRequest(it) }
            } else {
                @Suppress("DEPRECATION")
                manager.abandonAudioFocus(focusChangeListener)
            }
        } catch (_: Exception) {
            // Ignore audio focus abandonment failures.
        } finally {
            hasAudioFocus = false
        }
    }

    private fun insertSortedLocked(item: QueuedSpeech) {
        queue.add(item)
        queue.sortWith(compareByDescending<QueuedSpeech> { it.priority }.thenBy { it.createdAtMs })
    }

    private fun isDedupHitLocked(eventId: String, nowMs: Long): Boolean {
        val obj = readDedupMapLocked(nowMs)
        return obj.has(eventId)
    }

    private fun recordDedupLocked(eventId: String, timestampMs: Long) {
        val nowMs = System.currentTimeMillis()
        val obj = readDedupMapLocked(nowMs)
        obj.put(eventId, timestampMs)

        // Enforce bounded size by keeping the most recent entries.
        val entries = mutableListOf<Pair<String, Long>>()
        val keys = obj.keys()
        while (keys.hasNext()) {
            val k = keys.next()
            entries.add(k to obj.optLong(k, 0L))
        }
        val trimmed = if (entries.size > MAX_DEDUP_ENTRIES) {
            entries.sortedByDescending { it.second }.take(MAX_DEDUP_ENTRIES)
        } else {
            entries
        }
        val out = JSONObject()
        trimmed.forEach { (k, ts) -> out.put(k, ts) }
        prefs.edit().putString(KEY_DEDUP_MAP, out.toString()).apply()
    }

    private fun readDedupMapLocked(nowMs: Long): JSONObject {
        val cleaned = JSONObject()
        val raw = prefs.getString(KEY_DEDUP_MAP, null) ?: return cleaned
        try {
            val parsed = JSONObject(raw)
            val keys = parsed.keys()
            while (keys.hasNext()) {
                val k = keys.next()
                val ts = parsed.optLong(k, 0L)
                if (ts > 0L && nowMs - ts <= DEDUP_TTL_MS) {
                    cleaned.put(k, ts)
                }
            }
        } catch (_: Exception) {
            return JSONObject()
        }
        return cleaned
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

        private const val PRIORITY_SOS = 4
        private const val PRIORITY_HELP = 3
        private const val PRIORITY_ALERT = 2
        private const val PRIORITY_STATUS = 1

        private val COORDINATE_PAIR_REGEX = Regex("-?\\d{1,3}\\.\\d{3,}\\s*[,;/]\\s*-?\\d{1,3}\\.\\d{3,}")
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

        private fun sanitizeRiderName(raw: String?): String {
            if (raw.isNullOrBlank()) return "A rider"
            var cleaned = raw
                .replace(CONTROL_CHARS_REGEX, " ")
                .replace(URL_REGEX, "")
                .replace(EMAIL_REGEX, "")
                .replace(COORDINATE_PAIR_REGEX, "")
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
