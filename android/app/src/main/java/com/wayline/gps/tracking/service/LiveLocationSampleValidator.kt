package com.wayline.gps.tracking.service

import com.wayline.gps.tracking.location.LocationSampleMapper
import com.wayline.gps.tracking.location.NativeLocationMeasurement
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/**
 * Pure JVM validator, future-skew clamper, monotonic sequence guard, and per-target cadence/backoff
 * state tracker for outgoing native live-location publications (Chat & Family).
 *
 * Intentionally contains zero Android framework calls so all time, accuracy, clock-skew,
 * out-of-order, and retry behaviors are deterministically unit-tested on the JVM.
 */
object LiveLocationSampleValidator {

    const val MAX_SAMPLE_AGE_MS = 120_000L
    const val MAX_FUTURE_TOLERANCE_MS = 30_000L
    const val MAX_LIVE_ACCURACY_METERS = 5_000.0
    const val BASE_RETRY_BACKOFF_MS = 1_500L
    const val MAX_RETRY_BACKOFF_MS = 30_000L

    data class ValidatedLiveSample(
        val measurement: NativeLocationMeasurement,
        val rawTimestampMs: Long,
        val effectiveTimestampMs: Long,
        val observedAtElapsedNanos: Long
    )

    sealed class ValidationResult {
        data class Valid(val sample: ValidatedLiveSample) : ValidationResult()
        data class Invalid(val reason: InvalidReason, val message: String) : ValidationResult()
    }

    enum class InvalidReason {
        INVALID_COORDINATES,
        MOCK_LOCATION,
        INVALID_ACCURACY,
        INVALID_KINEMATICS,
        INVALID_TIMESTAMP,
        STALE_ELAPSED_FIX,
        FUTURE_ELAPSED_FIX,
        STALE_FIX,
        FUTURE_FIX
    }

    enum class DropReason {
        DUPLICATE_AHEAD,
        NON_MONOTONIC,
        THROTTLED,
        BACKOFF
    }

    sealed class TargetPublishDecision {
        data class Publish(val publishTimestampMs: Long) : TargetPublishDecision()
        data class Drop(val reason: DropReason, val retryAfterMs: Long = 0L) : TargetPublishDecision()
    }

    fun validateMeasurement(
        measurement: NativeLocationMeasurement,
        nowWallMs: Long,
        nowElapsedNanos: Long
    ): ValidationResult {
        if (!LocationSampleMapper.hasValidCoordinates(measurement)) {
            return ValidationResult.Invalid(
                InvalidReason.INVALID_COORDINATES,
                "GPS returned invalid coordinates. Waiting for a valid position."
            )
        }
        if (measurement.isMock) {
            return ValidationResult.Invalid(
                InvalidReason.MOCK_LOCATION,
                "Mock GPS locations are not permitted for live sharing."
            )
        }
        if (!measurement.accuracyMeters.isFinite() || measurement.accuracyMeters <= 0.0) {
            return ValidationResult.Invalid(
                InvalidReason.INVALID_ACCURACY,
                "GPS accuracy is unavailable. Waiting for a reliable position."
            )
        }
        if (measurement.accuracyMeters > MAX_LIVE_ACCURACY_METERS) {
            return ValidationResult.Invalid(
                InvalidReason.INVALID_ACCURACY,
                "GPS signal is too weak to share reliably (accuracy worse than 5 km). Waiting for a better signal."
            )
        }
        if (measurement.speedMps != null && (!measurement.speedMps.isFinite() || measurement.speedMps < 0.0)) {
            return ValidationResult.Invalid(
                InvalidReason.INVALID_KINEMATICS,
                "GPS returned an invalid speed measurement."
            )
        }
        if (
            measurement.bearingDegrees != null &&
            (!measurement.bearingDegrees.isFinite() || measurement.bearingDegrees < 0.0 || measurement.bearingDegrees > 360.0)
        ) {
            return ValidationResult.Invalid(
                InvalidReason.INVALID_KINEMATICS,
                "GPS returned an invalid heading measurement."
            )
        }
        if (measurement.timestampMs <= 0L) {
            return ValidationResult.Invalid(
                InvalidReason.INVALID_TIMESTAMP,
                "GPS returned an invalid measurement timestamp. Waiting for a fresh position."
            )
        }

        val sampleElapsed = measurement.elapsedRealtimeNanos
        if (sampleElapsed != null && sampleElapsed > 0L && nowElapsedNanos > 0L) {
            val elapsedAgeMs = (nowElapsedNanos - sampleElapsed) / 1_000_000L
            if (elapsedAgeMs > MAX_SAMPLE_AGE_MS) {
                return ValidationResult.Invalid(
                    InvalidReason.STALE_ELAPSED_FIX,
                    "GPS measurement is stale. Waiting for a fresh position before sharing."
                )
            }
            if (elapsedAgeMs < -MAX_FUTURE_TOLERANCE_MS) {
                return ValidationResult.Invalid(
                    InvalidReason.FUTURE_ELAPSED_FIX,
                    "GPS elapsed timestamp is ahead of monotonic device clock."
                )
            }
        }

        val wallAgeMs = nowWallMs - measurement.timestampMs
        if (wallAgeMs > MAX_SAMPLE_AGE_MS) {
            return ValidationResult.Invalid(
                InvalidReason.STALE_FIX,
                "GPS measurement is stale. Waiting for a fresh position before sharing."
            )
        }
        if (wallAgeMs < -MAX_FUTURE_TOLERANCE_MS) {
            return ValidationResult.Invalid(
                InvalidReason.FUTURE_FIX,
                "GPS measurement timestamp is ahead of device time. Check your device clock."
            )
        }

        val clampedTimestampMs = if (measurement.timestampMs > nowWallMs) {
            nowWallMs
        } else {
            measurement.timestampMs
        }

        return ValidationResult.Valid(
            ValidatedLiveSample(
                measurement = measurement,
                rawTimestampMs = measurement.timestampMs,
                effectiveTimestampMs = clampedTimestampMs,
                observedAtElapsedNanos = nowElapsedNanos
            )
        )
    }

    fun isSampleFreshForPublish(
        sample: ValidatedLiveSample,
        nowWallMs: Long,
        nowElapsedNanos: Long
    ): Boolean {
        val sampleElapsed = sample.measurement.elapsedRealtimeNanos
        if (sampleElapsed != null && sampleElapsed > 0L && nowElapsedNanos > 0L) {
            val elapsedAgeMs = (nowElapsedNanos - sampleElapsed) / 1_000_000L
            if (elapsedAgeMs > MAX_SAMPLE_AGE_MS || elapsedAgeMs < -MAX_FUTURE_TOLERANCE_MS) {
                return false
            }
        }
        if (sample.observedAtElapsedNanos > 0L && nowElapsedNanos > 0L) {
            val observedAgeMs = (nowElapsedNanos - sample.observedAtElapsedNanos) / 1_000_000L
            if (observedAgeMs > MAX_SAMPLE_AGE_MS || observedAgeMs < -MAX_FUTURE_TOLERANCE_MS) {
                return false
            }
        }
        val wallAgeMs = nowWallMs - sample.effectiveTimestampMs
        if (wallAgeMs > MAX_SAMPLE_AGE_MS || wallAgeMs < -MAX_FUTURE_TOLERANCE_MS) {
            return false
        }
        return true
    }

    data class JwtClaims(
        val subject: String?,
        val expiresAtMs: Long?,
        val issuedAtMs: Long?
    )

    fun extractJwtClaims(jwt: String?): JwtClaims? {
        val trimmed = jwt?.trim().orEmpty()
        if (trimmed.isEmpty()) return null
        val parts = trimmed.split('.')
        if (parts.size != 3 || parts[1].isBlank()) return null
        val payloadBytes = decodeBase64Url(parts[1]) ?: return null
        val payloadJson = payloadBytes.toString(Charsets.UTF_8)
        val map = LiveShareCredentialCodec.parseJsonObject(payloadJson) ?: return null
        val subject = (map["sub"] as? String)?.trim()?.takeIf { it.isNotEmpty() }
        val expSec = (map["exp"] as? Number)?.toLong()
        val iatSec = (map["iat"] as? Number)?.toLong()
        return JwtClaims(
            subject = subject,
            expiresAtMs = expSec?.let { it * 1_000L },
            issuedAtMs = iatSec?.let { it * 1_000L }
        )
    }

    enum class TokenUpdateDecision {
        ACCEPT_SAME_IDENTITY,
        ACCEPT_IDENTITY_CHANGED,
        REJECT_STALE_OR_INVALID
    }

    /**
     * Classifies an incoming access token against the currently stored token:
     * - Rejects blank or older (`exp`/`iat`) tokens for the same `sub`
     * - Distinguishes same-identity rotation from a cross-account identity change (`sub` mismatch)
     *   so callers never carry over the previous user's sharing targets on account switch
     */
    fun evaluateTokenUpdate(
        currentAccessToken: String?,
        incomingAccessToken: String?
    ): TokenUpdateDecision {
        val incoming = incomingAccessToken?.trim().orEmpty()
        if (incoming.isEmpty()) return TokenUpdateDecision.REJECT_STALE_OR_INVALID
        val current = currentAccessToken?.trim().orEmpty()
        if (current.isEmpty() || current == incoming) {
            return TokenUpdateDecision.ACCEPT_SAME_IDENTITY
        }

        val currentClaims = extractJwtClaims(current) ?: return TokenUpdateDecision.ACCEPT_SAME_IDENTITY
        val incomingClaims = extractJwtClaims(incoming) ?: return TokenUpdateDecision.ACCEPT_SAME_IDENTITY

        if (currentClaims.subject != null &&
            incomingClaims.subject != null &&
            currentClaims.subject != incomingClaims.subject
        ) {
            return TokenUpdateDecision.ACCEPT_IDENTITY_CHANGED
        }

        if (currentClaims.expiresAtMs != null && incomingClaims.expiresAtMs != null) {
            if (incomingClaims.expiresAtMs < currentClaims.expiresAtMs) {
                return TokenUpdateDecision.REJECT_STALE_OR_INVALID
            }
            if (incomingClaims.expiresAtMs > currentClaims.expiresAtMs) {
                return TokenUpdateDecision.ACCEPT_SAME_IDENTITY
            }
        }

        if (currentClaims.issuedAtMs != null && incomingClaims.issuedAtMs != null) {
            if (incomingClaims.issuedAtMs < currentClaims.issuedAtMs) {
                return TokenUpdateDecision.REJECT_STALE_OR_INVALID
            }
            if (incomingClaims.issuedAtMs > currentClaims.issuedAtMs) {
                return TokenUpdateDecision.ACCEPT_SAME_IDENTITY
            }
        }

        return TokenUpdateDecision.ACCEPT_SAME_IDENTITY
    }

    fun shouldAcceptTokenUpdate(
        currentAccessToken: String?,
        incomingAccessToken: String?
    ): Boolean {
        return evaluateTokenUpdate(currentAccessToken, incomingAccessToken) !=
            TokenUpdateDecision.REJECT_STALE_OR_INVALID
    }

    private fun decodeBase64Url(input: String): ByteArray? {
        if (input.isEmpty()) return null
        var acc = 0
        var bits = 0
        val out = ArrayList<Byte>((input.length * 3) / 4)
        for (ch in input) {
            if (ch == '=') break
            val value = when (ch) {
                in 'A'..'Z' -> ch.code - 'A'.code
                in 'a'..'z' -> ch.code - 'a'.code + 26
                in '0'..'9' -> ch.code - '0'.code + 52
                '+', '-' -> 62
                '/', '_' -> 63
                else -> return null
            }
            acc = (acc shl 6) or value
            bits += 6
            if (bits >= 8) {
                bits -= 8
                out.add(((acc ushr bits) and 0xFF).toByte())
            }
        }
        return out.toByteArray()
    }

    fun computeBackoffMs(consecutiveFailures: Int): Long {
        val clampedShift = consecutiveFailures.coerceIn(0, 4)
        return (BASE_RETRY_BACKOFF_MS shl clampedShift).coerceAtMost(MAX_RETRY_BACKOFF_MS)
    }

    fun formatIsoTimestamp(timestampMs: Long): String {
        return SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US).apply {
            timeZone = TimeZone.getTimeZone("UTC")
        }.format(Date(timestampMs))
    }

    /**
     * Per-target (e.g., each chat `sessionId` or `FAMILY`) state tracker enforcing monotonic
     * ordering, future-skew dedupe, minimum publish cadence, and bounded exponential backoff.
     */
    class TargetPublishTracker {
        var lastPublishedEffectiveTimestampMs: Long = 0L
            private set
        var lastPublishedElapsedNanos: Long? = null
            private set
        var lastPublishedAtMonotonicMs: Long = 0L
            private set
        var consecutiveTransientFailures: Int = 0
            private set
        var nextAllowedAttemptMonotonicMs: Long = 0L
            private set
        private val seenAheadRawTimestamps = HashSet<Long>()

        fun evaluate(
            validated: ValidatedLiveSample,
            nowMonotonicMs: Long,
            nowWallMs: Long,
            minPublishIntervalMs: Long
        ): TargetPublishDecision {
            if (validated.rawTimestampMs in seenAheadRawTimestamps) {
                return TargetPublishDecision.Drop(DropReason.DUPLICATE_AHEAD)
            }

            val sampleElapsed = validated.measurement.elapsedRealtimeNanos
            val lastElapsed = lastPublishedElapsedNanos
            if (sampleElapsed != null && lastElapsed != null && sampleElapsed <= lastElapsed) {
                return TargetPublishDecision.Drop(DropReason.NON_MONOTONIC)
            }

            var publishTimestampMs = validated.effectiveTimestampMs
            if (lastPublishedEffectiveTimestampMs > 0L && publishTimestampMs <= lastPublishedEffectiveTimestampMs) {
                if (sampleElapsed != null && lastElapsed != null && sampleElapsed > lastElapsed) {
                    val elapsedDeltaMs = ((sampleElapsed - lastElapsed) / 1_000_000L).coerceAtLeast(1L)
                    val candidate = lastPublishedEffectiveTimestampMs + elapsedDeltaMs
                    if (candidate <= nowWallMs + MAX_FUTURE_TOLERANCE_MS) {
                        publishTimestampMs = candidate
                    } else {
                        return TargetPublishDecision.Drop(DropReason.NON_MONOTONIC)
                    }
                } else {
                    return TargetPublishDecision.Drop(DropReason.NON_MONOTONIC)
                }
            }

            if (lastPublishedAtMonotonicMs > 0L) {
                val elapsedSincePublish = nowMonotonicMs - lastPublishedAtMonotonicMs
                if (elapsedSincePublish in 0L until minPublishIntervalMs) {
                    return TargetPublishDecision.Drop(
                        DropReason.THROTTLED,
                        retryAfterMs = minPublishIntervalMs - elapsedSincePublish
                    )
                }
            }

            if (nextAllowedAttemptMonotonicMs > 0L && nowMonotonicMs < nextAllowedAttemptMonotonicMs) {
                return TargetPublishDecision.Drop(
                    DropReason.BACKOFF,
                    retryAfterMs = nextAllowedAttemptMonotonicMs - nowMonotonicMs
                )
            }

            return TargetPublishDecision.Publish(publishTimestampMs = publishTimestampMs)
        }

        fun recordSuccess(
            validated: ValidatedLiveSample,
            publishTimestampMs: Long,
            nowMonotonicMs: Long
        ) {
            lastPublishedEffectiveTimestampMs = publishTimestampMs
            lastPublishedElapsedNanos = validated.measurement.elapsedRealtimeNanos
            lastPublishedAtMonotonicMs = nowMonotonicMs
            consecutiveTransientFailures = 0
            nextAllowedAttemptMonotonicMs = 0L
            if (validated.rawTimestampMs > publishTimestampMs) {
                seenAheadRawTimestamps.add(validated.rawTimestampMs)
            }
            seenAheadRawTimestamps.removeAll { it <= publishTimestampMs }
        }

        fun recordTransientFailure(nowMonotonicMs: Long): Long {
            val backoffMs = computeBackoffMs(consecutiveTransientFailures)
            consecutiveTransientFailures += 1
            nextAllowedAttemptMonotonicMs = nowMonotonicMs + backoffMs
            return backoffMs
        }

        fun clearBackoff() {
            nextAllowedAttemptMonotonicMs = 0L
        }

        fun resetTimingForResume() {
            consecutiveTransientFailures = 0
            nextAllowedAttemptMonotonicMs = 0L
            lastPublishedAtMonotonicMs = 0L
        }
    }
}
