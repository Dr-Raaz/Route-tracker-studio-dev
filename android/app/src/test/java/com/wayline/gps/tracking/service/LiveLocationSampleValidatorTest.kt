package com.wayline.gps.tracking.service

import com.wayline.gps.tracking.location.LocationSampleMapper
import com.wayline.gps.tracking.location.NativeLocationMeasurement
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class LiveLocationSampleValidatorTest {

    @Test
    fun rejectsStaleFixesViaElapsedRealtimeEvenWhenCapturedAtIsCurrent() {
        val nowWall = 1_760_000_200_000L
        val nowElapsedNanos = 500_000_000_000L
        // Fix hardware timestamp is 130 seconds ago on monotonic clock, even though capturedAtMs == nowWall!
        val staleElapsedNanos = nowElapsedNanos - 130_000L * 1_000_000L
        val measurement = sampleMeasurement(
            timestampMs = nowWall - 2_000L,
            capturedAtMs = nowWall,
            elapsedRealtimeNanos = staleElapsedNanos
        )

        val result = LiveLocationSampleValidator.validateMeasurement(measurement, nowWall, nowElapsedNanos)
        assertTrue(result is LiveLocationSampleValidator.ValidationResult.Invalid)
        assertEquals(
            LiveLocationSampleValidator.InvalidReason.STALE_ELAPSED_FIX,
            (result as LiveLocationSampleValidator.ValidationResult.Invalid).reason
        )
    }

    @Test
    fun rejectsStaleAndExcessivelyFutureWallClockFixes() {
        val nowWall = 1_760_000_200_000L
        val nowElapsedNanos = 500_000_000_000L

        val staleWall = LiveLocationSampleValidator.validateMeasurement(
            sampleMeasurement(timestampMs = nowWall - 125_000L, capturedAtMs = nowWall, elapsedRealtimeNanos = null),
            nowWall,
            nowElapsedNanos
        )
        assertEquals(
            LiveLocationSampleValidator.InvalidReason.STALE_FIX,
            (staleWall as LiveLocationSampleValidator.ValidationResult.Invalid).reason
        )

        val futureWall = LiveLocationSampleValidator.validateMeasurement(
            sampleMeasurement(timestampMs = nowWall + 35_000L, capturedAtMs = nowWall, elapsedRealtimeNanos = null),
            nowWall,
            nowElapsedNanos
        )
        assertEquals(
            LiveLocationSampleValidator.InvalidReason.FUTURE_FIX,
            (futureWall as LiveLocationSampleValidator.ValidationResult.Invalid).reason
        )
    }

    @Test
    fun rejectsUnknownZeroNegativeExcessiveAccuracyAndMockOrInvalidKinematics() {
        val nowWall = 1_760_000_200_000L
        val nowElapsed = 200_000_000_000L

        val unknownAcc = LiveLocationSampleValidator.validateMeasurement(
            sampleMeasurement(timestampMs = nowWall, accuracyMeters = LocationSampleMapper.UNKNOWN_ACCURACY_METERS),
            nowWall,
            nowElapsed
        )
        assertEquals(
            LiveLocationSampleValidator.InvalidReason.INVALID_ACCURACY,
            (unknownAcc as LiveLocationSampleValidator.ValidationResult.Invalid).reason
        )

        val zeroAcc = LiveLocationSampleValidator.validateMeasurement(
            sampleMeasurement(timestampMs = nowWall, accuracyMeters = 0.0),
            nowWall,
            nowElapsed
        )
        assertEquals(
            LiveLocationSampleValidator.InvalidReason.INVALID_ACCURACY,
            (zeroAcc as LiveLocationSampleValidator.ValidationResult.Invalid).reason
        )

        val weakAcc = LiveLocationSampleValidator.validateMeasurement(
            sampleMeasurement(timestampMs = nowWall, accuracyMeters = 5_001.0),
            nowWall,
            nowElapsed
        )
        assertEquals(
            LiveLocationSampleValidator.InvalidReason.INVALID_ACCURACY,
            (weakAcc as LiveLocationSampleValidator.ValidationResult.Invalid).reason
        )

        val mockFix = LiveLocationSampleValidator.validateMeasurement(
            sampleMeasurement(timestampMs = nowWall, isMock = true),
            nowWall,
            nowElapsed
        )
        assertEquals(
            LiveLocationSampleValidator.InvalidReason.MOCK_LOCATION,
            (mockFix as LiveLocationSampleValidator.ValidationResult.Invalid).reason
        )

        val badSpeed = LiveLocationSampleValidator.validateMeasurement(
            sampleMeasurement(timestampMs = nowWall, speedMps = -0.5),
            nowWall,
            nowElapsed
        )
        assertEquals(
            LiveLocationSampleValidator.InvalidReason.INVALID_KINEMATICS,
            (badSpeed as LiveLocationSampleValidator.ValidationResult.Invalid).reason
        )
    }

    @Test
    fun clampsSmallFutureSkewWithinToleranceAndDeduplicatesRepeatedCachedAheadFix() {
        val tracker = LiveLocationSampleValidator.TargetPublishTracker()
        val nowWall = 1_760_000_200_000L
        val nowElapsed = 500_000_000_000L
        // GPS fix is +10s ahead of wall clock (within +30s tolerance)
        val aheadRawTs = nowWall + 10_000L
        val aheadFix = sampleMeasurement(
            timestampMs = aheadRawTs,
            elapsedRealtimeNanos = nowElapsed
        )
        val v1 = LiveLocationSampleValidator.validateMeasurement(aheadFix, nowWall, nowElapsed)
            as LiveLocationSampleValidator.ValidationResult.Valid
        assertEquals(nowWall, v1.sample.effectiveTimestampMs)
        assertEquals(aheadRawTs, v1.sample.rawTimestampMs)

        val d1 = tracker.evaluate(v1.sample, nowMonotonicMs = 500_000L, nowWallMs = nowWall, minPublishIntervalMs = 5_000L)
        assertTrue(d1 is LiveLocationSampleValidator.TargetPublishDecision.Publish)
        tracker.recordSuccess(v1.sample, (d1 as LiveLocationSampleValidator.TargetPublishDecision.Publish).publishTimestampMs, 500_000L)

        // Exact same ahead raw timestamp delivered 6s later must be dropped as DUPLICATE_AHEAD
        val laterWall = nowWall + 6_000L
        val laterElapsed = nowElapsed + 6_000L * 1_000_000L
        val vDup = LiveLocationSampleValidator.validateMeasurement(
            aheadFix.copy(capturedAtMs = laterWall),
            laterWall,
            laterElapsed
        ) as LiveLocationSampleValidator.ValidationResult.Valid
        val dDup = tracker.evaluate(vDup.sample, nowMonotonicMs = 506_000L, nowWallMs = laterWall, minPublishIntervalMs = 5_000L)
        assertEquals(
            LiveLocationSampleValidator.DropReason.DUPLICATE_AHEAD,
            (dDup as LiveLocationSampleValidator.TargetPublishDecision.Drop).reason
        )
    }

    @Test
    fun dropsOutOfOrderFixesAndHandlesNtpBackwardWallJumpMonotonically() {
        val tracker = LiveLocationSampleValidator.TargetPublishTracker()
        val t1Wall = 1_760_000_200_000L
        val t1Elapsed = 500_000_000_000L
        val v1 = LiveLocationSampleValidator.validateMeasurement(
            sampleMeasurement(timestampMs = t1Wall, elapsedRealtimeNanos = t1Elapsed),
            t1Wall,
            t1Elapsed
        ) as LiveLocationSampleValidator.ValidationResult.Valid
        val d1 = tracker.evaluate(v1.sample, 500_000L, t1Wall, 5_000L)
            as LiveLocationSampleValidator.TargetPublishDecision.Publish
        tracker.recordSuccess(v1.sample, d1.publishTimestampMs, 500_000L)

        // Out-of-order cached fix with older elapsedRealtimeNanos must be dropped
        val staleOrderWall = t1Wall + 6_000L
        val olderElapsed = t1Elapsed - 2_000L * 1_000_000L
        val vOop = LiveLocationSampleValidator.validateMeasurement(
            sampleMeasurement(timestampMs = staleOrderWall, elapsedRealtimeNanos = olderElapsed),
            staleOrderWall,
            t1Elapsed + 6_000L * 1_000_000L
        ) as LiveLocationSampleValidator.ValidationResult.Valid
        val dOop = tracker.evaluate(vOop.sample, 506_000L, staleOrderWall, 5_000L)
        assertEquals(
            LiveLocationSampleValidator.DropReason.NON_MONOTONIC,
            (dOop as LiveLocationSampleValidator.TargetPublishDecision.Drop).reason
        )

        // NTP wall-clock jumps backward by 12s while real monotonic elapsedRealtimeNanos advances +8s
        val jumpedWall = t1Wall - 12_000L
        val newerElapsed = t1Elapsed + 8_000L * 1_000_000L
        val vNtp = LiveLocationSampleValidator.validateMeasurement(
            sampleMeasurement(timestampMs = jumpedWall, elapsedRealtimeNanos = newerElapsed),
            jumpedWall,
            newerElapsed
        ) as LiveLocationSampleValidator.ValidationResult.Valid
        val dNtp = tracker.evaluate(vNtp.sample, 508_000L, jumpedWall, 5_000L)
        assertTrue(dNtp is LiveLocationSampleValidator.TargetPublishDecision.Publish)
        assertEquals(t1Wall + 8_000L, (dNtp as LiveLocationSampleValidator.TargetPublishDecision.Publish).publishTimestampMs)
    }

    @Test
    fun isSampleFreshForPublishRejectsAgedElapsedObservedAndWallTimestamps() {
        val t0Wall = 1_760_000_200_000L
        val t0Elapsed = 500_000_000_000L
        val valid = LiveLocationSampleValidator.validateMeasurement(
            sampleMeasurement(timestampMs = t0Wall, elapsedRealtimeNanos = t0Elapsed),
            t0Wall,
            t0Elapsed
        ) as LiveLocationSampleValidator.ValidationResult.Valid

        assertTrue(
            LiveLocationSampleValidator.isSampleFreshForPublish(
                valid.sample,
                nowWallMs = t0Wall + 30_000L,
                nowElapsedNanos = t0Elapsed + 30_000L * 1_000_000L
            )
        )

        // After 125s outage without new GPS fix, buffered sample must be rejected as stale
        val expiredWall = t0Wall + 125_000L
        val expiredElapsed = t0Elapsed + 125_000L * 1_000_000L
        assertTrue(
            !LiveLocationSampleValidator.isSampleFreshForPublish(
                valid.sample,
                nowWallMs = expiredWall,
                nowElapsedNanos = expiredElapsed
            )
        )

        // Even without hardware elapsedRealtimeNanos, observedAtElapsedNanos bounds sample age
        val wallOnlyValid = LiveLocationSampleValidator.validateMeasurement(
            sampleMeasurement(timestampMs = t0Wall, elapsedRealtimeNanos = null),
            t0Wall,
            t0Elapsed
        ) as LiveLocationSampleValidator.ValidationResult.Valid
        assertTrue(
            !LiveLocationSampleValidator.isSampleFreshForPublish(
                wallOnlyValid.sample,
                nowWallMs = t0Wall + 10_000L,
                nowElapsedNanos = t0Elapsed + 125_000L * 1_000_000L
            )
        )
    }

    @Test
    fun shouldAcceptTokenUpdateEnforcesMonotonicJwtPerSubjectWhileAllowingSwitchAndOpaqueTokens() {
        val user1Old = fakeJwt(sub = "user-1", expSec = 2_000L, iatSec = 1_000L)
        val user1Older = fakeJwt(sub = "user-1", expSec = 1_500L, iatSec = 900L)
        val user1NewerExp = fakeJwt(sub = "user-1", expSec = 2_500L, iatSec = 1_500L)
        val user1SameExpNewerIat = fakeJwt(sub = "user-1", expSec = 2_000L, iatSec = 1_200L)
        val user2Older = fakeJwt(sub = "user-2", expSec = 1_200L, iatSec = 800L)

        // Same subject: reject older exp/iat, accept newer exp or iat
        assertTrue(!LiveLocationSampleValidator.shouldAcceptTokenUpdate(user1Old, user1Older))
        assertTrue(LiveLocationSampleValidator.shouldAcceptTokenUpdate(user1Old, user1NewerExp))
        assertTrue(LiveLocationSampleValidator.shouldAcceptTokenUpdate(user1Old, user1SameExpNewerIat))
        assertTrue(!LiveLocationSampleValidator.shouldAcceptTokenUpdate(user1SameExpNewerIat, user1Old))

        // Account switch (different sub) is always accepted by shouldAcceptTokenUpdate
        assertTrue(LiveLocationSampleValidator.shouldAcceptTokenUpdate(user1NewerExp, user2Older))

        // Opaque non-JWT test tokens remain accepted; blank tokens rejected
        assertTrue(LiveLocationSampleValidator.shouldAcceptTokenUpdate("acc-1", "acc-2"))
        assertTrue(!LiveLocationSampleValidator.shouldAcceptTokenUpdate("acc-1", "   "))
    }

    @Test
    fun evaluateTokenUpdateDistinguishesSameIdentityIdentityChangeAndStaleTokens() {
        val userAOld = fakeJwt(sub = "user-a", expSec = 2_000L, iatSec = 1_000L)
        val userAOlder = fakeJwt(sub = "user-a", expSec = 1_500L, iatSec = 900L)
        val userANewer = fakeJwt(sub = "user-a", expSec = 3_000L, iatSec = 1_500L)
        val userB = fakeJwt(sub = "user-b", expSec = 1_200L, iatSec = 800L)

        assertEquals(
            LiveLocationSampleValidator.TokenUpdateDecision.ACCEPT_SAME_IDENTITY,
            LiveLocationSampleValidator.evaluateTokenUpdate(userAOld, userANewer)
        )
        assertEquals(
            LiveLocationSampleValidator.TokenUpdateDecision.REJECT_STALE_OR_INVALID,
            LiveLocationSampleValidator.evaluateTokenUpdate(userAOld, userAOlder)
        )
        assertEquals(
            LiveLocationSampleValidator.TokenUpdateDecision.REJECT_STALE_OR_INVALID,
            LiveLocationSampleValidator.evaluateTokenUpdate(userAOld, "  ")
        )
        assertEquals(
            LiveLocationSampleValidator.TokenUpdateDecision.ACCEPT_IDENTITY_CHANGED,
            LiveLocationSampleValidator.evaluateTokenUpdate(userANewer, userB)
        )
        assertEquals(
            LiveLocationSampleValidator.TokenUpdateDecision.ACCEPT_SAME_IDENTITY,
            LiveLocationSampleValidator.evaluateTokenUpdate(null, userB)
        )
    }

    private fun fakeJwt(sub: String, expSec: Long, iatSec: Long): String {
        val header = encodeBase64Url("""{"alg":"HS256","typ":"JWT"}""")
        val payload = encodeBase64Url("""{"sub":"$sub","exp":$expSec,"iat":$iatSec}""")
        return "$header.$payload.sig"
    }

    private fun encodeBase64Url(text: String): String {
        val alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
        val bytes = text.toByteArray(Charsets.UTF_8)
        val out = StringBuilder(((bytes.size + 2) / 3) * 4)
        var i = 0
        while (i < bytes.size) {
            val b0 = bytes[i].toInt() and 0xFF
            val b1 = if (i + 1 < bytes.size) bytes[i + 1].toInt() and 0xFF else 0
            val b2 = if (i + 2 < bytes.size) bytes[i + 2].toInt() and 0xFF else 0
            out.append(alphabet[(b0 ushr 2) and 0x3F])
            out.append(alphabet[((b0 shl 4) or (b1 ushr 4)) and 0x3F])
            if (i + 1 < bytes.size) out.append(alphabet[((b1 shl 2) or (b2 ushr 6)) and 0x3F])
            if (i + 2 < bytes.size) out.append(alphabet[b2 and 0x3F])
            i += 3
        }
        return out.toString()
    }

    private fun sampleMeasurement(
        timestampMs: Long,
        capturedAtMs: Long = timestampMs,
        elapsedRealtimeNanos: Long? = 100_000_000_000L,
        accuracyMeters: Double = 8.0,
        speedMps: Double? = 1.5,
        isMock: Boolean = false
    ) = NativeLocationMeasurement(
        latitude = 37.8049,
        longitude = -122.4440,
        timestampMs = timestampMs,
        capturedAtMs = capturedAtMs,
        elapsedRealtimeNanos = elapsedRealtimeNanos,
        accuracyMeters = accuracyMeters,
        altitudeMeters = 12.0,
        verticalAccuracyMeters = 2.0,
        speedMps = speedMps,
        speedAccuracyMps = null,
        bearingDegrees = 90.0,
        bearingAccuracyDegrees = null,
        provider = "fused",
        isMock = isMock
    )
}
