package com.wayline.gps.tracking.location

import com.google.android.gms.location.Priority
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LocationSampleMapperTest {

    @Test
    fun defaultLocationEngineConfigTargetsFiveSecondHighAccuracyAndPreservesRawPoints() {
        val config = LocationEngineConfig().validate()

        assertEquals(5_000L, config.intervalMillis)
        assertEquals(2_500L, config.minUpdateIntervalMillis)
        assertEquals(0f, config.minUpdateDistanceMeters, 0f)
        assertEquals(Priority.PRIORITY_HIGH_ACCURACY, config.priority)
        assertFalse(config.waitForAccurateLocation)
    }

    @Test
    fun customLocationConfigSupportsMinDistanceAndRejectsInvalidValues() {
        val custom = LocationEngineConfig(
            intervalMillis = 1_000L,
            minUpdateDistanceMeters = 12.5f
        ).validate()

        assertEquals(1_000L, custom.intervalMillis)
        assertEquals(1_000L, custom.minUpdateIntervalMillis)
        assertEquals(12.5f, custom.minUpdateDistanceMeters, 0f)

        var invalidRejected = false
        try {
            LocationEngineConfig(intervalMillis = 0L).validate()
        } catch (_: IllegalArgumentException) {
            invalidRejected = true
        }
        assertTrue(invalidRejected)

        var negativeDistanceRejected = false
        try {
            LocationEngineConfig(minUpdateDistanceMeters = -1f).validate()
        } catch (_: IllegalArgumentException) {
            negativeDistanceRejected = true
        }
        assertTrue(negativeDistanceRejected)
    }

    @Test
    fun mapperPreservesCompleteMeasurementMetadataAndMockFlagWithoutDiscardingPoorAccuracy() {
        val measurement = LocationSampleMapper.fromRawFields(
            latitude = 37.8049,
            longitude = -122.4440,
            fixTimeMs = 1_760_000_000_000L,
            capturedAtMs = 1_760_000_000_215L,
            elapsedRealtimeNanos = 123_456_789_000L,
            hasAccuracy = true,
            accuracyMeters = 450.0, // Raw noisy fix must be preserved without aggressive filtering
            hasAltitude = true,
            altitudeMeters = 28.4,
            verticalAccuracyMeters = 3.2,
            hasSpeed = true,
            speedMps = 4.6,
            speedAccuracyMps = 0.5,
            hasBearing = true,
            bearingDegrees = 185.5,
            bearingAccuracyDegrees = 7.0,
            provider = "fused",
            isMock = true
        )

        assertNotNull(measurement)
        val sample = LocationSampleMapper.toNewGpsSample(
            measurement = measurement!!,
            ordinal = 7,
            sampleKey = "journey:jrn-1:7"
        )

        assertEquals(37.8049, sample.latitude, 0.0)
        assertEquals(-122.4440, sample.longitude, 0.0)
        assertEquals(1_760_000_000_000L, sample.timestamp)
        assertEquals(1_760_000_000_215L, sample.capturedAt)
        assertEquals(123_456_789_000L, sample.elapsedRealtimeNanos)
        assertEquals(450.0, sample.accuracyMeters, 0.0)
        assertEquals(28.4, sample.altitudeMeters!!, 0.0)
        assertEquals(3.2, sample.verticalAccuracyMeters!!, 0.0)
        assertEquals(4.6, sample.speedMps!!, 0.0)
        assertEquals(0.5, sample.speedAccuracyMps!!, 0.0)
        assertEquals(185.5, sample.bearingDegrees!!, 0.0)
        assertEquals(7.0, sample.bearingAccuracyDegrees!!, 0.0)
        assertEquals("fused", sample.provider)
        assertEquals("gps", sample.source)
        assertTrue(sample.isMock)
        assertEquals(7, sample.ordinal)
        assertEquals("journey:jrn-1:7", sample.sampleKey)
    }

    @Test
    fun mapperSanitizesNegativeOptionalHardwareMetadataAndRejectsInvalidCoordinates() {
        val nanRejected = LocationSampleMapper.fromRawFields(
            latitude = Double.NaN,
            longitude = -122.4,
            fixTimeMs = 1_000L,
            capturedAtMs = 1_000L,
            elapsedRealtimeNanos = null,
            hasAccuracy = true,
            accuracyMeters = 5.0,
            hasAltitude = false,
            altitudeMeters = 0.0,
            verticalAccuracyMeters = null,
            hasSpeed = false,
            speedMps = 0.0,
            speedAccuracyMps = null,
            hasBearing = false,
            bearingDegrees = 0.0,
            bearingAccuracyDegrees = null,
            provider = null,
            isMock = false
        )
        assertNull(nanRejected)

        val validFixWithNoisyMeta = LocationSampleMapper.fromRawFields(
            latitude = 51.5074,
            longitude = -0.1278,
            fixTimeMs = 0L,
            capturedAtMs = 1_760_000_005_000L,
            elapsedRealtimeNanos = 0L,
            hasAccuracy = false,
            accuracyMeters = -5.0,
            hasAltitude = false,
            altitudeMeters = 0.0,
            verticalAccuracyMeters = -2.0,
            hasSpeed = true,
            speedMps = -1.0,
            speedAccuracyMps = -0.2,
            hasBearing = true,
            bearingDegrees = 370.0,
            bearingAccuracyDegrees = -4.0,
            provider = " ",
            isMock = false
        )
        assertNotNull(validFixWithNoisyMeta)
        val mapped = LocationSampleMapper.toNewGpsSample(validFixWithNoisyMeta!!)
        assertEquals(1_760_000_005_000L, mapped.timestamp)
        assertNull(mapped.elapsedRealtimeNanos)
        assertEquals(LocationSampleMapper.UNKNOWN_ACCURACY_METERS, mapped.accuracyMeters, 0.0)
        assertNull(mapped.verticalAccuracyMeters)
        assertNull(mapped.speedMps)
        assertNull(mapped.speedAccuracyMps)
        assertEquals(10.0, mapped.bearingDegrees!!, 0.0001)
        assertNull(mapped.bearingAccuracyDegrees)
        assertEquals("fused", mapped.provider)
    }

    @Test
    fun mapperMapsZeroAndNonFiniteAccuracyToUnknownSentinelNotZero() {
        val zeroAccuracy = LocationSampleMapper.fromRawFields(
            latitude = 37.8049,
            longitude = -122.4440,
            fixTimeMs = 1_760_000_000_000L,
            capturedAtMs = 1_760_000_000_000L,
            elapsedRealtimeNanos = null,
            hasAccuracy = true,
            accuracyMeters = 0.0,
            hasAltitude = false,
            altitudeMeters = 0.0,
            verticalAccuracyMeters = null,
            hasSpeed = false,
            speedMps = 0.0,
            speedAccuracyMps = null,
            hasBearing = false,
            bearingDegrees = 0.0,
            bearingAccuracyDegrees = null,
            provider = "gps",
            isMock = false
        )!!
        assertEquals(LocationSampleMapper.UNKNOWN_ACCURACY_METERS, zeroAccuracy.accuracyMeters, 0.0)

        val nanSample = LocationSampleMapper.toNewGpsSample(
            zeroAccuracy.copy(accuracyMeters = Double.NaN)
        )
        assertEquals(LocationSampleMapper.UNKNOWN_ACCURACY_METERS, nanSample.accuracyMeters, 0.0)
    }

    @Test
    fun isUsableForAvailabilityRejectsInvalidStaleFutureAndPoorAccuracyFixes() {
        val nowMs = 1_760_000_000_000L
        val valid = NativeLocationMeasurement(
            latitude = 37.8049,
            longitude = -122.4440,
            timestampMs = nowMs - 2_000L,
            capturedAtMs = nowMs,
            elapsedRealtimeNanos = 50_000L,
            accuracyMeters = 12.0,
            altitudeMeters = null,
            verticalAccuracyMeters = null,
            speedMps = 1.0,
            speedAccuracyMps = null,
            bearingDegrees = 90.0,
            bearingAccuracyDegrees = null,
            provider = "fused",
            isMock = false
        )
        assertTrue(LocationSampleMapper.isUsableForAvailability(valid, nowMs))
        assertFalse(LocationSampleMapper.isUsableForAvailability(valid.copy(accuracyMeters = LocationSampleMapper.UNKNOWN_ACCURACY_METERS), nowMs))
        assertFalse(LocationSampleMapper.isUsableForAvailability(valid.copy(accuracyMeters = 5_001.0), nowMs))
        assertFalse(LocationSampleMapper.isUsableForAvailability(valid.copy(accuracyMeters = Double.NaN), nowMs))
        assertFalse(LocationSampleMapper.isUsableForAvailability(valid.copy(accuracyMeters = -1.0), nowMs))
        assertFalse(LocationSampleMapper.isUsableForAvailability(valid.copy(timestampMs = nowMs - 120_001L), nowMs))
        assertFalse(LocationSampleMapper.isUsableForAvailability(valid.copy(timestampMs = nowMs + 30_001L), nowMs))
        assertFalse(LocationSampleMapper.isUsableForAvailability(valid.copy(latitude = 91.0), nowMs))
        assertFalse(LocationSampleMapper.isUsableForAvailability(valid.copy(longitude = Double.NaN), nowMs))
    }
}
