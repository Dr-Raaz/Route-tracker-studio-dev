package com.wayline.gps.tracking.service

import com.wayline.gps.tracking.location.LocationSampleMapper
import com.wayline.gps.tracking.location.NativeLocationMeasurement
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class LiveLocationKinematicFilterTest {

    @Test
    fun rejectsDuplicatesAndOutOfOrderTimestampsWithoutMutatingAnchor() {
        val filter = LiveLocationKinematicFilter()
        val baseWall = 1_760_100_000_000L
        val baseElapsed = 500_000_000_000L

        val s1 = validated(
            lat = 59.9139,
            lng = 10.7522,
            wallMs = baseWall,
            elapsedNanos = baseElapsed
        )
        assertTrue(filter.evaluate(s1) is LiveLocationKinematicFilter.FilterDecision.Accept)

        // Exact duplicate elapsed + wall time rejected
        val dup = validated(
            lat = 59.9139,
            lng = 10.7522,
            wallMs = baseWall,
            elapsedNanos = baseElapsed
        )
        val dupRes = filter.evaluate(dup)
        assertTrue(dupRes is LiveLocationKinematicFilter.FilterDecision.Reject)
        assertEquals(
            LiveLocationKinematicFilter.RejectReason.DUPLICATE_OR_OUT_OF_ORDER,
            (dupRes as LiveLocationKinematicFilter.FilterDecision.Reject).reason
        )

        // Older elapsedRealtimeNanos rejected even if wallMs looks newer
        val olderElapsed = validated(
            lat = 59.9145,
            lng = 10.7530,
            wallMs = baseWall + 4_000L,
            elapsedNanos = baseElapsed - 2_000_000_000L
        )
        val oooRes = filter.evaluate(olderElapsed)
        assertTrue(oooRes is LiveLocationKinematicFilter.FilterDecision.Reject)
        assertEquals(
            LiveLocationKinematicFilter.RejectReason.DUPLICATE_OR_OUT_OF_ORDER,
            (oooRes as LiveLocationKinematicFilter.FilterDecision.Reject).reason
        )
    }

    @Test
    fun rejectsPoorAccuracySpikesAndImpossibleTeleportationJumpsWhileAllowingRelocationRecovery() {
        val filter = LiveLocationKinematicFilter()
        val baseWall = 1_760_100_100_000L
        val baseElapsed = 600_000_000_000L

        assertTrue(
            filter.evaluate(
                validated(
                    lat = 59.9139,
                    lng = 10.7522,
                    wallMs = baseWall,
                    elapsedNanos = baseElapsed,
                    accuracyMeters = 8.0
                )
            ) is LiveLocationKinematicFilter.FilterDecision.Accept
        )

        // Degraded accuracy (220m) jumping 350m immediately after an 8m fix -> rejected as POOR_ACCURACY_SPIKE
        val poorSpike = validated(
            lat = 59.9171,
            lng = 10.7522,
            wallMs = baseWall + 2_000L,
            elapsedNanos = baseElapsed + 2_000_000_000L,
            accuracyMeters = 220.0
        )
        val poorRes = filter.evaluate(poorSpike)
        assertTrue(poorRes is LiveLocationKinematicFilter.FilterDecision.Reject)
        assertEquals(
            LiveLocationKinematicFilter.RejectReason.POOR_ACCURACY_SPIKE,
            (poorRes as LiveLocationKinematicFilter.FilterDecision.Reject).reason
        )

        // Single teleportation spike (2 km in 2s with 10m accuracy -> 1000 m/s) -> rejected as IMPOSSIBLE_JUMP
        val jump1 = validated(
            lat = 59.9320,
            lng = 10.7522,
            wallMs = baseWall + 4_000L,
            elapsedNanos = baseElapsed + 4_000_000_000L,
            accuracyMeters = 10.0,
            speedMps = 12.0
        )
        val jump1Res = filter.evaluate(jump1)
        assertTrue(jump1Res is LiveLocationKinematicFilter.FilterDecision.Reject)
        assertEquals(
            LiveLocationKinematicFilter.RejectReason.IMPOSSIBLE_JUMP,
            (jump1Res as LiveLocationKinematicFilter.FilterDecision.Reject).reason
        )

        // If device returns immediately to original real corridor, tracking continues smoothly without jump
        val normalResume = validated(
            lat = 59.9141,
            lng = 10.7522,
            wallMs = baseWall + 6_000L,
            elapsedNanos = baseElapsed + 6_000_000_000L,
            accuracyMeters = 9.0,
            speedMps = 4.0
        )
        assertTrue(filter.evaluate(normalResume) is LiveLocationKinematicFilter.FilterDecision.Accept)

        // Genuine tunnel-exit relocation: two consecutive high-accuracy fixes at new location recover cleanly
        val tunnelExit1 = validated(
            lat = 59.9500,
            lng = 10.7900,
            wallMs = baseWall + 8_000L,
            elapsedNanos = baseElapsed + 8_000_000_000L,
            accuracyMeters = 12.0,
            speedMps = 22.0
        )
        assertTrue(filter.evaluate(tunnelExit1) is LiveLocationKinematicFilter.FilterDecision.Reject)

        val tunnelExit2 = validated(
            lat = 59.9502,
            lng = 10.7902,
            wallMs = baseWall + 10_000L,
            elapsedNanos = baseElapsed + 10_000_000_000L,
            accuracyMeters = 12.0,
            speedMps = 22.0
        )
        val recovered = filter.evaluate(tunnelExit2)
        assertTrue(recovered is LiveLocationKinematicFilter.FilterDecision.Accept)
        assertEquals(59.9502, (recovered as LiveLocationKinematicFilter.FilterDecision.Accept).sample.measurement.latitude, 0.0)
    }

    @Test
    fun acceptsSlowWalkingAndHighwaySpeedsWhileSuppressingStationaryJitter() {
        val filter = LiveLocationKinematicFilter()
        val baseWall = 1_760_100_200_000L
        val baseElapsed = 700_000_000_000L

        // Initial point with bearing 90 deg
        val a0 = filter.evaluate(
            validated(
                lat = 59.9139,
                lng = 10.7522,
                wallMs = baseWall,
                elapsedNanos = baseElapsed,
                accuracyMeters = 12.0,
                speedMps = 1.2,
                bearingDegrees = 90.0
            )
        ) as LiveLocationKinematicFilter.FilterDecision.Accept
        assertEquals(90.0, a0.kinematics.headingDegrees!!, 0.01)

        // Stationary desk jitter (~2.5m bounce inside 12m accuracy, low speed 0.1 m/s, noisy 265 deg bearing)
        val j1 = filter.evaluate(
            validated(
                lat = 59.91392,
                lng = 10.75222,
                wallMs = baseWall + 5_000L,
                elapsedNanos = baseElapsed + 5_000_000_000L,
                accuracyMeters = 12.0,
                speedMps = 0.15,
                bearingDegrees = 265.0
            )
        ) as LiveLocationKinematicFilter.FilterDecision.Accept
        assertTrue(j1.kinematics.isStationary)
        assertEquals(0.0, j1.kinematics.speedMps!!, 0.001)
        // Must hold previous stable bearing 90.0 rather than flipping to noisy 265.0!
        assertEquals(90.0, j1.kinematics.headingDegrees!!, 0.01)

        // Slow walking (0.9 m/s, ~4.5m in 5s) must NOT be trapped in stationary state
        val slowWalk = filter.evaluate(
            validated(
                lat = 59.91397,
                lng = 10.75222,
                wallMs = baseWall + 10_000L,
                elapsedNanos = baseElapsed + 10_000_000_000L,
                accuracyMeters = 8.0,
                speedMps = 0.9,
                bearingDegrees = null
            )
        ) as LiveLocationKinematicFilter.FilterDecision.Accept
        assertFalse(slowWalk.kinematics.isStationary)
        assertEquals(0.9, slowWalk.kinematics.speedMps!!, 0.01)

        // Legitimate highway speed (~36 m/s = 130 km/h -> 180m in 5s) accepted cleanly with derived heading
        val highway = filter.evaluate(
            validated(
                lat = 59.91559, // ~180m North
                lng = 10.75222,
                wallMs = baseWall + 15_000L,
                elapsedNanos = baseElapsed + 15_000_000_000L,
                accuracyMeters = 6.0,
                speedMps = 36.0,
                bearingDegrees = null
            )
        ) as LiveLocationKinematicFilter.FilterDecision.Accept
        assertFalse(highway.kinematics.isStationary)
        assertEquals(36.0, highway.kinematics.speedMps!!, 0.01)
        assertNotNull(highway.kinematics.headingDegrees)
        assertTrue(highway.kinematics.headingDegrees!! < 10.0 || highway.kinematics.headingDegrees!! > 350.0)
        // Exact raw coordinate and timestamp preserved
        assertEquals(59.91559, highway.sample.measurement.latitude, 0.0)
        assertEquals(baseWall + 15_000L, highway.sample.effectiveTimestampMs)
    }

    @Test
    fun publisherDropsImpossibleSpikesAndRecoversAfterSignalLossWhilePreservingRawTimestampsAndCoordinates() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val scope = CoroutineScope(SupervisorJob() + dispatcher)
        var nowWall = 1_760_200_000_000L
        var nowElapsed = 900_000_000_000L
        val publishedPayloads = mutableListOf<LiveSharePayload>()

        val transport = object : LiveLocationTransport {
            override fun publishChatLocation(
                supabaseUrl: String,
                publishableKey: String,
                accessToken: String,
                sessionId: String,
                payload: LiveSharePayload
            ): LiveLocationPublishOutcome {
                publishedPayloads.add(payload)
                return LiveLocationPublishOutcome(httpStatus = 200)
            }

            override fun publishFamilyLocation(
                supabaseUrl: String,
                publishableKey: String,
                accessToken: String,
                payload: LiveSharePayload
            ): LiveLocationPublishOutcome = LiveLocationPublishOutcome(httpStatus = 200)

            override fun refreshSessionTokens(
                supabaseUrl: String,
                publishableKey: String,
                refreshToken: String
            ): TokenRefreshOutcome = TokenRefreshOutcome.TransientError(0)
        }

        val publisher = NativeLiveLocationPublisher(
            supabaseUrl = "https://example.supabase.co",
            publishableKey = "pk_test",
            accessToken = "acc-1",
            refreshToken = "ref-1",
            initialChatSessionIds = setOf("chat-1"),
            initialFamilyEnabled = false,
            scope = scope,
            ioDispatcher = dispatcher,
            clockMs = { nowWall },
            elapsedNanosClock = { nowElapsed },
            transport = transport,
            logger = { _, _ -> },
            onStatusChanged = {}
        )

        // 1. Valid baseline fix
        val fix1Time = nowWall - 1_000L
        publisher.onLocationMeasurement(
            rawMeasurement(lat = 59.9139, lng = 10.7522, wallMs = fix1Time, capturedAtMs = nowWall, elapsedNanos = nowElapsed)
        )
        advanceUntilIdle()
        assertEquals(1, publishedPayloads.size)
        assertEquals(59.9139, publishedPayloads.single().latitude, 0.0)
        assertEquals(LiveLocationSampleValidator.formatIsoTimestamp(fix1Time), publishedPayloads.single().capturedAtIso)

        // 2. Impossible jump spike 6s later (4km in 6s -> 666 m/s) is dropped without overwriting active state
        nowWall += 6_000L
        nowElapsed += 6_000_000_000L
        publisher.onLocationMeasurement(
            rawMeasurement(lat = 59.9500, lng = 10.7522, wallMs = nowWall, elapsedNanos = nowElapsed)
        )
        advanceUntilIdle()
        assertEquals(1, publishedPayloads.size)
        assertEquals(LiveShareStatusSnapshot.GPS_STAGE_ACTIVE, publisher.currentStatus().gpsStage)

        // 3. GPS signal outage simulation -> legitimate travel 45s later (~1.2 km at ~27 m/s) recovers smoothly
        nowWall += 45_000L
        nowElapsed += 45_000_000_000L
        publisher.onLocationMeasurement(
            rawMeasurement(lat = 59.9247, lng = 10.7522, wallMs = nowWall, elapsedNanos = nowElapsed, speedMps = 27.0)
        )
        advanceUntilIdle()
        assertEquals(2, publishedPayloads.size)
        assertEquals(59.9247, publishedPayloads.last().latitude, 0.0)
        assertEquals(LiveLocationSampleValidator.formatIsoTimestamp(nowWall), publishedPayloads.last().capturedAtIso)

        // 4. Room raw mapper preserves exact unmodified raw measurement (Layer A never touched)
        val outlier = rawMeasurement(lat = 59.9999, lng = 10.9999, wallMs = nowWall + 1_000L, elapsedNanos = nowElapsed + 1_000_000_000L, accuracyMeters = 450.0)
        val rawRoomRow = LocationSampleMapper.toNewGpsSample(outlier)
        assertEquals(59.9999, rawRoomRow.latitude, 0.0)
        assertEquals(10.9999, rawRoomRow.longitude, 0.0)
        assertEquals(nowWall + 1_000L, rawRoomRow.timestamp)
        assertEquals(450.0, rawRoomRow.accuracyMeters, 0.0)

        publisher.close()
        scope.cancel()
    }

    @Test
    fun kinematicFilterPreservesRichGpsMetadataWithoutFalsifyingAccuracy() {
        val filter = LiveLocationKinematicFilter()
        val nowWall = 1_760_000_000_000L
        val richFirst = NativeLocationMeasurement(
            latitude = 59.9139,
            longitude = 10.7522,
            timestampMs = nowWall,
            capturedAtMs = nowWall + 150L,
            elapsedRealtimeNanos = 123_456_789_000L,
            accuracyMeters = 14.5,
            altitudeMeters = 22.0,
            verticalAccuracyMeters = 3.2,
            speedMps = 0.2,
            speedAccuracyMps = 0.35,
            bearingDegrees = 120.0,
            bearingAccuracyDegrees = 6.5,
            provider = "fused",
            isMock = false
        )
        val firstValidation = LiveLocationSampleValidator.validateMeasurement(
            richFirst,
            nowWall + 500L,
            richFirst.elapsedRealtimeNanos!!
        )
        assertTrue(firstValidation is LiveLocationSampleValidator.ValidationResult.Valid)
        val firstValid = (firstValidation as LiveLocationSampleValidator.ValidationResult.Valid).sample

        val firstDecision = filter.evaluate(firstValid) as LiveLocationKinematicFilter.FilterDecision.Accept
        assertEquals(14.5, firstDecision.sample.measurement.accuracyMeters, 0.0)
        assertEquals(22.0, firstDecision.sample.measurement.altitudeMeters!!, 0.0)
        assertEquals(3.2, firstDecision.sample.measurement.verticalAccuracyMeters!!, 0.0)
        assertEquals(0.35, firstDecision.sample.measurement.speedAccuracyMps!!, 0.0)
        assertEquals(6.5, firstDecision.sample.measurement.bearingAccuracyDegrees!!, 0.0)
        assertEquals(123_456_789_000L, firstDecision.sample.measurement.elapsedRealtimeNanos)
        assertEquals(nowWall + 150L, firstDecision.sample.measurement.capturedAtMs)
        assertEquals("fused", firstDecision.sample.measurement.provider)
        assertFalse(firstDecision.sample.measurement.isMock)

        val richMoving = richFirst.copy(
            latitude = 59.9144,
            longitude = 10.7530,
            timestampMs = nowWall + 5_000L,
            capturedAtMs = nowWall + 5_100L,
            elapsedRealtimeNanos = 128_456_789_000L,
            accuracyMeters = 9.0,
            altitudeMeters = 25.5,
            verticalAccuracyMeters = 2.4,
            speedMps = 3.8,
            speedAccuracyMps = 0.22,
            bearingDegrees = 48.0,
            bearingAccuracyDegrees = 4.1,
            isMock = false
        )
        val secondValidation = LiveLocationSampleValidator.validateMeasurement(
            richMoving,
            nowWall + 5_500L,
            richMoving.elapsedRealtimeNanos!!
        )
        assertTrue(secondValidation is LiveLocationSampleValidator.ValidationResult.Valid)
        val secondValid = (secondValidation as LiveLocationSampleValidator.ValidationResult.Valid).sample

        val secondDecision = filter.evaluate(secondValid) as LiveLocationKinematicFilter.FilterDecision.Accept
        assertEquals(59.9144, secondDecision.sample.measurement.latitude, 0.0)
        assertEquals(10.7530, secondDecision.sample.measurement.longitude, 0.0)
        assertEquals(9.0, secondDecision.sample.measurement.accuracyMeters, 0.0)
        assertEquals(25.5, secondDecision.sample.measurement.altitudeMeters!!, 0.0)
        assertEquals(2.4, secondDecision.sample.measurement.verticalAccuracyMeters!!, 0.0)
        assertEquals(0.22, secondDecision.sample.measurement.speedAccuracyMps!!, 0.0)
        assertEquals(4.1, secondDecision.sample.measurement.bearingAccuracyDegrees!!, 0.0)
        assertEquals(128_456_789_000L, secondDecision.sample.measurement.elapsedRealtimeNanos)
        assertEquals(nowWall + 5_100L, secondDecision.sample.measurement.capturedAtMs)
        assertEquals("fused", secondDecision.sample.measurement.provider)
        assertFalse(secondDecision.sample.measurement.isMock)
    }

    @Test
    fun validatorRejectsMockMeasurementWhileMapperPreservesMockFlagAndMetadata() {
        val nowWall = 1_760_000_000_000L
        val mockMeasurement = NativeLocationMeasurement(
            latitude = 59.9139,
            longitude = 10.7522,
            timestampMs = nowWall,
            capturedAtMs = nowWall + 150L,
            elapsedRealtimeNanos = 123_456_789_000L,
            accuracyMeters = 14.5,
            altitudeMeters = 22.0,
            verticalAccuracyMeters = 3.2,
            speedMps = 1.8,
            speedAccuracyMps = 0.35,
            bearingDegrees = 120.0,
            bearingAccuracyDegrees = 6.5,
            provider = "fused",
            isMock = true
        )

        val validationResult = LiveLocationSampleValidator.validateMeasurement(
            mockMeasurement,
            nowWall + 500L,
            mockMeasurement.elapsedRealtimeNanos!!
        )
        assertTrue(validationResult is LiveLocationSampleValidator.ValidationResult.Invalid)
        assertEquals(
            LiveLocationSampleValidator.InvalidReason.MOCK_LOCATION,
            (validationResult as LiveLocationSampleValidator.ValidationResult.Invalid).reason
        )

        val persisted = LocationSampleMapper.toNewGpsSample(
            measurement = mockMeasurement,
            ordinal = 1,
            sampleKey = "journey:jrn-mock:1"
        )
        assertEquals(14.5, persisted.accuracyMeters, 0.0)
        assertEquals(22.0, persisted.altitudeMeters!!, 0.0)
        assertEquals(3.2, persisted.verticalAccuracyMeters!!, 0.0)
        assertEquals(0.35, persisted.speedAccuracyMps!!, 0.0)
        assertEquals(6.5, persisted.bearingAccuracyDegrees!!, 0.0)
        assertEquals(123_456_789_000L, persisted.elapsedRealtimeNanos)
        assertEquals(nowWall + 150L, persisted.capturedAt)
        assertEquals("fused", persisted.provider)
        assertTrue(persisted.isMock)
    }

    private fun validated(
        lat: Double,
        lng: Double,
        wallMs: Long,
        elapsedNanos: Long?,
        accuracyMeters: Double = 8.0,
        speedMps: Double? = 1.5,
        bearingDegrees: Double? = 90.0
    ): LiveLocationSampleValidator.ValidatedLiveSample {
        val m = rawMeasurement(lat, lng, wallMs, wallMs, elapsedNanos, accuracyMeters, speedMps, bearingDegrees)
        return (LiveLocationSampleValidator.validateMeasurement(m, wallMs, elapsedNanos ?: 0L)
            as LiveLocationSampleValidator.ValidationResult.Valid).sample
    }

    private fun rawMeasurement(
        lat: Double,
        lng: Double,
        wallMs: Long,
        capturedAtMs: Long = wallMs,
        elapsedNanos: Long? = 100_000_000_000L,
        accuracyMeters: Double = 8.0,
        speedMps: Double? = 1.5,
        bearingDegrees: Double? = 90.0
    ) = NativeLocationMeasurement(
        latitude = lat,
        longitude = lng,
        timestampMs = wallMs,
        capturedAtMs = capturedAtMs,
        elapsedRealtimeNanos = elapsedNanos,
        accuracyMeters = accuracyMeters,
        altitudeMeters = 12.0,
        verticalAccuracyMeters = 2.0,
        speedMps = speedMps,
        speedAccuracyMps = null,
        bearingDegrees = bearingDegrees,
        bearingAccuracyDegrees = null,
        provider = "fused",
        isMock = false
    )
}
