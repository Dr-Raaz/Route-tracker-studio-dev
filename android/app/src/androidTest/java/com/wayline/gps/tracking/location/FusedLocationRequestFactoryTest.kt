package com.wayline.gps.tracking.location

import android.location.Location
import android.os.Build
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.google.android.gms.location.Priority
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class FusedLocationRequestFactoryTest {

    @Test
    fun buildsDefaultFiveSecondHighAccuracyLocationRequest() {
        val request = FusedLocationRequestFactory.build(LocationEngineConfig())

        assertEquals(5_000L, request.intervalMillis)
        assertEquals(2_500L, request.minUpdateIntervalMillis)
        assertEquals(0f, request.minUpdateDistanceMeters, 0f)
        assertEquals(Priority.PRIORITY_HIGH_ACCURACY, request.priority)
        assertFalse(request.isWaitForAccurateLocation)
    }

    @Test
    fun buildsCustomDistanceFilterLocationRequest() {
        val request = FusedLocationRequestFactory.build(
            LocationEngineConfig(
                intervalMillis = 10_000L,
                minUpdateIntervalMillis = 5_000L,
                maxUpdateDelayMillis = 20_000L,
                minUpdateDistanceMeters = 15f,
                priority = Priority.PRIORITY_HIGH_ACCURACY,
                waitForAccurateLocation = true
            )
        )

        assertEquals(10_000L, request.intervalMillis)
        assertEquals(5_000L, request.minUpdateIntervalMillis)
        assertEquals(20_000L, request.maxUpdateDelayMillis)
        assertEquals(15f, request.minUpdateDistanceMeters, 0f)
        assertTrue(request.isWaitForAccurateLocation)
    }

    @Test
    fun mapsFrameworkAndroidLocationToNativeMeasurementWithoutLoss() {
        val location = Location("fused").apply {
            latitude = 37.8049
            longitude = -122.4440
            time = 1_760_000_000_000L
            elapsedRealtimeNanos = 55_000_000_000L
            accuracy = 8.5f
            altitude = 19.25
            speed = 3.2f
            bearing = 140.0f
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                verticalAccuracyMeters = 2.5f
                speedAccuracyMetersPerSecond = 0.4f
                bearingAccuracyDegrees = 6.0f
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                isMock = true
            }
        }

        val mapped = LocationSampleMapper.fromAndroidLocation(location, capturedAtMs = 1_760_000_000_123L)
        assertNotNull(mapped)
        mapped!!

        assertEquals(37.8049, mapped.latitude, 0.0)
        assertEquals(-122.4440, mapped.longitude, 0.0)
        assertEquals(1_760_000_000_000L, mapped.timestampMs)
        assertEquals(1_760_000_000_123L, mapped.capturedAtMs)
        assertEquals(55_000_000_000L, mapped.elapsedRealtimeNanos)
        assertEquals(8.5, mapped.accuracyMeters, 0.01)
        assertEquals(19.25, mapped.altitudeMeters!!, 0.001)
        assertEquals(3.2, mapped.speedMps!!, 0.01)
        assertEquals(140.0, mapped.bearingDegrees!!, 0.01)
        assertEquals("fused", mapped.provider)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            assertEquals(2.5, mapped.verticalAccuracyMeters!!, 0.01)
            assertEquals(0.4, mapped.speedAccuracyMps!!, 0.01)
            assertEquals(6.0, mapped.bearingAccuracyDegrees!!, 0.01)
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            assertTrue(mapped.isMock)
        }
    }

    @Test
    fun mapsAndroidLocationWithoutHorizontalAccuracyToUnknownSentinel() {
        val noAccuracyLocation = Location("fused").apply {
            latitude = 37.8055
            longitude = -122.4435
            time = 1_760_000_010_000L
        }

        val mapped = LocationSampleMapper.fromAndroidLocation(
            noAccuracyLocation,
            capturedAtMs = 1_760_000_010_050L
        )
        assertNotNull(mapped)
        assertEquals(LocationSampleMapper.UNKNOWN_ACCURACY_METERS, mapped!!.accuracyMeters, 0.0)
    }
}
