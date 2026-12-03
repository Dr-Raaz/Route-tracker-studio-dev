package com.wayline.gps.tracking.service

import android.util.Log
import com.wayline.gps.tracking.location.LocationAvailabilityStatus
import com.wayline.gps.tracking.location.LocationEngineError
import com.wayline.gps.tracking.location.LocationEngineListener
import com.wayline.gps.tracking.location.NativeLocationMeasurement
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/**
 * Publishes the newest fused GPS fix for active share sessions from the foreground service.
 * It deliberately retains only the latest fix: failed requests never create a stale backlog.
 *
 * Tokens are held in memory only. Supabase refresh-token rotation is handled here while the
 * service process remains alive; process-death recovery is a separate lifecycle concern.
 */
internal class NativeLiveLocationPublisher(
    private val supabaseUrl: String,
    private val publishableKey: String,
    accessToken: String,
    refreshToken: String,
    sessionIds: Set<String>,
    private val scope: CoroutineScope,
    private val onTokensRotated: (String, String) -> Unit = { _, _ -> }
) : LocationEngineListener, AutoCloseable {

    private val lock = Any()
    private val publishMutex = Mutex()
    private var accessTokenValue = accessToken
    private var refreshTokenValue = refreshToken
    private var sessionIdsValue = sessionIds.filter(String::isNotBlank).toSet()
    private var latestMeasurement: NativeLocationMeasurement? = null
    private var latestSequence = 0L
    private var worker: Job? = null
    @Volatile private var closed = false

    fun updateSessions(sessionIds: Set<String>) {
        synchronized(lock) {
            sessionIdsValue = sessionIds.filter(String::isNotBlank).toSet()
            latestSequence += 1L
        }
    }

    override fun onLocationMeasurement(measurement: NativeLocationMeasurement) {
        val ageMs = System.currentTimeMillis() - measurement.capturedAtMs
        if (closed || measurement.isMock ||
            !measurement.accuracyMeters.isFinite() || measurement.accuracyMeters < 0.0 ||
            ageMs > MAX_SAMPLE_AGE_MS || ageMs < -MAX_FUTURE_TOLERANCE_MS ||
            !measurement.latitude.isFinite() || !measurement.longitude.isFinite() ||
            measurement.latitude !in -90.0..90.0 || measurement.longitude !in -180.0..180.0 ||
            measurement.timestampMs <= 0L
        ) return

        synchronized(lock) {
            latestMeasurement = measurement
            latestSequence += 1L
            if (worker?.isActive == true) return
            worker = scope.launch(Dispatchers.IO) { drainLatestFixes() }
        }
    }

    private suspend fun drainLatestFixes() {
        var processedSequence = -1L
        try {
            publishMutex.withLock {
                while (!closed) {
                    val snapshot = synchronized(lock) {
                        Triple(latestSequence, latestMeasurement, sessionIdsValue)
                    }
                    val (sequence, measurement, sessions) = snapshot
                    if (sequence == processedSequence || measurement == null || sessions.isEmpty()) break
                    processedSequence = sequence

                    for (sessionId in sessions) {
                        if (closed || !isSequenceCurrent(sequence)) break
                        publishWithRetry(sessionId, measurement, sequence)
                    }
                }
            }
        } finally {
            synchronized(lock) {
                worker = null
                if (!closed && latestSequence != processedSequence && latestMeasurement != null && sessionIdsValue.isNotEmpty()) {
                    worker = scope.launch(Dispatchers.IO) { drainLatestFixes() }
                }
            }
        }
    }

    private fun isSequenceCurrent(sequence: Long): Boolean =
        synchronized(lock) { !closed && latestSequence == sequence }

    private suspend fun publishWithRetry(
        sessionId: String,
        measurement: NativeLocationMeasurement,
        sequence: Long
    ) {
        val delays = longArrayOf(0L, 1_000L, 2_000L)
        for (attempt in delays.indices) {
            if (!isSequenceCurrent(sequence)) return
            if (delays[attempt] > 0L) delay(delays[attempt])
            if (!isSequenceCurrent(sequence)) return
            try {
                val response = publishOnce(sessionId, measurement)
                if (response == 401 && refreshAccessToken()) {
                    val retryStatus = publishHttp(sessionId, measurement, currentAccessToken())
                    if (retryStatus in 200..299) return
                    Log.w(TAG, "Live-share RPC retry returned HTTP $retryStatus.")
                } else if (response in 200..299) {
                    return
                } else {
                    Log.w(TAG, "Live-share RPC returned HTTP $response.")
                    if (response in 400..499 && response != 408 && response != 429) return
                }
            } catch (failure: Exception) {
                Log.w(TAG, "Live-share publish attempt failed: ${failure.javaClass.simpleName}")
            }
        }
    }

    private fun publishOnce(sessionId: String, measurement: NativeLocationMeasurement): Int =
        publishHttp(sessionId, measurement, currentAccessToken())

    private fun publishHttp(
        sessionId: String,
        measurement: NativeLocationMeasurement,
        token: String
    ): Int {
        val endpoint = "${supabaseUrl.trimEnd('/')}/rest/v1/rpc/publish_live_location"
        val body = JSONObject()
            .put("session_id", sessionId)
            .put("latitude", measurement.latitude)
            .put("longitude", measurement.longitude)
            .put("accuracy_m", measurement.accuracyMeters.takeIf { it.isFinite() } ?: JSONObject.NULL)
            .put("heading", measurement.bearingDegrees?.takeIf { it.isFinite() } ?: JSONObject.NULL)
            .put("speed", measurement.speedMps?.takeIf { it.isFinite() } ?: JSONObject.NULL)
            .put("captured_at", formatCapturedAt(measurement.capturedAtMs))
        val connection = (URL(endpoint).openConnection() as HttpURLConnection).apply {
            requestMethod = "POST"
            connectTimeout = 10_000
            readTimeout = 10_000
            doOutput = true
            setRequestProperty("Content-Type", "application/json")
            setRequestProperty("apikey", publishableKey)
            setRequestProperty("Authorization", "Bearer $token")
        }
        return try {
            connection.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
            val status = connection.responseCode
            (if (status in 200..299) connection.inputStream else connection.errorStream)?.use {
                while (it.read() != -1) Unit
            }
            status
        } finally {
            connection.disconnect()
        }
    }

    private fun refreshAccessToken(): Boolean {
        val currentRefreshToken = synchronized(lock) { refreshTokenValue }
        if (currentRefreshToken.isBlank()) return false
        val endpoint = "${supabaseUrl.trimEnd('/')}/auth/v1/token?grant_type=refresh_token"
        val body = JSONObject().put("refresh_token", currentRefreshToken)
        val connection = (URL(endpoint).openConnection() as HttpURLConnection).apply {
            requestMethod = "POST"
            connectTimeout = 10_000
            readTimeout = 10_000
            doOutput = true
            setRequestProperty("Content-Type", "application/json")
            setRequestProperty("apikey", publishableKey)
        }
        return try {
            connection.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
            if (connection.responseCode !in 200..299) return false
            val response = connection.inputStream.bufferedReader().use { it.readText() }
            val json = JSONObject(response)
            val newAccessToken = json.optString("access_token")
            val newRefreshToken = json.optString("refresh_token")
            if (newAccessToken.isBlank() || newRefreshToken.isBlank()) return false
            synchronized(lock) {
                accessTokenValue = newAccessToken
                refreshTokenValue = newRefreshToken
            }
            onTokensRotated(newAccessToken, newRefreshToken)
            true
        } catch (failure: Exception) {
            Log.w(TAG, "Supabase token refresh failed: ${failure.javaClass.simpleName}")
            false
        } finally {
            connection.disconnect()
        }
    }

    private fun formatCapturedAt(timestampMs: Long): String =
        SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US).apply {
            timeZone = TimeZone.getTimeZone("UTC")
        }.format(Date(timestampMs))

    private fun currentAccessToken(): String = synchronized(lock) { accessTokenValue }

    override fun onAvailabilityChanged(status: LocationAvailabilityStatus) = Unit
    override fun onError(error: LocationEngineError) {
        Log.w(TAG, "Fused location observer error: ${error.message}")
    }

    override fun close() {
        closed = true
        synchronized(lock) {
            latestMeasurement = null
            sessionIdsValue = emptySet()
        }
        worker?.cancel()
    }

    companion object {
        private const val TAG = "WaylineLiveShare"
        private const val MAX_SAMPLE_AGE_MS = 120_000L
        private const val MAX_FUTURE_TOLERANCE_MS = 30_000L
    }
}
