package com.wayline.gps.voice

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.MediaRecorder
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.Settings
import android.util.Base64
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.PermissionState
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import java.io.File
import java.util.UUID
import kotlin.math.ln
import kotlin.math.max
import kotlin.math.min

@CapacitorPlugin(
    name = "WaylineVoice",
    permissions = [
        Permission(strings = [Manifest.permission.RECORD_AUDIO], alias = "microphone")
    ]
)
class WaylineVoicePlugin : Plugin() {
    companion object {
        private const val PREFS_NAME = "wayline_voice_prefs"
        private const val KEY_ASKED_MIC = "asked_record_audio"
        private const val MAX_DURATION_MS = 300_000
        private const val MAX_FILE_SIZE_BYTES = 10_485_760L
        private const val METER_INTERVAL_MS = 80L
        private const val MIN_KEEP_DURATION_MS = 400L

        @Volatile
        var isRecordingActive: Boolean = false
            private set
    }

    private val mainHandler = Handler(Looper.getMainLooper())
    private val waveformSamples = mutableListOf<Double>()

    private var mediaRecorder: MediaRecorder? = null
    private var activeFile: File? = null
    private var activeRecordingId: String? = null
    private var startedAtElapsedMs: Long = 0L
    private var isRecording: Boolean = false
    private var focusRequest: AudioFocusRequest? = null
    private var legacyFocusListener: AudioManager.OnAudioFocusChangeListener? = null

    private val meterRunnable = object : Runnable {
        override fun run() {
            if (!isRecording) return
            val recorder = mediaRecorder ?: return
            val rawAmp = try {
                recorder.maxAmplitude
            } catch (_: Exception) {
                0
            }
            val normalized = normalizeAmplitude(rawAmp)
            waveformSamples.add(normalized)
            val elapsedMs = max(0L, SystemClock.elapsedRealtime() - startedAtElapsedMs)
            notifyListeners(
                "recordingMeter",
                JSObject()
                    .put("level", normalized)
                    .put("elapsedMs", elapsedMs)
            )
            mainHandler.postDelayed(this, METER_INTERVAL_MS)
        }
    }

    override fun load() {
        super.load()
        cleanupStaleRecordings()
    }

    override fun handleOnPause() {
        super.handleOnPause()
        if (isRecording) {
            interruptActiveRecording("app_backgrounded")
        }
    }

    override fun handleOnDestroy() {
        if (isRecording) {
            releaseRecorderAndDeleteFile()
        }
        super.handleOnDestroy()
    }

    @PluginMethod
    fun checkPermission(call: PluginCall) {
        call.resolve(JSObject().put("state", resolvePermissionState()))
    }

    @PluginMethod
    fun requestPermission(call: PluginCall) {
        if (hasMicPermission()) {
            call.resolve(
                JSObject()
                    .put("granted", true)
                    .put("state", "granted")
            )
            return
        }
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putBoolean(KEY_ASKED_MIC, true)
            .apply()
        requestPermissionForAlias("microphone", call, "micPermissionCallback")
    }

    @PermissionCallback
    private fun micPermissionCallback(call: PluginCall) {
        val state = resolvePermissionState()
        call.resolve(
            JSObject()
                .put("granted", state == "granted")
                .put("state", state)
        )
    }

    @PluginMethod
    fun openAppSettings(call: PluginCall) {
        try {
            val intent = Intent(
                Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                Uri.fromParts("package", context.packageName, null)
            ).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(intent)
            call.resolve(JSObject().put("opened", true))
        } catch (error: Exception) {
            call.reject("Unable to open application settings.", error)
        }
    }

    @PluginMethod
    fun startRecording(call: PluginCall) {
        if (!hasMicPermission()) {
            call.reject("Microphone permission is required to record voice messages.", "PERMISSION_DENIED")
            return
        }
        if (isRecording || mediaRecorder != null) {
            call.reject("A voice recording session is already active.", "RECORDING_IN_PROGRESS")
            return
        }

        val dir = File(context.cacheDir, "voice_recordings")
        if (!dir.exists() && !dir.mkdirs()) {
            call.reject("Unable to prepare temporary audio directory.", "STORAGE_ERROR")
            return
        }

        val recordingId = UUID.randomUUID().toString()
        val outputFile = File(dir, "$recordingId.m4a")
        val focusGranted = requestAudioFocus()
        if (!focusGranted) {
            call.reject("Microphone is unavailable while another audio session holds focus.", "AUDIO_FOCUS_DENIED")
            return
        }

        val recorder = createMediaRecorder()
        try {
            recorder.setAudioSource(MediaRecorder.AudioSource.MIC)
            recorder.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
            recorder.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
            recorder.setAudioSamplingRate(44100)
            recorder.setAudioEncodingBitRate(64000)
            recorder.setAudioChannels(1)
            recorder.setMaxDuration(MAX_DURATION_MS)
            recorder.setMaxFileSize(MAX_FILE_SIZE_BYTES)
            recorder.setOutputFile(outputFile.absolutePath)
            recorder.setOnInfoListener { _, what, _ ->
                if (!isRecording) return@setOnInfoListener
                when (what) {
                    MediaRecorder.MEDIA_RECORDER_INFO_MAX_DURATION_REACHED ->
                        interruptActiveRecording("max_duration_reached")
                    MediaRecorder.MEDIA_RECORDER_INFO_MAX_FILESIZE_REACHED ->
                        interruptActiveRecording("max_size_reached")
                }
            }
            recorder.setOnErrorListener { _, _, _ ->
                if (isRecording) {
                    interruptActiveRecording("recorder_error")
                }
            }

            recorder.prepare()
            recorder.start()

            mediaRecorder = recorder
            activeFile = outputFile
            activeRecordingId = recordingId
            startedAtElapsedMs = SystemClock.elapsedRealtime()
            waveformSamples.clear()
            isRecording = true
            isRecordingActive = true

            mainHandler.postDelayed(meterRunnable, METER_INTERVAL_MS)
            call.resolve(
                JSObject()
                    .put("recordingId", recordingId)
                    .put("mimeType", "audio/mp4")
            )
        } catch (error: Exception) {
            try {
                recorder.reset()
                recorder.release()
            } catch (_: Exception) {
            }
            outputFile.delete()
            abandonAudioFocus()
            mediaRecorder = null
            activeFile = null
            activeRecordingId = null
            isRecording = false
            isRecordingActive = false
            call.reject("Unable to start voice recording.", "RECORDER_START_FAILED", error)
        }
    }

    @PluginMethod
    fun stopRecording(call: PluginCall) {
        if (!isRecording || mediaRecorder == null) {
            call.reject("No active voice recording session.", "NO_ACTIVE_RECORDING")
            return
        }
        val payload = finalizeRecorder(keepAudio = true)
        if (payload == null) {
            call.reject("Recording was too short or contained no audio.", "RECORDING_TOO_SHORT")
            return
        }
        call.resolve(payload)
    }

    @PluginMethod
    fun cancelRecording(call: PluginCall) {
        releaseRecorderAndDeleteFile()
        call.resolve(JSObject().put("cancelled", true))
    }

    private fun interruptActiveRecording(reason: String) {
        val keepAudio = reason != "recorder_error" &&
            (SystemClock.elapsedRealtime() - startedAtElapsedMs) >= MIN_KEEP_DURATION_MS
        val payload = finalizeRecorder(keepAudio = keepAudio)
        val event = JSObject()
            .put("reason", reason)
            .put("hasAudio", payload != null)
        if (payload != null) {
            event.put("recording", payload)
        }
        notifyListeners("recordingInterrupted", event)
    }

    private fun finalizeRecorder(keepAudio: Boolean): JSObject? {
        mainHandler.removeCallbacks(meterRunnable)
        val recorder = mediaRecorder
        val file = activeFile
        val recordingId = activeRecordingId
        val durationMs = max(0L, SystemClock.elapsedRealtime() - startedAtElapsedMs)
        val capturedSamples = waveformSamples.toList()

        mediaRecorder = null
        activeFile = null
        activeRecordingId = null
        waveformSamples.clear()
        isRecording = false
        isRecordingActive = false

        var stoppedCleanly = false
        if (recorder != null) {
            try {
                recorder.stop()
                stoppedCleanly = true
            } catch (_: Exception) {
                stoppedCleanly = false
            }
            try {
                recorder.reset()
                recorder.release()
            } catch (_: Exception) {
            }
        }
        abandonAudioFocus()

        if (!keepAudio || !stoppedCleanly || file == null || !file.exists() || file.length() <= 0L) {
            file?.delete()
            return null
        }

        if (durationMs < MIN_KEEP_DURATION_MS) {
            file.delete()
            return null
        }

        return try {
            val bytes = file.readBytes()
            file.delete()
            if (bytes.isEmpty() || bytes.size > MAX_FILE_SIZE_BYTES) {
                return null
            }
            val base64Data = Base64.encodeToString(bytes, Base64.NO_WRAP)
            val peaks = downsampleWaveform(capturedSamples, 32)
            val peaksArray = JSArray()
            peaks.forEach { peaksArray.put(it) }

            JSObject()
                .put("recordingId", recordingId ?: UUID.randomUUID().toString())
                .put("mimeType", "audio/mp4")
                .put("extension", "m4a")
                .put("durationMs", durationMs)
                .put("sizeBytes", bytes.size)
                .put("base64Data", base64Data)
                .put("waveform", peaksArray)
        } catch (_: Exception) {
            file.delete()
            null
        }
    }

    private fun releaseRecorderAndDeleteFile() {
        mainHandler.removeCallbacks(meterRunnable)
        val recorder = mediaRecorder
        val file = activeFile
        mediaRecorder = null
        activeFile = null
        activeRecordingId = null
        waveformSamples.clear()
        isRecording = false
        isRecordingActive = false

        if (recorder != null) {
            try {
                recorder.stop()
            } catch (_: Exception) {
            }
            try {
                recorder.reset()
                recorder.release()
            } catch (_: Exception) {
            }
        }
        abandonAudioFocus()
        file?.delete()
    }

    private fun createMediaRecorder(): MediaRecorder {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            MediaRecorder(context)
        } else {
            @Suppress("DEPRECATION")
            MediaRecorder()
        }
    }

    private fun hasMicPermission(): Boolean {
        return ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.RECORD_AUDIO
        ) == PackageManager.PERMISSION_GRANTED
    }

    private fun resolvePermissionState(): String {
        if (hasMicPermission() || getPermissionState("microphone") == PermissionState.GRANTED) {
            return "granted"
        }
        val askedBefore = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .getBoolean(KEY_ASKED_MIC, false)
        val hostActivity = activity
        val showRationale = hostActivity != null &&
            ActivityCompat.shouldShowRequestPermissionRationale(
                hostActivity,
                Manifest.permission.RECORD_AUDIO
            )
        return when {
            !askedBefore -> "prompt"
            showRationale -> "denied"
            else -> "permanently_denied"
        }
    }

    private fun requestAudioFocus(): Boolean {
        val manager = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return true
        val listener = AudioManager.OnAudioFocusChangeListener { change ->
            if (isRecording && (
                    change == AudioManager.AUDIOFOCUS_LOSS ||
                        change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT ||
                        change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK
                    )
            ) {
                mainHandler.post {
                    if (isRecording) {
                        interruptActiveRecording("audio_focus_lost")
                    }
                }
            }
        }
        legacyFocusListener = listener

        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
                .setAudioAttributes(
                    AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                        .build()
                )
                .setOnAudioFocusChangeListener(listener, mainHandler)
                .build()
            focusRequest = request
            manager.requestAudioFocus(request) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
        } else {
            @Suppress("DEPRECATION")
            manager.requestAudioFocus(
                listener,
                AudioManager.STREAM_VOICE_CALL,
                AudioManager.AUDIOFOCUS_GAIN_TRANSIENT
            ) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
        }
    }

    private fun abandonAudioFocus() {
        val manager = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            focusRequest?.let { manager.abandonAudioFocusRequest(it) }
            focusRequest = null
        } else {
            legacyFocusListener?.let {
                @Suppress("DEPRECATION")
                manager.abandonAudioFocus(it)
            }
        }
        legacyFocusListener = null
    }

    private fun cleanupStaleRecordings() {
        val dir = File(context.cacheDir, "voice_recordings")
        if (!dir.exists()) return
        val cutoff = System.currentTimeMillis() - 60 * 60 * 1000L
        dir.listFiles()?.forEach { file ->
            if (file.lastModified() < cutoff) {
                file.delete()
            }
        }
    }

    private fun normalizeAmplitude(rawAmplitude: Int): Double {
        if (rawAmplitude <= 0) return 0.12
        val normalizedLinear = min(1.0, rawAmplitude.toDouble() / 32767.0)
        val curved = ln(1.0 + normalizedLinear * 15.0) / ln(16.0)
        return max(0.12, min(1.0, curved))
    }

    private fun downsampleWaveform(samples: List<Double>, targetBars: Int): List<Double> {
        if (samples.isEmpty()) return List(targetBars) { 0.25 }
        if (samples.size == targetBars) return samples.map { Math.round(it * 100.0) / 100.0 }
        val result = MutableList(targetBars) { 0.18 }
        for (i in 0 until targetBars) {
            val start = (i * samples.size) / targetBars
            val end = max(start + 1, ((i + 1) * samples.size) / targetBars)
            var peak = 0.0
            for (j in start until min(samples.size, end)) {
                if (samples[j] > peak) peak = samples[j]
            }
            result[i] = Math.round(max(0.12, min(1.0, peak)) * 100.0) / 100.0
        }
        return result
    }
}
