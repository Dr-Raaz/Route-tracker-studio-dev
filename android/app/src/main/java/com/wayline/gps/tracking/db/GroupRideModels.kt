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
    private const val KNOWN_ACCURACY_LIMIT_METERS = 5_000.0
    private const val MAX_PLAUSIBLE_SPEED_MPS = 90.0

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

    internal fun isValidCoordinate(latitude: Double, longitude: Double): Boolean {
        return latitude.isFinite() &&
            longitude.isFinite() &&
            latitude >= -90.0 &&
            latitude <= 90.0 &&
            longitude >= -180.0 &&
            longitude <= 180.0
    }

    private fun knownAccuracyOrNull(accuracyMeters: Double): Double? {
        return accuracyMeters.takeIf {
            it.isFinite() && it >= 0.0 && it < KNOWN_ACCURACY_LIMIT_METERS
        }
    }

    /**
     * Evaluates whether a chronological transition from [lastAccepted] to [candidate]
     * is plausible enough to advance route distance/geometry, returning the positive
     * segment distance in meters when accepted or `null` when excluded as a spike/teleport.
     * Raw samples remain preserved in storage regardless of filter outcome.
     */
    internal fun evaluateSegmentDistanceMeters(
        lastAccepted: GroupRideSampleRecord,
        candidate: GroupRideSampleRecord
    ): Double? {
        if (!isValidCoordinate(candidate.latitude, candidate.longitude)) return null
        val dtMs = candidate.timestamp - lastAccepted.timestamp
        if (dtMs <= 0L) return null

        val segMeters = haversineMeters(
            lastAccepted.latitude,
            lastAccepted.longitude,
            candidate.latitude,
            candidate.longitude
        )
        if (!segMeters.isFinite()) return null

        val dtSec = dtMs / 1000.0
        val impliedSpeedMps = segMeters / dtSec
        val prevAcc = knownAccuracyOrNull(lastAccepted.accuracyMeters)
        val currAcc = knownAccuracyOrNull(candidate.accuracyMeters)
        val combinedUncertainty = if (prevAcc != null && currAcc != null) {
            maxOf(25.0, prevAcc + currAcc)
        } else {
            50.0
        }
        val isDegradedAccuracyHop = prevAcc != null &&
            currAcc != null &&
            prevAcc <= 25.0 &&
            currAcc > 120.0 &&
            segMeters > maxOf(80.0, currAcc * 1.5)
        val isHighUncertaintyHop = currAcc != null &&
            currAcc > 150.0 &&
            segMeters > maxOf(50.0, combinedUncertainty * 1.5)
        val isSpeedSpike = impliedSpeedMps > MAX_PLAUSIBLE_SPEED_MPS &&
            segMeters > combinedUncertainty + 35.0

        return if (isDegradedAccuracyHop || isHighUncertaintyHop || isSpeedSpike) {
            null
        } else {
            segMeters
        }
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
        var firstAccepted: GroupRideSampleRecord? = null
        var lastAccepted: GroupRideSampleRecord? = null
        val acceptedCoords = ArrayList<Pair<Double, Double>>(samplesChronological.size)

        for (curr in samplesChronological) {
            if (!isValidCoordinate(curr.latitude, curr.longitude)) continue
            val anchor = lastAccepted
            if (anchor == null) {
                firstAccepted = curr
                lastAccepted = curr
                acceptedCoords.add(curr.longitude to curr.latitude)
                curr.speedMps?.takeIf { it.isFinite() && it >= 0.0 }?.let { spd ->
                    maxSpeed = if (maxSpeed == null) spd else maxOf(maxSpeed!!, spd)
                }
            } else {
                val segMeters = evaluateSegmentDistanceMeters(anchor, curr)
                if (segMeters != null) {
                    distance += segMeters
                    lastAccepted = curr
                    acceptedCoords.add(curr.longitude to curr.latitude)
                    curr.speedMps?.takeIf { it.isFinite() && it >= 0.0 }?.let { spd ->
                        maxSpeed = if (maxSpeed == null) spd else maxOf(maxSpeed!!, spd)
                    }
                }
            }
        }

        val firstSample = samplesChronological.first()
        val lastSample = samplesChronological.last()
        val startCoord = firstAccepted?.let { GeoCoordinate(it.latitude, it.longitude) }
            ?: firstSample.takeIf { isValidCoordinate(it.latitude, it.longitude) }
                ?.let { GeoCoordinate(it.latitude, it.longitude) }
        val endCoord = lastAccepted?.let { GeoCoordinate(it.latitude, it.longitude) }
            ?: lastSample.takeIf { isValidCoordinate(it.latitude, it.longitude) }
                ?.let { GeoCoordinate(it.latitude, it.longitude) }

        val effectiveStart = minOf(startedAtMs, firstSample.timestamp)
        val effectiveEnd = maxOf(endedAtMs ?: lastSample.timestamp, lastSample.timestamp)
        val durationMs = maxOf(0L, effectiveEnd - effectiveStart)
        val avgSpeed = if (durationMs > 0L && distance > 0.0) {
            distance / (durationMs / 1000.0)
        } else {
            null
        }

        val preview = downsamplePreviewPairsJson(acceptedCoords)
        val checkpointCapture = samplesChronological.maxOfOrNull { it.capturedAt }

        return ComputedStats(
            totalDistanceMeters = distance,
            averageSpeedMps = avgSpeed,
            maxSpeedMps = maxSpeed,
            durationMs = durationMs,
            startLocation = startCoord,
            endLocation = endCoord,
            previewCoordinatesJson = preview,
            checkpointCaptureAt = checkpointCapture
        )
    }

    /**
     * O(1) incremental stats calculation for strictly chronological tail appends.
     * Callers must fall back to [compute] if timestamps overlap/invert relative to [priorTailChronological]
     * or if a non-empty [priorTailChronological] yields no valid anchor.
     */
    fun computeIncremental(
        existingRecord: GroupRideRecordEntity,
        earliestSample: GroupRideSampleRecord?,
        priorTailChronological: List<GroupRideSampleRecord>,
        newSamplesChronological: List<GroupRideSampleRecord>
    ): ComputedStats? {
        if (newSamplesChronological.isEmpty()) {
            return ComputedStats(
                totalDistanceMeters = existingRecord.distanceMeters,
                averageSpeedMps = existingRecord.averageSpeedMps,
                maxSpeedMps = existingRecord.maxSpeedMps,
                durationMs = existingRecord.durationMs,
                startLocation = if (existingRecord.startLatitude != null && existingRecord.startLongitude != null) {
                    GeoCoordinate(existingRecord.startLatitude, existingRecord.startLongitude)
                } else {
                    null
                },
                endLocation = if (existingRecord.endLatitude != null && existingRecord.endLongitude != null) {
                    GeoCoordinate(existingRecord.endLatitude, existingRecord.endLongitude)
                } else {
                    null
                },
                previewCoordinatesJson = existingRecord.previewCoordinatesJson,
                checkpointCaptureAt = existingRecord.checkpointCaptureAt
            )
        }

        var lastAccepted: GroupRideSampleRecord? = null
        if (priorTailChronological.isNotEmpty()) {
            // The persisted end coordinate is the last accepted route anchor. A bounded
            // raw-sample tail may start after that anchor (for example, after >16 rejected
            // GPS spikes), so never assume its first valid sample is an accepted anchor.
            val persistedEndLatitude = existingRecord.endLatitude
            val persistedEndLongitude = existingRecord.endLongitude
            if (persistedEndLatitude != null && persistedEndLongitude != null) {
                val anchorIndex = priorTailChronological.indexOfFirst { sample ->
                    sample.latitude == persistedEndLatitude &&
                        sample.longitude == persistedEndLongitude
                }
                if (anchorIndex < 0) return null
                lastAccepted = priorTailChronological[anchorIndex]
                for (index in anchorIndex + 1 until priorTailChronological.size) {
                    val tailSample = priorTailChronological[index]
                    if (!isValidCoordinate(tailSample.latitude, tailSample.longitude)) continue
                    val currentAnchor = lastAccepted ?: continue
                    if (evaluateSegmentDistanceMeters(currentAnchor, tailSample) != null) {
                        lastAccepted = tailSample
                    }
                }
            } else if (existingRecord.sampleCount > 0) {
                // Existing raw samples without a persisted accepted endpoint cannot be
                // safely reconstructed from a truncated tail.
                return null
            }
        }

        var totalDistance = existingRecord.distanceMeters
        var maxSpeed = existingRecord.maxSpeedMps
        var firstNewAccepted: GroupRideSampleRecord? = null
        val newAcceptedCoords = ArrayList<Pair<Double, Double>>(newSamplesChronological.size)

        for (curr in newSamplesChronological) {
            if (!isValidCoordinate(curr.latitude, curr.longitude)) continue
            val currentAnchor = lastAccepted
            if (currentAnchor == null) {
                firstNewAccepted = curr
                lastAccepted = curr
                newAcceptedCoords.add(curr.longitude to curr.latitude)
                curr.speedMps?.takeIf { it.isFinite() && it >= 0.0 }?.let { spd ->
                    maxSpeed = if (maxSpeed == null) spd else maxOf(maxSpeed!!, spd)
                }
            } else {
                val segMeters = evaluateSegmentDistanceMeters(currentAnchor, curr)
                if (segMeters != null) {
                    totalDistance += segMeters
                    lastAccepted = curr
                    newAcceptedCoords.add(curr.longitude to curr.latitude)
                    curr.speedMps?.takeIf { it.isFinite() && it >= 0.0 }?.let { spd ->
                        maxSpeed = if (maxSpeed == null) spd else maxOf(maxSpeed!!, spd)
                    }
                }
            }
        }

        val earliestTs = earliestSample?.timestamp ?: newSamplesChronological.first().timestamp
        val latestTs = newSamplesChronological.last().timestamp
        val effectiveStart = minOf(existingRecord.startedAt, earliestTs)
        val effectiveEnd = maxOf(existingRecord.endedAt ?: latestTs, latestTs)
        val durationMs = maxOf(0L, effectiveEnd - effectiveStart)
        val avgSpeed = if (durationMs > 0L && totalDistance > 0.0) {
            totalDistance / (durationMs / 1000.0)
        } else {
            null
        }

        val existingStart = if (existingRecord.startLatitude != null && existingRecord.startLongitude != null) {
            GeoCoordinate(existingRecord.startLatitude, existingRecord.startLongitude)
        } else {
            null
        }
        val startCoord = existingStart
            ?: firstNewAccepted?.let { GeoCoordinate(it.latitude, it.longitude) }
            ?: earliestSample?.takeIf { isValidCoordinate(it.latitude, it.longitude) }
                ?.let { GeoCoordinate(it.latitude, it.longitude) }

        val endCoord = lastAccepted?.let { GeoCoordinate(it.latitude, it.longitude) }
            ?: if (existingRecord.endLatitude != null && existingRecord.endLongitude != null) {
                GeoCoordinate(existingRecord.endLatitude, existingRecord.endLongitude)
            } else {
                null
            }

        val mergedPreviewCoords = if (newAcceptedCoords.isEmpty() && existingRecord.previewCoordinatesJson != "[]") {
            null
        } else {
            parsePreviewPairsJson(existingRecord.previewCoordinatesJson) + newAcceptedCoords
        }
        val previewJson = if (mergedPreviewCoords != null) {
            downsamplePreviewPairsJson(mergedPreviewCoords)
        } else {
            existingRecord.previewCoordinatesJson
        }

        val latestBatchCapture = newSamplesChronological.maxOf { it.capturedAt }
        val checkpointCapture = maxOf(existingRecord.checkpointCaptureAt ?: Long.MIN_VALUE, latestBatchCapture)
            .takeIf { it != Long.MIN_VALUE }

        return ComputedStats(
            totalDistanceMeters = totalDistance,
            averageSpeedMps = avgSpeed,
            maxSpeedMps = maxSpeed,
            durationMs = durationMs,
            startLocation = startCoord,
            endLocation = endCoord,
            previewCoordinatesJson = previewJson,
            checkpointCaptureAt = checkpointCapture
        )
    }

    internal fun parsePreviewPairsJson(rawJson: String): List<Pair<Double, Double>> {
        val trimmed = rawJson.trim()
        if (trimmed.length < 4 || !trimmed.startsWith("[") || !trimmed.endsWith("]")) {
            return emptyList()
        }
        val pairs = ArrayList<Pair<Double, Double>>()
        var i = 1
        val end = trimmed.length - 1
        while (i < end) {
            val open = trimmed.indexOf('[', i)
            if (open < 0 || open >= end) break
            val close = trimmed.indexOf(']', open + 1)
            if (close < 0 || close >= end) break
            val comma = trimmed.indexOf(',', open + 1)
            if (comma in (open + 1) until close) {
                val lng = trimmed.substring(open + 1, comma).trim().toDoubleOrNull()
                val lat = trimmed.substring(comma + 1, close).trim().toDoubleOrNull()
                if (lng != null && lat != null && isValidCoordinate(lat, lng)) {
                    pairs.add(lng to lat)
                }
            }
            i = close + 1
        }
        return pairs
    }

    private fun downsamplePreviewPairsJson(coords: List<Pair<Double, Double>>): String {
        if (coords.isEmpty()) return "[]"
        val selected = if (coords.size <= MAX_PREVIEW_POINTS) {
            coords
        } else {
            val result = ArrayList<Pair<Double, Double>>(MAX_PREVIEW_POINTS)
            val step = (coords.size - 1).toDouble() / (MAX_PREVIEW_POINTS - 1).toDouble()
            for (i in 0 until MAX_PREVIEW_POINTS - 1) {
                val idx = minOf(coords.size - 1, (i * step).toInt())
                result.add(coords[idx])
            }
            result.add(coords.last())
            result
        }
        return buildString {
            append('[')
            selected.forEachIndexed { index, (lng, lat) ->
                if (index > 0) append(',')
                append('[')
                append(lng)
                append(',')
                append(lat)
                append(']')
            }
            append(']')
        }
    }
}
