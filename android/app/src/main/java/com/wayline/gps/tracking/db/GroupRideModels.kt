package com.wayline.gps.tracking.db

import kotlin.math.asin
import kotlin.math.cos
import kotlin.math.pow
import kotlin.math.sin
import kotlin.math.sqrt

enum class GroupRideLocalStatus(val wireValue: String) {
    RECORDING("recording"),
    COMPLETED("completed"),
    INTERRUPTED("interrupted");

    val isUnfinished: Boolean
        get() = this == RECORDING

    companion object {
        fun fromWireValue(value: String): GroupRideLocalStatus {
            return entries.firstOrNull { it.wireValue == value }
                ?: throw IllegalArgumentException("Unknown group ride local status: $value")
        }
    }
}

data class GroupRideRecord(
    val localRecordId: String,
    val rideId: String,
    val participantUserId: String?,
    val trackingSessionId: String,
    val name: String,
    val groupUsername: String?,
    val destination: String?,
    val transportCategory: String,
    val role: String,
    val status: GroupRideLocalStatus,
    val participantCount: Int,
    val participantNamesJson: String,
    val createdAt: Long,
    val startedAt: Long,
    val endedAt: Long?,
    val updatedAt: Long,
    val durationMs: Long,
    val distanceMeters: Double,
    val averageSpeedMps: Double?,
    val maxSpeedMps: Double?,
    val sampleCount: Int,
    val startLocation: GeoCoordinate?,
    val endLocation: GeoCoordinate?,
    val previewCoordinatesJson: String,
    val checkpointCaptureAt: Long?
)

data class NewGroupRideRecord(
    val rideId: String,
    val participantUserId: String,
    val trackingSessionId: String,
    val localRecordId: String = "grr:$trackingSessionId",
    val name: String,
    val groupUsername: String? = null,
    val destination: String? = null,
    val transportCategory: String = "car",
    val role: String = "rider",
    val status: GroupRideLocalStatus = GroupRideLocalStatus.RECORDING,
    val participantCount: Int = 1,
    val participantNamesJson: String = "[]",
    val createdAt: Long,
    val startedAt: Long = createdAt,
    val endedAt: Long? = null,
    val updatedAt: Long = createdAt
)

data class GroupRideMetadataUpdate(
    val name: String? = null,
    val groupUsername: String? = null,
    val destination: String? = null,
    val transportCategory: String? = null,
    val role: String? = null,
    val participantCount: Int? = null,
    val participantNamesJson: String? = null,
    val updatedAt: Long? = null
)

data class GroupRideSampleRecord(
    val id: Long,
    val localRecordId: String,
    val rideId: String,
    val trackingSessionId: String,
    val ordinal: Int?,
    val sampleKey: String?,
    val latitude: Double,
    val longitude: Double,
    val timestamp: Long,
    val capturedAt: Long,
    val elapsedRealtimeNanos: Long?,
    val accuracyMeters: Double,
    val altitudeMeters: Double?,
    val verticalAccuracyMeters: Double?,
    val speedMps: Double?,
    val speedAccuracyMps: Double?,
    val bearingDegrees: Double?,
    val bearingAccuracyDegrees: Double?,
    val provider: String?,
    val source: String,
    val isMock: Boolean
)

data class GroupRideSamplePage(
    val localRecordId: String,
    val rideId: String,
    val afterSampleId: Long,
    val nextAfterSampleId: Long,
    val hasMore: Boolean,
    val samples: List<GroupRideSampleRecord>
)

data class GroupRideSampleAppendResult(
    val insertedSampleIds: List<Long>,
    val insertedCount: Int,
    val skippedCount: Int,
    val totalSampleCount: Int,
    val record: GroupRideRecord
)

internal fun GroupRideRecordEntity.toDomain(): GroupRideRecord {
    val start = if (startLatitude != null && startLongitude != null) {
        GeoCoordinate(startLatitude, startLongitude)
    } else {
        null
    }
    val end = if (endLatitude != null && endLongitude != null) {
        GeoCoordinate(endLatitude, endLongitude)
    } else {
        null
    }
    return GroupRideRecord(
        localRecordId = localRecordId,
        rideId = rideId,
        participantUserId = participantUserId,
        trackingSessionId = trackingSessionId,
        name = name,
        groupUsername = groupUsername,
        destination = destination,
        transportCategory = transportCategory,
        role = role,
        status = runCatching { GroupRideLocalStatus.fromWireValue(status) }
            .getOrDefault(GroupRideLocalStatus.COMPLETED),
        participantCount = participantCount,
        participantNamesJson = participantNamesJson,
        createdAt = createdAt,
        startedAt = startedAt,
        endedAt = endedAt,
        updatedAt = updatedAt,
        durationMs = durationMs,
        distanceMeters = distanceMeters,
        averageSpeedMps = averageSpeedMps,
        maxSpeedMps = maxSpeedMps,
        sampleCount = sampleCount,
        startLocation = start,
        endLocation = end,
        previewCoordinatesJson = previewCoordinatesJson,
        checkpointCaptureAt = checkpointCaptureAt
    )
}

internal fun NewGroupRideRecord.toEntity(): GroupRideRecordEntity {
    val cleanSessionId = trackingSessionId.trim()
    val cleanLocalRecordId = localRecordId.trim().ifEmpty { "grr:$cleanSessionId" }
    return GroupRideRecordEntity(
        localRecordId = cleanLocalRecordId,
        rideId = rideId.trim(),
        participantUserId = participantUserId.trim(),
        trackingSessionId = cleanSessionId,
        name = name.trim(),
        groupUsername = groupUsername?.trim()?.takeIf { it.isNotEmpty() },
        destination = destination?.trim()?.takeIf { it.isNotEmpty() },
        transportCategory = transportCategory.trim().ifEmpty { "car" },
        role = role.trim().ifEmpty { "rider" },
        status = status.wireValue,
        participantCount = maxOf(1, participantCount),
        participantNamesJson = participantNamesJson.ifBlank { "[]" },
        createdAt = createdAt,
        startedAt = startedAt,
        endedAt = endedAt,
        updatedAt = updatedAt
    )
}

internal fun GroupRideSampleEntity.toDomain(): GroupRideSampleRecord {
    return GroupRideSampleRecord(
        id = id,
        localRecordId = localRecordId,
        rideId = rideId,
        trackingSessionId = trackingSessionId,
        ordinal = ordinal,
        sampleKey = sampleKey,
        latitude = latitude,
        longitude = longitude,
        timestamp = timestamp,
        capturedAt = capturedAt,
        elapsedRealtimeNanos = elapsedRealtimeNanos,
        accuracyMeters = accuracyMeters,
        altitudeMeters = altitudeMeters,
        verticalAccuracyMeters = verticalAccuracyMeters,
        speedMps = speedMps,
        speedAccuracyMps = speedAccuracyMps,
        bearingDegrees = bearingDegrees,
        bearingAccuracyDegrees = bearingAccuracyDegrees,
        provider = provider,
        source = source,
        isMock = isMock
    )
}

internal fun NewGpsSample.toGroupRideEntity(
    localRecordId: String,
    rideId: String,
    trackingSessionId: String,
    assignedOrdinal: Int,
    assignedSampleKey: String
): GroupRideSampleEntity {
    return GroupRideSampleEntity(
        localRecordId = localRecordId,
        rideId = rideId,
        trackingSessionId = trackingSessionId,
        ordinal = assignedOrdinal,
        sampleKey = assignedSampleKey,
        latitude = latitude,
        longitude = longitude,
        timestamp = timestamp,
        capturedAt = capturedAt,
        elapsedRealtimeNanos = elapsedRealtimeNanos,
        accuracyMeters = accuracyMeters,
        altitudeMeters = altitudeMeters,
        verticalAccuracyMeters = verticalAccuracyMeters,
        speedMps = speedMps,
        speedAccuracyMps = speedAccuracyMps,
        bearingDegrees = bearingDegrees,
        bearingAccuracyDegrees = bearingAccuracyDegrees,
        provider = provider,
        source = source,
        isMock = isMock
    )
}

internal object GroupRideRouteStatsCalculator {
    private const val EARTH_RADIUS_METERS = 6_371_000.0
    private const val MAX_PREVIEW_POINTS = 64

    data class ComputedStats(
        val totalDistanceMeters: Double,
        val averageSpeedMps: Double?,
        val maxSpeedMps: Double?,
        val durationMs: Long,
        val startLocation: GeoCoordinate?,
        val endLocation: GeoCoordinate?,
        val previewCoordinatesJson: String,
        val checkpointCaptureAt: Long?
    )

    fun haversineMeters(
        lat1: Double,
        lng1: Double,
        lat2: Double,
        lng2: Double
    ): Double {
        val dLat = Math.toRadians(lat2 - lat1)
        val dLng = Math.toRadians(lng2 - lng1)
        val rLat1 = Math.toRadians(lat1)
        val rLat2 = Math.toRadians(lat2)
        val a = sin(dLat / 2.0).pow(2.0) +
            cos(rLat1) * cos(rLat2) * sin(dLng / 2.0).pow(2.0)
        val c = 2.0 * asin(minOf(1.0, sqrt(a)))
        return EARTH_RADIUS_METERS * c
    }

    fun compute(
        startedAtMs: Long,
        endedAtMs: Long?,
        samplesChronological: List<GroupRideSampleRecord>
    ): ComputedStats {
        if (samplesChronological.isEmpty()) {
            val duration = if (endedAtMs != null && endedAtMs >= startedAtMs) {
                endedAtMs - startedAtMs
            } else {
                0L
            }
            return ComputedStats(
                totalDistanceMeters = 0.0,
                averageSpeedMps = null,
                maxSpeedMps = null,
                durationMs = duration,
                startLocation = null,
                endLocation = null,
                previewCoordinatesJson = "[]",
                checkpointCaptureAt = null
            )
        }

        var distance = 0.0
        var maxSpeed: Double? = null
        var prev = samplesChronological.first()
        prev.speedMps?.takeIf { it.isFinite() && it >= 0.0 }?.let { maxSpeed = it }

        for (i in 1 until samplesChronological.size) {
            val curr = samplesChronological[i]
            val segMeters = haversineMeters(prev.latitude, prev.longitude, curr.latitude, curr.longitude)
            val dtSec = maxOf(0.0, (curr.timestamp - prev.timestamp) / 1000.0)
            // Ignore obvious single-fix spikes (> 85 m/s unless multi-point) while preserving raw points
            if (segMeters.isFinite() && (dtSec <= 0.0 || segMeters / dtSec <= 90.0)) {
                distance += segMeters
            }
            curr.speedMps?.takeIf { it.isFinite() && it >= 0.0 }?.let { spd ->
                maxSpeed = if (maxSpeed == null) spd else maxOf(maxSpeed!!, spd)
            }
            prev = curr
        }

        val first = samplesChronological.first()
        val last = samplesChronological.last()
        val effectiveStart = minOf(startedAtMs, first.timestamp)
        val effectiveEnd = maxOf(endedAtMs ?: last.timestamp, last.timestamp)
        val durationMs = maxOf(0L, effectiveEnd - effectiveStart)
        val avgSpeed = if (durationMs > 0L && distance > 0.0) {
            distance / (durationMs / 1000.0)
        } else {
            null
        }

        val preview = downsamplePreviewJson(samplesChronological)
        val checkpointCapture = samplesChronological.maxOfOrNull { it.capturedAt }

        return ComputedStats(
            totalDistanceMeters = distance,
            averageSpeedMps = avgSpeed,
            maxSpeedMps = maxSpeed,
            durationMs = durationMs,
            startLocation = GeoCoordinate(first.latitude, first.longitude),
            endLocation = GeoCoordinate(last.latitude, last.longitude),
            previewCoordinatesJson = preview,
            checkpointCaptureAt = checkpointCapture
        )
    }

    private fun downsamplePreviewJson(samples: List<GroupRideSampleRecord>): String {
        if (samples.isEmpty()) return "[]"
        val selected = if (samples.size <= MAX_PREVIEW_POINTS) {
            samples
        } else {
            val result = ArrayList<GroupRideSampleRecord>(MAX_PREVIEW_POINTS)
            val step = (samples.size - 1).toDouble() / (MAX_PREVIEW_POINTS - 1).toDouble()
            for (i in 0 until MAX_PREVIEW_POINTS) {
                val idx = minOf(samples.size - 1, (i * step).toInt())
                result.add(samples[idx])
            }
            result
        }
        return buildString {
            append('[')
            selected.forEachIndexed { index, sample ->
                if (index > 0) append(',')
                append('[')
                append(sample.longitude)
                append(',')
                append(sample.latitude)
                append(']')
            }
            append(']')
        }
    }
}
