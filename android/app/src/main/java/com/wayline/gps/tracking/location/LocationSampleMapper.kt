package com.wayline.gps.tracking.location

import android.location.Location
import android.os.Build
import com.wayline.gps.tracking.db.NewGpsSample

/**
 * Maps Android framework [Location] fixes into [NativeLocationMeasurement] and
 * [NewGpsSample] records while retaining raw measurements and available accuracy metadata.
 */
object LocationSampleMapper {

    fun fromAndroidLocation(
        location: Location,
        capturedAtMs: Long
    ): NativeLocationMeasurement? {
        val elapsedNanos = location.elapsedRealtimeNanos.takeIf { it > 0L }
        val verticalAccuracy = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && location.hasVerticalAccuracy()) {
            location.verticalAccuracyMeters.toDouble()
        } else {
            null
        }
        val speedAccuracy = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && location.hasSpeedAccuracy()) {
            location.speedAccuracyMetersPerSecond.toDouble()
        } else {
            null
        }
        val bearingAccuracy = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && location.hasBearingAccuracy()) {
            location.bearingAccuracyDegrees.toDouble()
        } else {
            null
        }
        val isMock = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            location.isMock
        } else {
            @Suppress("DEPRECATION")
            location.isFromMockProvider
        }

        return fromRawFields(
            latitude = location.latitude,
            longitude = location.longitude,
            fixTimeMs = location.time,
            capturedAtMs = capturedAtMs,
            elapsedRealtimeNanos = elapsedNanos,
            hasAccuracy = location.hasAccuracy(),
            accuracyMeters = location.accuracy.toDouble(),
            hasAltitude = location.hasAltitude(),
            altitudeMeters = location.altitude,
            verticalAccuracyMeters = verticalAccuracy,
            hasSpeed = location.hasSpeed(),
            speedMps = location.speed.toDouble(),
            speedAccuracyMps = speedAccuracy,
            hasBearing = location.hasBearing(),
            bearingDegrees = location.bearing.toDouble(),
            bearingAccuracyDegrees = bearingAccuracy,
            provider = location.provider,
            isMock = isMock
        )
    }

    internal fun fromRawFields(
        latitude: Double,
        longitude: Double,
        fixTimeMs: Long,
        capturedAtMs: Long,
        elapsedRealtimeNanos: Long?,
        hasAccuracy: Boolean,
        accuracyMeters: Double,
        hasAltitude: Boolean,
        altitudeMeters: Double,
        verticalAccuracyMeters: Double?,
        hasSpeed: Boolean,
        speedMps: Double,
        speedAccuracyMps: Double?,
        hasBearing: Boolean,
        bearingDegrees: Double,
        bearingAccuracyDegrees: Double?,
        provider: String?,
        isMock: Boolean
    ): NativeLocationMeasurement? {
        if (!latitude.isFinite() || latitude < -90.0 || latitude > 90.0) {
            return null
        }
        if (!longitude.isFinite() || longitude < -180.0 || longitude > 180.0) {
            return null
        }

        val resolvedCapturedAt = if (capturedAtMs > 0L) capturedAtMs else maxOf(fixTimeMs, 1L)
        val resolvedTimestamp = if (fixTimeMs > 0L) fixTimeMs else resolvedCapturedAt
        val resolvedAccuracy = if (hasAccuracy && accuracyMeters.isFinite() && accuracyMeters > 0.0) {
            accuracyMeters
        } else {
            UNKNOWN_ACCURACY_METERS
        }
        val resolvedAltitude = if (hasAltitude && altitudeMeters.isFinite()) {
            altitudeMeters
        } else {
            null
        }
        val resolvedVerticalAccuracy = verticalAccuracyMeters?.takeIf { it.isFinite() && it >= 0.0 }
        val resolvedSpeed = if (hasSpeed && speedMps.isFinite() && speedMps >= 0.0) {
            speedMps
        } else {
            null
        }
        val resolvedSpeedAccuracy = speedAccuracyMps?.takeIf { it.isFinite() && it >= 0.0 }
        val resolvedBearing = if (hasBearing && bearingDegrees.isFinite()) {
            normalizeBearing(bearingDegrees)
        } else {
            null
        }
        val resolvedBearingAccuracy = bearingAccuracyDegrees?.takeIf { it.isFinite() && it >= 0.0 }
        val resolvedProvider = provider?.trim()?.takeIf { it.isNotEmpty() } ?: "fused"

        return NativeLocationMeasurement(
            latitude = latitude,
            longitude = longitude,
            timestampMs = resolvedTimestamp,
            capturedAtMs = resolvedCapturedAt,
            elapsedRealtimeNanos = elapsedRealtimeNanos?.takeIf { it > 0L },
            accuracyMeters = resolvedAccuracy,
            altitudeMeters = resolvedAltitude,
            verticalAccuracyMeters = resolvedVerticalAccuracy,
            speedMps = resolvedSpeed,
            speedAccuracyMps = resolvedSpeedAccuracy,
            bearingDegrees = resolvedBearing,
            bearingAccuracyDegrees = resolvedBearingAccuracy,
            provider = resolvedProvider,
            isMock = isMock
        )
    }

    fun toNewGpsSample(
        measurement: NativeLocationMeasurement,
        ordinal: Int? = null,
        sampleKey: String? = null,
        source: String = DEFAULT_SAMPLE_SOURCE
    ): NewGpsSample {
        val safeTimestamp = if (measurement.timestampMs > 0L) {
            measurement.timestampMs
        } else {
            maxOf(measurement.capturedAtMs, 1L)
        }
        val safeCapturedAt = if (measurement.capturedAtMs >= 0L) measurement.capturedAtMs else safeTimestamp
        val safeAccuracy = if (measurement.accuracyMeters.isFinite() && measurement.accuracyMeters > 0.0) {
            measurement.accuracyMeters
        } else {
            UNKNOWN_ACCURACY_METERS
        }

        return NewGpsSample(
            latitude = measurement.latitude,
            longitude = measurement.longitude,
            timestamp = safeTimestamp,
            capturedAt = safeCapturedAt,
            elapsedRealtimeNanos = measurement.elapsedRealtimeNanos?.takeIf { it > 0L },
            accuracyMeters = safeAccuracy,
            altitudeMeters = measurement.altitudeMeters?.takeIf { it.isFinite() },
            verticalAccuracyMeters = measurement.verticalAccuracyMeters?.takeIf { it.isFinite() && it >= 0.0 },
            speedMps = measurement.speedMps?.takeIf { it.isFinite() && it >= 0.0 },
            speedAccuracyMps = measurement.speedAccuracyMps?.takeIf { it.isFinite() && it >= 0.0 },
            bearingDegrees = measurement.bearingDegrees?.takeIf { it.isFinite() }?.let(::normalizeBearing),
            bearingAccuracyDegrees = measurement.bearingAccuracyDegrees?.takeIf { it.isFinite() && it >= 0.0 },
            provider = measurement.provider?.trim()?.takeIf { it.isNotEmpty() } ?: "fused",
            source = source.trim().takeIf { it.isNotEmpty() } ?: DEFAULT_SAMPLE_SOURCE,
            isMock = measurement.isMock,
            ordinal = ordinal,
            sampleKey = sampleKey
        )
    }

    fun hasValidCoordinates(measurement: NativeLocationMeasurement): Boolean {
        return measurement.latitude.isFinite() &&
            measurement.latitude in -90.0..90.0 &&
            measurement.longitude.isFinite() &&
            measurement.longitude in -180.0..180.0
    }

    fun isUsableForAvailability(
        measurement: NativeLocationMeasurement,
        nowMs: Long
    ): Boolean {
        if (!hasValidCoordinates(measurement)) {
            return false
        }
        if (
            !measurement.accuracyMeters.isFinite() ||
            measurement.accuracyMeters < 0.0 ||
            measurement.accuracyMeters > MAX_USABLE_AVAILABILITY_ACCURACY_METERS
        ) {
            return false
        }
        if (measurement.timestampMs <= 0L) {
            return false
        }
        val ageMs = nowMs - measurement.timestampMs
        if (ageMs > MAX_USABLE_AVAILABILITY_AGE_MS) {
            return false
        }
        if (ageMs < -MAX_USABLE_AVAILABILITY_FUTURE_TOLERANCE_MS) {
            return false
        }
        return true
    }

    private fun normalizeBearing(rawBearing: Double): Double {
        val mod = rawBearing % 360.0
        return if (mod < 0.0) mod + 360.0 else mod
    }

    const val DEFAULT_SAMPLE_SOURCE = "gps"
    const val UNKNOWN_ACCURACY_METERS = 9_999.0
    const val MAX_USABLE_AVAILABILITY_ACCURACY_METERS = 5_000.0
    const val MAX_USABLE_AVAILABILITY_AGE_MS = 120_000L
    const val MAX_USABLE_AVAILABILITY_FUTURE_TOLERANCE_MS = 30_000L
}
