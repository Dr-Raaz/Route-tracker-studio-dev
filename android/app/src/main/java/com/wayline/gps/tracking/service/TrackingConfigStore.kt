package com.wayline.gps.tracking.service

import android.content.Context
import android.content.SharedPreferences
import com.wayline.gps.tracking.location.LocationEngineConfig
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap

/**
 * Persists full [LocationEngineConfig] parameters per tracking session ID so
 * best-effort Android [android.app.Service.START_STICKY] recovery restores the exact
 * configured interval, delay, distance filter, priority, and accuracy behavior.
 */
interface TrackingConfigStore {
    fun saveConfig(sessionId: String, config: LocationEngineConfig)
    fun loadConfig(sessionId: String): LocationEngineConfig?
    fun clearConfig(sessionId: String)
    fun clearAll()
}

class InMemoryTrackingConfigStore : TrackingConfigStore {
    private val configs = ConcurrentHashMap<String, LocationEngineConfig>()

    override fun saveConfig(sessionId: String, config: LocationEngineConfig) {
        val valid = config.validate()
        val normalizedId = sessionId.trim()
        if (normalizedId.isNotEmpty()) {
            configs[normalizedId] = valid
        }
    }

    override fun loadConfig(sessionId: String): LocationEngineConfig? {
        val normalizedId = sessionId.trim()
        if (normalizedId.isEmpty()) return null
        return configs[normalizedId]
    }

    override fun clearConfig(sessionId: String) {
        val normalizedId = sessionId.trim()
        if (normalizedId.isNotEmpty()) {
            configs.remove(normalizedId)
        }
    }

    override fun clearAll() {
        configs.clear()
    }
}

class SharedPreferencesTrackingConfigStore(
    context: Context
) : TrackingConfigStore {
    private val prefs: SharedPreferences = context.applicationContext.getSharedPreferences(
        PREFS_NAME,
        Context.MODE_PRIVATE
    )

    override fun saveConfig(sessionId: String, config: LocationEngineConfig) {
        val normalizedId = sessionId.trim()
        if (normalizedId.isEmpty()) return
        val valid = config.validate()
        val json = JSONObject().apply {
            put(KEY_INTERVAL_MILLIS, valid.intervalMillis)
            put(KEY_MIN_UPDATE_INTERVAL_MILLIS, valid.minUpdateIntervalMillis)
            put(KEY_MAX_UPDATE_DELAY_MS, valid.maxUpdateDelayMillis)
            put(KEY_MIN_UPDATE_DISTANCE_METERS, valid.minUpdateDistanceMeters.toDouble())
            put(KEY_PRIORITY, valid.priority)
            put(KEY_WAIT_FOR_ACCURATE_LOCATION, valid.waitForAccurateLocation)
            put(KEY_GRANULARITY, valid.granularity)
        }
        prefs.edit()
            .putString(prefKey(normalizedId), json.toString())
            .commit()
    }

    override fun loadConfig(sessionId: String): LocationEngineConfig? {
        val normalizedId = sessionId.trim()
        if (normalizedId.isEmpty()) return null
        val raw = prefs.getString(prefKey(normalizedId), null) ?: return null
        return runCatching {
            val json = JSONObject(raw)
            val interval = json.getLong(KEY_INTERVAL_MILLIS)
            val minUpdateInterval = json.getLong(KEY_MIN_UPDATE_INTERVAL_MILLIS)
            val maxUpdateDelay = json.optLong(KEY_MAX_UPDATE_DELAY_MS, 0L)
            val minDistance = json.getDouble(KEY_MIN_UPDATE_DISTANCE_METERS).toFloat()
            val priority = json.getInt(KEY_PRIORITY)
            val waitForAccurate = json.optBoolean(KEY_WAIT_FOR_ACCURATE_LOCATION, false)
            val granularity = json.optInt(
                KEY_GRANULARITY,
                LocationEngineConfig.defaultGranularityForPriority(priority)
            )
            LocationEngineConfig(
                intervalMillis = interval,
                minUpdateIntervalMillis = minUpdateInterval,
                maxUpdateDelayMillis = maxUpdateDelay,
                minUpdateDistanceMeters = minDistance,
                priority = priority,
                waitForAccurateLocation = waitForAccurate,
                granularity = granularity
            ).validate()
        }.getOrNull()
    }

    override fun clearConfig(sessionId: String) {
        val normalizedId = sessionId.trim()
        if (normalizedId.isEmpty()) return
        prefs.edit()
            .remove(prefKey(normalizedId))
            .commit()
    }

    override fun clearAll() {
        prefs.edit().clear().commit()
    }

    private fun prefKey(sessionId: String): String = "$KEY_PREFIX$sessionId"

    companion object {
        internal const val PREFS_NAME = "wayline_native_tracking_configs"
        private const val KEY_PREFIX = "session_config:"
        private const val KEY_INTERVAL_MILLIS = "intervalMillis"
        private const val KEY_MIN_UPDATE_INTERVAL_MILLIS = "minUpdateIntervalMillis"
        private const val KEY_MAX_UPDATE_DELAY_MS = "maxUpdateDelayMillis"
        private const val KEY_MIN_UPDATE_DISTANCE_METERS = "minUpdateDistanceMeters"
        private const val KEY_PRIORITY = "priority"
        private const val KEY_WAIT_FOR_ACCURATE_LOCATION = "waitForAccurateLocation"
        private const val KEY_GRANULARITY = "granularity"
    }
}
