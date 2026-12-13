package com.wayline.gps.tracking.service

import com.wayline.gps.tracking.location.NativeLocationMeasurement
import kotlin.math.PI
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.max
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * Pure JVM kinematic plausibility, spike/teleportation rejection, stationary-jitter, and
 * heading/speed stabilization filter for live location sharing (Layer B).
 *
 * Layer A (`TrackingServiceController` -> Room) continues persisting raw hardware measurements
 * unchanged. Layer B never fabricates or interpolates coordinates or timestamps; it evaluates
 * incoming validated fixes chronologically, rejects impossible/noisy spikes, suppresses wild
 * stationary bearing/speed noise, and stabilizes derived kinematics for real measurements.
 */
internal class LiveLocationKinematicFilter(
    private val maxPlausibleSpeedMps: Double = DEFAULT_MAX_PLAUSIBLE_SPEED_MPS,
    private val degradedAccuracyThresholdMeters: Double = DEFAULT_DEGRADED_ACCURACY_METERS,
    private val fineAnchorAccuracyThresholdMeters: Double = DEFAULT_FINE_ANCHOR_ACCURACY_METERS,
    private val degradedRecoveryWindowMs: Long = DEFAULT_DEGRADED_RECOVERY_WINDOW_MS
) {

    enum class RejectReason {
        DUPLICATE_OR_OUT_OF_ORDER,
        POOR_ACCURACY_SPIKE,
        IMPOSSIBLE_JUMP
    }

    data class StabilizedKinematics(
        val speedMps: Double?,
        val headingDegrees: Double?,
        val isStationary: Boolean,
        val distanceFromAnchorMeters: Double
    )

    sealed class FilterDecision {
        data class Accept(
            val sample: LiveLocationSampleValidator.ValidatedLiveSample,
            val kinematics: StabilizedKinematics
        ) : FilterDecision()

        data class Reject(
            val reason: RejectReason,
            val message: String,
            val impliedSpeedMps: Double? = null,
            val distanceMeters: Double = 0.0
        ) : FilterDecision()
    }

    private data class CandidateRelocation(
        val latitude: Double,
        val longitude: Double,
        val timestampMs: Long,
        val elapsedNanos: Long?,
        val consecutiveCount: Int
    )

    private var lastRawElapsedNanos: Long? = null
    private var lastRawTimestampMs: Long = 0L
    private var anchorSample: LiveLocationSampleValidator.ValidatedLiveSample? = null
    private var lastAcceptedSample: LiveLocationSampleValidator.ValidatedLiveSample? = null
    private var stableHeadingDegrees: Double? = null
    private var isStationaryState: Boolean = false
    private var candidateRelocation: CandidateRelocation? = null

    @Synchronized
    fun reset() {
        lastRawElapsedNanos = null
        lastRawTimestampMs = 0L
        anchorSample = null
        lastAcceptedSample = null
        stableHeadingDegrees = null
        isStationaryState = false
        candidateRelocation = null
    }

    @Synchronized
    fun evaluate(validated: LiveLocationSampleValidator.ValidatedLiveSample): FilterDecision {
        val m = validated.measurement

        // 1. Strict monotonic ordering guard across raw deliveries (elapsedRealtimeNanos first, then wall time)
        val incomingElapsed = m.elapsedRealtimeNanos
        val prevElapsed = lastRawElapsedNanos
        if (incomingElapsed != null && incomingElapsed > 0L && prevElapsed != null && prevElapsed > 0L) {
            if (incomingElapsed < prevElapsed) {
                return FilterDecision.Reject(
                    reason = RejectReason.DUPLICATE_OR_OUT_OF_ORDER,
                    message = "Out-of-order GPS fix ignored (older monotonic elapsed clock)."
                )
            }
            if (incomingElapsed == prevElapsed &&
                validated.effectiveTimestampMs <= lastRawTimestampMs
            ) {
                return FilterDecision.Reject(
                    reason = RejectReason.DUPLICATE_OR_OUT_OF_ORDER,
                    message = "Duplicate GPS fix ignored."
                )
            }
        } else if (lastRawTimestampMs > 0L && validated.effectiveTimestampMs < lastRawTimestampMs) {
            return FilterDecision.Reject(
                reason = RejectReason.DUPLICATE_OR_OUT_OF_ORDER,
                message = "Out-of-order GPS fix ignored (older timestamp)."
            )
        } else if (lastRawTimestampMs > 0L &&
            validated.effectiveTimestampMs == lastRawTimestampMs &&
            anchorSample != null &&
            anchorSample!!.measurement.latitude == m.latitude &&
            anchorSample!!.measurement.longitude == m.longitude
        ) {
            return FilterDecision.Reject(
                reason = RejectReason.DUPLICATE_OR_OUT_OF_ORDER,
                message = "Duplicate GPS fix ignored."
            )
        }

        if (incomingElapsed != null && incomingElapsed > 0L) {
            lastRawElapsedNanos = incomingElapsed
        }
        lastRawTimestampMs = max(lastRawTimestampMs, validated.effectiveTimestampMs)

        val prevAccepted = lastAcceptedSample
        val currentAnchor = anchorSample
        if (prevAccepted == null || currentAnchor == null) {
            val initialHeading = normalizeHeadingIfValid(m.bearingDegrees)
                ?.takeIf { (m.speedMps ?: 0.0) >= MOVING_SPEED_THRESHOLD_MPS }
            val initialSpeed = m.speedMps?.takeIf { it.isFinite() && it >= 0.0 }?.let { speed ->
                if (speed < STATIONARY_SPEED_ENTER_MPS) 0.0 else speed
            }
            val initialStationary = initialSpeed != null && initialSpeed < STATIONARY_SPEED_ENTER_MPS
            anchorSample = validated
            lastAcceptedSample = validated
            stableHeadingDegrees = initialHeading ?: normalizeHeadingIfValid(m.bearingDegrees)
            isStationaryState = initialStationary
            candidateRelocation = null
            return FilterDecision.Accept(
                sample = validated,
                kinematics = StabilizedKinematics(
                    speedMps = initialSpeed,
                    headingDegrees = stableHeadingDegrees,
                    isStationary = initialStationary,
                    distanceFromAnchorMeters = 0.0
                )
            )
        }

        val dtSeconds = computeDeltaSeconds(prevAccepted, validated)
        val distFromLastMeters = haversineMeters(
            prevAccepted.measurement.latitude,
            prevAccepted.measurement.longitude,
            m.latitude,
            m.longitude
        )
        val distFromAnchorMeters = haversineMeters(
            currentAnchor.measurement.latitude,
            currentAnchor.measurement.longitude,
            m.latitude,
            m.longitude
        )
        val impliedSpeedMps = distFromLastMeters / dtSeconds
        val combinedUncertainty = max(MIN_UNCERTAINTY_METERS, prevAccepted.measurement.accuracyMeters + m.accuracyMeters)

        // 2. Reject poor-accuracy spikes when a recent higher-quality fix exists
        val ageSinceLastMs = computeAgeDeltaMs(prevAccepted, validated)
        val recentFineFix =
            prevAccepted.measurement.accuracyMeters <= fineAnchorAccuracyThresholdMeters &&
                ageSinceLastMs in 0L..degradedRecoveryWindowMs
        if (recentFineFix && m.accuracyMeters > degradedAccuracyThresholdMeters) {
            val jumpLimit = max(60.0, combinedUncertainty * 1.1)
            if (distFromLastMeters > jumpLimit) {
                return FilterDecision.Reject(
                    reason = RejectReason.POOR_ACCURACY_SPIKE,
                    message = "Ignored low-accuracy GPS jump (±${m.accuracyMeters.toInt()} m).",
                    impliedSpeedMps = impliedSpeedMps,
                    distanceMeters = distFromLastMeters
                )
            }
        }

        if (m.accuracyMeters > 250.0 && distFromLastMeters > max(120.0, combinedUncertainty * 1.5)) {
            return FilterDecision.Reject(
                reason = RejectReason.POOR_ACCURACY_SPIKE,
                message = "Ignored coarse GPS spike (±${m.accuracyMeters.toInt()} m).",
                impliedSpeedMps = impliedSpeedMps,
                distanceMeters = distFromLastMeters
            )
        }

        // 3. Reject physically implausible jumps while supporting tunnel/airplane recovery on consistent subsequent fixes
        val maxPlausibleDistance = maxPlausibleSpeedMps * dtSeconds + combinedUncertainty * 1.25 + 40.0
        if (distFromLastMeters > maxPlausibleDistance) {
            val canSeedCandidate = m.accuracyMeters <= RELOCATION_CONFIRMATION_MAX_ACCURACY_METERS
            val existingCandidate = candidateRelocation
            if (canSeedCandidate && existingCandidate != null) {
                val candDist = haversineMeters(
                    existingCandidate.latitude,
                    existingCandidate.longitude,
                    m.latitude,
                    m.longitude
                )
                val candDt = computeRawDeltaSeconds(
                    existingCandidate.elapsedNanos,
                    existingCandidate.timestampMs,
                    incomingElapsed,
                    validated.effectiveTimestampMs
                )
                val candMaxDist = maxPlausibleSpeedMps * candDt + m.accuracyMeters * 2.0 + 40.0
                if (candDist <= candMaxDist) {
                    val nextCount = existingCandidate.consecutiveCount + 1
                    if (nextCount >= RELOCATION_CONFIRMATIONS_REQUIRED) {
                        candidateRelocation = null
                        return acceptValidatedMove(
                            validated = validated,
                            prevAnchor = currentAnchor,
                            distFromAnchorMeters = distFromAnchorMeters,
                            impliedSpeedMps = candDist / candDt
                        )
                    }
                    candidateRelocation = CandidateRelocation(
                        latitude = m.latitude,
                        longitude = m.longitude,
                        timestampMs = validated.effectiveTimestampMs,
                        elapsedNanos = incomingElapsed,
                        consecutiveCount = nextCount
                    )
                } else {
                    candidateRelocation = CandidateRelocation(
                        latitude = m.latitude,
                        longitude = m.longitude,
                        timestampMs = validated.effectiveTimestampMs,
                        elapsedNanos = incomingElapsed,
                        consecutiveCount = 1
                    )
                }
            } else if (canSeedCandidate) {
                candidateRelocation = CandidateRelocation(
                    latitude = m.latitude,
                    longitude = m.longitude,
                    timestampMs = validated.effectiveTimestampMs,
                    elapsedNanos = incomingElapsed,
                    consecutiveCount = 1
                )
            }
            return FilterDecision.Reject(
                reason = RejectReason.IMPOSSIBLE_JUMP,
                message = "Ignored implausible GPS position jump (${distFromLastMeters.toInt()} m in ${"%.1f".format(dtSeconds)} s).",
                impliedSpeedMps = impliedSpeedMps,
                distanceMeters = distFromLastMeters
            )
        }

        candidateRelocation = null
        return acceptValidatedMove(
            validated = validated,
            prevAnchor = currentAnchor,
            distFromAnchorMeters = distFromAnchorMeters,
            impliedSpeedMps = impliedSpeedMps
        )
    }

    private fun acceptValidatedMove(
        validated: LiveLocationSampleValidator.ValidatedLiveSample,
        prevAnchor: LiveLocationSampleValidator.ValidatedLiveSample,
        distFromAnchorMeters: Double,
        impliedSpeedMps: Double
    ): FilterDecision.Accept {
        val m = validated.measurement
        val anchorDtSeconds = computeDeltaSeconds(prevAnchor, validated)
        val impliedFromAnchorSpeedMps = distFromAnchorMeters / anchorDtSeconds
        val stationaryRadius = (m.accuracyMeters * 0.8).coerceIn(4.0, 22.0)

        val reportedSpeed = m.speedMps?.takeIf { it.isFinite() && it >= 0.0 }
        val effectiveSpeedSignal = reportedSpeed ?: impliedFromAnchorSpeedMps

        val nowStationary = if (isStationaryState) {
            // Stay stationary until clear displacement outside noise radius OR clear walking speed (>= 0.75 m/s)
            distFromAnchorMeters < stationaryRadius &&
                (reportedSpeed == null || reportedSpeed < MOVING_SPEED_THRESHOLD_MPS) &&
                impliedFromAnchorSpeedMps < MOVING_SPEED_THRESHOLD_MPS
        } else {
            // Enter stationary only when both radius and speed signals agree
            distFromAnchorMeters < (stationaryRadius * 0.7) &&
                (reportedSpeed == null || reportedSpeed < STATIONARY_SPEED_ENTER_MPS) &&
                impliedSpeedMps < STATIONARY_SPEED_ENTER_MPS
        }

        isStationaryState = nowStationary

        val stabilizedSpeed = when {
            nowStationary -> 0.0
            reportedSpeed != null -> reportedSpeed
            else -> impliedSpeedMps
        }

        val normalizedProviderBearing = normalizeHeadingIfValid(m.bearingDegrees)
        val resolvedHeading = when {
            nowStationary -> {
                // Keep steady last heading while stationary; if none yet, use valid provider bearing once.
                stableHeadingDegrees ?: normalizedProviderBearing
            }
            normalizedProviderBearing != null && effectiveSpeedSignal >= MOVING_SPEED_THRESHOLD_MPS -> {
                normalizedProviderBearing
            }
            distFromAnchorMeters >= max(4.0, m.accuracyMeters * 0.35) &&
                impliedFromAnchorSpeedMps >= MOVING_SPEED_THRESHOLD_MPS -> {
                computeBearingDegrees(
                    prevAnchor.measurement.latitude,
                    prevAnchor.measurement.longitude,
                    m.latitude,
                    m.longitude
                )
            }
            normalizedProviderBearing != null -> normalizedProviderBearing
            else -> stableHeadingDegrees
        }

        if (resolvedHeading != null) {
            stableHeadingDegrees = resolvedHeading
        }

        // Update anchor when genuinely moving OR when stationary fix has strictly better-or-equal accuracy
        lastAcceptedSample = validated
        if (!nowStationary || m.accuracyMeters <= prevAnchor.measurement.accuracyMeters + 2.0) {
            anchorSample = validated
        }

        val stabilizedMeasurement: NativeLocationMeasurement = m.copy(
            speedMps = stabilizedSpeed,
            bearingDegrees = resolvedHeading
        )

        return FilterDecision.Accept(
            sample = validated.copy(measurement = stabilizedMeasurement),
            kinematics = StabilizedKinematics(
                speedMps = stabilizedSpeed,
                headingDegrees = resolvedHeading,
                isStationary = nowStationary,
                distanceFromAnchorMeters = distFromAnchorMeters
            )
        )
    }

    companion object {
        private const val EARTH_RADIUS_METERS = 6_371_008.8
        const val DEFAULT_MAX_PLAUSIBLE_SPEED_MPS = 95.0 // ~342 km/h (covers walking, city, highway, high-speed rail)
        const val DEFAULT_DEGRADED_ACCURACY_METERS = 150.0
        const val DEFAULT_FINE_ANCHOR_ACCURACY_METERS = 50.0
        const val DEFAULT_DEGRADED_RECOVERY_WINDOW_MS = 25_000L
        private const val MIN_UNCERTAINTY_METERS = 25.0
        private const val RELOCATION_CONFIRMATION_MAX_ACCURACY_METERS = 45.0
        private const val RELOCATION_CONFIRMATIONS_REQUIRED = 2
        private const val STATIONARY_SPEED_ENTER_MPS = 0.55
        private const val MOVING_SPEED_THRESHOLD_MPS = 0.75 // Slow walking ~0.8 - 1.5 m/s immediately registers as moving

        fun normalizeHeadingIfValid(heading: Double?): Double? {
            if (heading == null || !heading.isFinite() || heading < 0.0 || heading > 360.0) {
                return null
            }
            val normalized = heading % 360.0
            return if (normalized < 0.0) normalized + 360.0 else normalized
        }

        fun haversineMeters(
            lat1: Double,
            lon1: Double,
            lat2: Double,
            lon2: Double
        ): Double {
            if (lat1 == lat2 && lon1 == lon2) return 0.0
            val rLat1 = lat1 * PI / 180.0
            val rLat2 = lat2 * PI / 180.0
            val dLat = (lat2 - lat1) * PI / 180.0
            val dLon = (lon2 - lon1) * PI / 180.0
            val a = sin(dLat / 2.0) * sin(dLat / 2.0) +
                cos(rLat1) * cos(rLat2) * sin(dLon / 2.0) * sin(dLon / 2.0)
            val c = 2.0 * atan2(sqrt(a), sqrt(max(0.0, 1.0 - a)))
            return EARTH_RADIUS_METERS * c
        }

        fun computeBearingDegrees(
            lat1: Double,
            lon1: Double,
            lat2: Double,
            lon2: Double
        ): Double {
            val rLat1 = lat1 * PI / 180.0
            val rLat2 = lat2 * PI / 180.0
            val dLon = (lon2 - lon1) * PI / 180.0
            val y = sin(dLon) * cos(rLat2)
            val x = cos(rLat1) * sin(rLat2) - sin(rLat1) * cos(rLat2) * cos(dLon)
            val deg = atan2(y, x) * 180.0 / PI
            return ((deg % 360.0) + 360.0) % 360.0
        }

        private fun computeAgeDeltaMs(
            prev: LiveLocationSampleValidator.ValidatedLiveSample,
            next: LiveLocationSampleValidator.ValidatedLiveSample
        ): Long {
            val prevElapsed = prev.measurement.elapsedRealtimeNanos
            val nextElapsed = next.measurement.elapsedRealtimeNanos
            if (prevElapsed != null && prevElapsed > 0L && nextElapsed != null && nextElapsed > prevElapsed) {
                return (nextElapsed - prevElapsed) / 1_000_000L
            }
            return (next.effectiveTimestampMs - prev.effectiveTimestampMs).coerceAtLeast(0L)
        }

        private fun computeDeltaSeconds(
            prev: LiveLocationSampleValidator.ValidatedLiveSample,
            next: LiveLocationSampleValidator.ValidatedLiveSample
        ): Double = computeRawDeltaSeconds(
            prev.measurement.elapsedRealtimeNanos,
            prev.effectiveTimestampMs,
            next.measurement.elapsedRealtimeNanos,
            next.effectiveTimestampMs
        )

        private fun computeRawDeltaSeconds(
            prevElapsed: Long?,
            prevWallMs: Long,
            nextElapsed: Long?,
            nextWallMs: Long
        ): Double {
            if (prevElapsed != null && prevElapsed > 0L && nextElapsed != null && nextElapsed > prevElapsed) {
                return max(0.25, (nextElapsed - prevElapsed) / 1_000_000_000.0)
            }
            return max(0.25, (nextWallMs - prevWallMs) / 1_000.0)
        }
    }
}
