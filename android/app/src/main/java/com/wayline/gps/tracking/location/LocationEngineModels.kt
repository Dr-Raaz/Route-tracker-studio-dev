package com.wayline.gps.tracking.location

import com.google.android.gms.location.Granularity
import com.google.android.gms.location.Priority

/**
 * Distinct, independent consumers that can share the single active FusedLocationProviderClient
 * pipeline without merging their storage, authorization, or lifecycle semantics.
 */
enum class TrackingConsumerId {
    ROUTE_RECORDING,
    CHAT_LIVE_SHARE,
    FAMILY_LIVE_SHARE,
    GROUP_RIDE_RECORDING
}

/**
 * Configuration for [FusedLocationEngine] requests.
 * Defaults to high-accuracy ~5 second updates with no minimum distance filter
 * so raw GPS fixes are preserved without aggressive client-side discarding.
 */
data class LocationEngineConfig(
    val intervalMillis: Long = DEFAULT_INTERVAL_MILLIS,
    val minUpdateIntervalMillis: Long = minOf(DEFAULT_MIN_UPDATE_INTERVAL_MILLIS, intervalMillis),
    val maxUpdateDelayMillis: Long = 0L,
    val minUpdateDistanceMeters: Float = DEFAULT_MIN_DISTANCE_METERS,
    val priority: Int = Priority.PRIORITY_HIGH_ACCURACY,
    val waitForAccurateLocation: Boolean = false,
    val granularity: Int = defaultGranularityForPriority(priority)
) {
    fun validate(): LocationEngineConfig {
        require(intervalMillis > 0L) {
            "Location intervalMillis must be positive (was $intervalMillis)."
        }
        require(minUpdateIntervalMillis > 0L) {
            "Location minUpdateIntervalMillis must be positive (was $minUpdateIntervalMillis)."
        }
        require(minUpdateIntervalMillis <= intervalMillis) {
            "Location minUpdateIntervalMillis ($minUpdateIntervalMillis) must not exceed intervalMillis ($intervalMillis)."
        }
        require(maxUpdateDelayMillis >= 0L) {
            "Location maxUpdateDelayMillis must be non-negative (was $maxUpdateDelayMillis)."
        }
        require(minUpdateDistanceMeters.isFinite() && minUpdateDistanceMeters >= 0f) {
            "Location minUpdateDistanceMeters must be finite and non-negative (was $minUpdateDistanceMeters)."
        }
        require(priority in SUPPORTED_PRIORITIES) {
            "Unsupported FusedLocation Priority value: $priority."
        }
        require(granularity in SUPPORTED_GRANULARITIES) {
            "Unsupported FusedLocation Granularity value: $granularity."
        }
        return this
    }

    companion object {
        const val DEFAULT_INTERVAL_MILLIS = 5_000L
        const val DEFAULT_MIN_UPDATE_INTERVAL_MILLIS = 2_500L
        const val DEFAULT_MIN_DISTANCE_METERS = 0f

        val SUPPORTED_PRIORITIES = setOf(
            Priority.PRIORITY_HIGH_ACCURACY,
            Priority.PRIORITY_BALANCED_POWER_ACCURACY,
            Priority.PRIORITY_LOW_POWER,
            Priority.PRIORITY_PASSIVE
        )

        val SUPPORTED_GRANULARITIES = setOf(
            Granularity.GRANULARITY_PERMISSION_LEVEL,
            Granularity.GRANULARITY_COARSE,
            Granularity.GRANULARITY_FINE
        )

        fun defaultGranularityForPriority(priority: Int): Int {
            return if (priority == Priority.PRIORITY_HIGH_ACCURACY) {
                Granularity.GRANULARITY_FINE
            } else {
                Granularity.GRANULARITY_PERMISSION_LEVEL
            }
        }

        /**
         * Reconciles all active consumer configurations by choosing the strictest
         * acquisition requirement across every dimension so no active feature is degraded.
         */
        fun merge(configs: Collection<LocationEngineConfig>): LocationEngineConfig {
            require(configs.isNotEmpty()) {
                "At least one LocationEngineConfig is required to merge."
            }
            val valid = configs.map { it.validate() }
            val mergedInterval = valid.minOf { it.intervalMillis }
            val mergedMinUpdateInterval = minOf(
                valid.minOf { it.minUpdateIntervalMillis },
                mergedInterval
            )
            val mergedMaxDelay = valid.minOf { it.maxUpdateDelayMillis }
            val mergedMinDistance = valid.minOf { it.minUpdateDistanceMeters }
            // Lower Play Services Priority constant = higher power/accuracy demand (100 < 102 < 104 < 105).
            val mergedPriority = valid.minOf { it.priority }
            val mergedWaitForAccurate = valid.any { it.waitForAccurateLocation }
            // Higher Play Services Granularity constant = finer precision (2 FINE > 1 COARSE > 0 PERMISSION_LEVEL).
            val mergedGranularity = valid.maxOf { it.granularity }

            return LocationEngineConfig(
                intervalMillis = mergedInterval,
                minUpdateIntervalMillis = mergedMinUpdateInterval,
                maxUpdateDelayMillis = mergedMaxDelay,
                minUpdateDistanceMeters = mergedMinDistance,
                priority = mergedPriority,
                waitForAccurateLocation = mergedWaitForAccurate,
                granularity = mergedGranularity
            ).validate()
        }
    }
}

/**
 * Platform-independent representation of a raw native Android location fix.
 * Preserves all GPS measurements and accuracy metadata without loss.
 */
data class NativeLocationMeasurement(
    val latitude: Double,
    val longitude: Double,
    val timestampMs: Long,
    val capturedAtMs: Long,
    val elapsedRealtimeNanos: Long?,
    val accuracyMeters: Double,
    val altitudeMeters: Double?,
    val verticalAccuracyMeters: Double?,
    val speedMps: Double?,
    val speedAccuracyMps: Double?,
    val bearingDegrees: Double?,
    val bearingAccuracyDegrees: Double?,
    val provider: String?,
    val isMock: Boolean
)

data class LocationAvailabilityStatus(
    val isLocationAvailable: Boolean,
    val observedAtMs: Long
)

enum class LocationEngineState {
    IDLE,
    STARTING,
    ACTIVE,
    STOPPED,
    ERROR
}

sealed class LocationEngineError {
    abstract val message: String
    open val cause: Throwable? = null

    data class PermissionDenied(
        override val message: String,
        override val cause: Throwable? = null
    ) : LocationEngineError()

    data class LocationServicesDisabled(
        override val message: String,
        override val cause: Throwable? = null
    ) : LocationEngineError()

    data class AlreadyRunning(
        override val message: String
    ) : LocationEngineError()

    data class InvalidConfiguration(
        override val message: String,
        override val cause: Throwable? = null
    ) : LocationEngineError()

    data class ProviderFailure(
        override val message: String,
        override val cause: Throwable? = null
    ) : LocationEngineError()
}

sealed class LocationEngineStartResult {
    data class Started(
        val config: LocationEngineConfig,
        val locationServicesEnabled: Boolean
    ) : LocationEngineStartResult()

    data class Rejected(
        val error: LocationEngineError
    ) : LocationEngineStartResult()
}

interface LocationEngineListener {
    fun onLocationMeasurement(measurement: NativeLocationMeasurement)
    fun onAvailabilityChanged(status: LocationAvailabilityStatus) {}
    fun onError(error: LocationEngineError) {}
    fun onStateChanged(state: LocationEngineState) {}
}
