package com.wayline.gps.tracking.db

internal fun TrackingSessionEntity.toDomain(): TrackingSession {
    val start = if (startLatitude != null && startLongitude != null) {
        GeoCoordinate(latitude = startLatitude, longitude = startLongitude)
    } else {
        null
    }
    val end = if (endLatitude != null && endLongitude != null) {
        GeoCoordinate(latitude = endLatitude, longitude = endLongitude)
    } else {
        null
    }
    return TrackingSession(
        id = id,
        name = name,
        status = status,
        source = source,
        providerKind = providerKind,
        createdAt = createdAt,
        startedAt = startedAt,
        endedAt = endedAt,
        updatedAt = updatedAt,
        durationMs = durationMs,
        distanceMeters = distanceMeters,
        averageSpeedMps = averageSpeedMps,
        maxSpeedMps = maxSpeedMps,
        sampleCount = sampleCount,
        filteredPointCount = filteredPointCount,
        startLocation = start,
        endLocation = end,
        startLabel = startLabel,
        endLabel = endLabel,
        previewCoordinatesJson = previewCoordinatesJson,
        sampleRevision = sampleRevision,
        statisticsVersion = statisticsVersion,
        finalizationToken = finalizationToken,
        checkpointCaptureAt = checkpointCaptureAt,
        finalizationBoundary = finalizationBoundary
    )
}

internal fun NewTrackingSession.toEntity(): TrackingSessionEntity {
    return TrackingSessionEntity(
        id = id.trim(),
        name = name.trim(),
        status = status,
        source = source,
        providerKind = providerKind.trim(),
        createdAt = createdAt,
        startedAt = startedAt,
        endedAt = endedAt,
        updatedAt = updatedAt,
        durationMs = durationMs,
        distanceMeters = distanceMeters,
        averageSpeedMps = averageSpeedMps,
        maxSpeedMps = maxSpeedMps,
        sampleCount = sampleCount,
        filteredPointCount = filteredPointCount,
        startLatitude = startLocation?.latitude,
        startLongitude = startLocation?.longitude,
        endLatitude = endLocation?.latitude,
        endLongitude = endLocation?.longitude,
        startLabel = startLabel,
        endLabel = endLabel,
        previewCoordinatesJson = previewCoordinatesJson,
        sampleRevision = sampleRevision,
        statisticsVersion = statisticsVersion,
        finalizationToken = finalizationToken,
        checkpointCaptureAt = checkpointCaptureAt,
        finalizationBoundary = finalizationBoundary
    )
}

internal fun GpsSampleEntity.toDomain(): GpsSampleRecord {
    return GpsSampleRecord(
        id = id,
        sessionId = sessionId,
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

internal fun NewGpsSample.toEntity(
    sessionId: String,
    assignedOrdinal: Int,
    assignedSampleKey: String
): GpsSampleEntity {
    return GpsSampleEntity(
        sessionId = sessionId,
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
