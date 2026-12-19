package com.wayline.gps.tracking.db

import com.wayline.gps.tracking.location.LocationEngineConfig
import com.wayline.gps.tracking.location.TrackingConsumerId
import com.wayline.gps.tracking.service.TrackingNotificationState
import com.wayline.gps.tracking.service.TrackingNotificationStateFormatter
import com.wayline.gps.tracking.service.TrackingNotificationStopTarget
import com.wayline.gps.tracking.service.TrackingServiceController
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class GroupRideRecordingTest {

    @Test
    fun repositoryTracksDistanceSpeedChronologyMetadataOwnershipAndTerminalStatusProtection() = runTest {
        val store = InMemoryGroupRideStore()
        var now = 1_760_000_000_000L
        val repository = GroupRideRepository(
            localStore = store,
            ioDispatcher = UnconfinedTestDispatcher(testScheduler),
            clockMs = { now }
        )

        val created = repository.startOrResumeRecord(
            NewGroupRideRecord(
                rideId = "gr-1",
                participantUserId = "user-a",
                trackingSessionId = "grs-gr-1-a",
                name = "Marin Headlands",
                groupUsername = "marin_loop",
                destination = "Hawk Hill",
                transportCategory = "bicycle",
                role = "leader",
                participantCount = 4,
                participantNamesJson = """["Alex","Sam","Kai","Mina"]""",
                createdAt = now
            )
        )
        assertEquals(GroupRideLocalStatus.RECORDING, created.status)
        assertEquals("grr:grs-gr-1-a", created.localRecordId)

        now += 4_000L
        repository.appendSamples(
            localRecordId = created.localRecordId,
            samples = listOf(
                NewGpsSample(
                    latitude = 37.8260,
                    longitude = -122.4990,
                    timestamp = now,
                    accuracyMeters = 5.0,
                    speedMps = 7.2,
                    sampleKey = "gr-k-1"
                ),
                NewGpsSample(
                    latitude = 37.8260,
                    longitude = -122.4990,
                    timestamp = now,
                    accuracyMeters = 5.0,
                    speedMps = 7.2,
                    sampleKey = "gr-k-1" // idempotent duplicate skipped
                ),
                NewGpsSample(
                    latitude = 37.8275,
                    longitude = -122.4990,
                    timestamp = now + 10_000L,
                    accuracyMeters = 4.0,
                    speedMps = 9.5,
                    sampleKey = "gr-k-2"
                )
            ),
            expectedParticipantUserId = "user-a"
        )

        val afterSamples = repository.getRecord("gr-1", "user-a")!!
        assertEquals(2, afterSamples.sampleCount)
        assertTrue(afterSamples.distanceMeters > 100.0)
        assertEquals(9.5, afterSamples.maxSpeedMps!!, 0.001)
        assertNotNull(afterSamples.startLocation)
        assertNotNull(afterSamples.endLocation)
        assertTrue(afterSamples.previewCoordinatesJson.startsWith("[["))

        now += 20_000L
        repository.updateMetadata(
            localRecordId = created.localRecordId,
            update = GroupRideMetadataUpdate(participantCount = 5, participantNamesJson = """["Alex","Sam","Kai","Mina","Leo"]"""),
            expectedParticipantUserId = "user-a"
        )
        assertEquals(5, repository.getRecord("gr-1", "user-a")!!.participantCount)

        // Wrong account cannot read, modify, or delete User A's record.
        assertNull(repository.getRecord("gr-1", "user-b"))
        assertFalse(repository.deleteRecordForParticipant("gr-1", "user-b", created.localRecordId))

        val completed = repository.finalizeRecord(
            localRecordId = created.localRecordId,
            status = GroupRideLocalStatus.COMPLETED,
            endedAt = now,
            expectedParticipantUserId = "user-a"
        )
        assertEquals(GroupRideLocalStatus.COMPLETED, completed.status)

        // Subsequent teardown INTERRUPTED must never overwrite COMPLETED
        val postDestroy = repository.finalizeRecord(
            localRecordId = created.localRecordId,
            status = GroupRideLocalStatus.INTERRUPTED,
            endedAt = now + 5_000L,
            expectedParticipantUserId = "user-a"
        )
        assertEquals(GroupRideLocalStatus.COMPLETED, postDestroy.status)

        val deleted = repository.deleteRecordForParticipant("gr-1", "user-a", created.localRecordId)
        assertTrue(deleted)
        assertNull(repository.getRecord("gr-1", "user-a"))
        assertFalse(repository.deleteRecordForParticipant("gr-1", "user-a", created.localRecordId))
    }

    @Test
    fun notificationFormatterHandlesGroupRideAndMultiConsumerStatesWithoutBreakingExistingTargets() {
        val groupOnly = TrackingNotificationStateFormatter.format(
            TrackingNotificationState(
                isRouteRecording = false,
                isGroupRideRecording = true,
                groupRideName = "Sunday Cruise",
                groupRideSampleCount = 18
            )
        )
        assertEquals("Sunday Cruise", groupOnly.title)
        assertEquals("Recording group ride (18 samples)", groupOnly.body)
        assertEquals(TrackingNotificationStopTarget.NONE, groupOnly.stopTarget)

        val merged = LocationEngineConfig.merge(
            listOf(
                TrackingServiceController.defaultConfigForConsumer(TrackingConsumerId.FAMILY_LIVE_SHARE),
                TrackingServiceController.defaultConfigForConsumer(TrackingConsumerId.GROUP_RIDE_RECORDING)
            )
        )
        assertEquals(4_000L, merged.intervalMillis)
        assertEquals(2_000L, merged.minUpdateIntervalMillis)
    }

    @Test
    fun incrementalStatsMatchFullComputationOverChronologicalStreamAndFilterSpikesWithoutDroppingRawSamples() {
        val baseTime = 1_760_000_000_000L
        val samples = ArrayList<GroupRideSampleRecord>(220)
        var currentLat = 37.7749
        val lng = -122.4194
        for (i in 0 until 220) {
            val ts = if (i == 50) {
                // Non-monotonic / duplicate timestamp far away: must NOT count as teleport
                samples.last().timestamp
            } else {
                baseTime + i * 4_000L
            }
            val lat = when (i) {
                50 -> 37.9000
                100 -> 40.7128 // Spatial spike (> 90 m/s with degraded accuracy)
                else -> currentLat
            }
            val sampleLng = when (i) {
                50 -> -122.5500
                100 -> -74.0060
                else -> lng
            }
            val acc = when (i) {
                100 -> 400.0
                120 -> 9999.0 // UNKNOWN_ACCURACY_METERS on genuine short step must stay accepted
                else -> 5.0
            }
            samples.add(
                GroupRideSampleRecord(
                    id = (i + 1).toLong(),
                    localRecordId = "grr:grs-inc",
                    rideId = "gr-inc",
                    trackingSessionId = "grs-inc",
                    ordinal = i,
                    sampleKey = "k:$i",
                    latitude = lat,
                    longitude = sampleLng,
                    timestamp = ts,
                    capturedAt = ts + 50L,
                    elapsedRealtimeNanos = (i + 1) * 4_000_000_000L,
                    accuracyMeters = acc,
                    altitudeMeters = null,
                    verticalAccuracyMeters = null,
                    speedMps = if (i == 50 || i == 100) 150.0 else 10.0,
                    speedAccuracyMps = null,
                    bearingDegrees = null,
                    bearingAccuracyDegrees = null,
                    provider = "fused",
                    source = "gps",
                    isMock = false
                )
            )
            if (i != 50 && i != 100) {
                currentLat += 0.00035
            }
        }

        // Fold incrementally sample-by-sample using computeIncremental and compare with full compute
        var runningEntity = NewGroupRideRecord(
            rideId = "gr-inc",
            participantUserId = "user-a",
            trackingSessionId = "grs-inc",
            name = "Long Highway Run",
            createdAt = baseTime,
            startedAt = baseTime
        ).toEntity()
        val earliest = samples.first()
        val acceptedSoFar = ArrayList<GroupRideSampleRecord>()
        for (sample in samples) {
            val prevTail = acceptedSoFar.takeLast(16)
            val prevLast = acceptedSoFar.lastOrNull()
            val incrementalStats = if (prevLast == null || sample.timestamp > prevLast.timestamp) {
                GroupRideRouteStatsCalculator.computeIncremental(
                    existingRecord = runningEntity,
                    earliestSample = earliest.takeIf { acceptedSoFar.isNotEmpty() },
                    priorTailChronological = prevTail,
                    newSamplesChronological = listOf(sample)
                )
            } else {
                null
            }
            // A missing prior anchor in the bounded tail must trigger the same canonical
            // fallback used by GroupRideRepository, never silently reset the route anchor.
            val stats = incrementalStats ?: GroupRideRouteStatsCalculator.compute(
                startedAtMs = runningEntity.startedAt,
                endedAtMs = runningEntity.endedAt,
                samplesChronological = acceptedSoFar + sample
            )
            acceptedSoFar.add(sample)
            runningEntity = runningEntity.copy(
                sampleCount = acceptedSoFar.size,
                distanceMeters = stats.totalDistanceMeters,
                averageSpeedMps = stats.averageSpeedMps,
                maxSpeedMps = stats.maxSpeedMps,
                durationMs = stats.durationMs,
                startLatitude = stats.startLocation?.latitude,
                startLongitude = stats.startLocation?.longitude,
                endLatitude = stats.endLocation?.latitude,
                endLongitude = stats.endLocation?.longitude,
                previewCoordinatesJson = stats.previewCoordinatesJson,
                checkpointCaptureAt = stats.checkpointCaptureAt
            )
        }

        val fullStats = GroupRideRouteStatsCalculator.compute(
            startedAtMs = baseTime,
            endedAtMs = null,
            samplesChronological = samples
        )
        assertEquals(fullStats.totalDistanceMeters, runningEntity.distanceMeters, 1e-6)
        assertEquals(fullStats.maxSpeedMps!!, runningEntity.maxSpeedMps!!, 1e-6)
        assertEquals(fullStats.durationMs, runningEntity.durationMs)
        assertEquals(fullStats.checkpointCaptureAt, runningEntity.checkpointCaptureAt)
        // Normal points (~217 segments of ~38.9m) remain far below NYC jump
        assertTrue(fullStats.totalDistanceMeters in 7_000.0..10_000.0)
        assertTrue(GroupRideRouteStatsCalculator.parsePreviewPairsJson(runningEntity.previewCoordinatesJson).size <= 64)
        assertTrue(GroupRideRouteStatsCalculator.parsePreviewPairsJson(fullStats.previewCoordinatesJson).size <= 64)
    }

    @Test
    @Test
    fun incrementalStatsFallsBackWhenLastAcceptedAnchorFallsOutsideSixteenSampleTail() {
        val baseTime = 1_760_000_000_000L
        val anchor = GroupRideSampleRecord(
            id = 1L,
            localRecordId = "grr:grs-tail",
            rideId = "gr-tail",
            trackingSessionId = "grs-tail",
            ordinal = 0,
            sampleKey = "anchor",
            latitude = 37.7749,
            longitude = -122.4194,
            timestamp = baseTime,
            capturedAt = baseTime,
            elapsedRealtimeNanos = 1L,
            accuracyMeters = 5.0,
            altitudeMeters = null,
            verticalAccuracyMeters = null,
            speedMps = 8.0,
            speedAccuracyMps = null,
            bearingDegrees = null,
            bearingAccuracyDegrees = null,
            provider = "fused",
            source = "gps",
            isMock = false
        )
        val rejectedTail = (1..16).map { index ->
            val isBay = index % 2 == 0
            anchor.copy(
                id = index.toLong() + 1L,
                ordinal = index,
                sampleKey = "spike:$index",
                latitude = if (isBay) 37.7749 else 40.7128,
                longitude = if (isBay) -122.4194 else -74.0060,
                timestamp = baseTime + index * 4_000L,
                capturedAt = baseTime + index * 4_000L,
                elapsedRealtimeNanos = (index + 1L) * 4_000_000_000L,
                accuracyMeters = 5.0,
                speedMps = 10.0
            )
        }
        val existing = NewGroupRideRecord(
            rideId = "gr-tail",
            participantUserId = "user-a",
            trackingSessionId = "grs-tail",
            name = "Tail Anchor Recovery",
            createdAt = baseTime,
            startedAt = baseTime
        ).toEntity().copy(
            sampleCount = 17,
            distanceMeters = 0.0,
            startLatitude = anchor.latitude,
            startLongitude = anchor.longitude,
            endLatitude = anchor.latitude,
            endLongitude = anchor.longitude
        )
        val nextNormal = anchor.copy(
            id = 18L,
            ordinal = 17,
            sampleKey = "normal-after-spikes",
            latitude = 37.7755,
            timestamp = baseTime + 68_000L,
            capturedAt = baseTime + 68_000L,
            elapsedRealtimeNanos = 68_000_000_000L,
            speedMps = 9.0
        )

        val incremental = GroupRideRouteStatsCalculator.computeIncremental(
            existingRecord = existing,
            earliestSample = anchor,
            priorTailChronological = rejectedTail,
            newSamplesChronological = listOf(nextNormal)
        )

        assertNull("Missing persisted anchor in bounded tail must request canonical recomputation", incremental)
        val canonical = GroupRideRouteStatsCalculator.compute(
            startedAtMs = baseTime,
            endedAtMs = null,
            samplesChronological = listOf(anchor) + rejectedTail + nextNormal
        )
        assertTrue(canonical.totalDistanceMeters > 50.0)
        assertTrue(canonical.totalDistanceMeters < 100.0)
    }

    private class InMemoryGroupRideStore : GroupRideLocalStore {
        private val records = LinkedHashMap<String, GroupRideRecordEntity>()
        private val samples = ArrayList<GroupRideSampleEntity>()
        private var nextSampleId = 1L

        override suspend fun startOrResumeRecord(input: NewGroupRideRecord): GroupRideRecord {
            val entity = input.toEntity()
            records[entity.localRecordId] = entity
            return entity.toDomain()
        }

        override suspend fun getRecordByLocalId(localRecordId: String): GroupRideRecord? =
            records[localRecordId]?.toDomain()

        override suspend fun getRecord(rideId: String, participantUserId: String): GroupRideRecord? =
            records.values.firstOrNull {
                it.rideId == rideId && it.participantUserId == participantUserId
            }?.toDomain()

        override suspend fun getRecordsForParticipant(participantUserId: String): List<GroupRideRecord> =
            records.values.filter { it.participantUserId == participantUserId }
                .sortedByDescending { it.startedAt }
                .map { it.toDomain() }

        override suspend fun getUnfinishedRecordsForParticipant(participantUserId: String): List<GroupRideRecord> =
            records.values.filter {
                it.participantUserId == participantUserId && it.status == GroupRideLocalStatus.RECORDING.wireValue
            }.map { it.toDomain() }

        override suspend fun updateMetadata(
            localRecordId: String,
            update: GroupRideMetadataUpdate,
            defaultUpdatedAt: Long
        ): GroupRideRecord {
            val existing = records[localRecordId] ?: throw SessionNotFoundException(localRecordId)
            val updated = existing.copy(
                name = update.name ?: existing.name,
                participantCount = update.participantCount ?: existing.participantCount,
                participantNamesJson = update.participantNamesJson ?: existing.participantNamesJson,
                updatedAt = update.updatedAt ?: defaultUpdatedAt
            )
            records[localRecordId] = updated
            return updated.toDomain()
        }

        override suspend fun appendSamples(
            localRecordId: String,
            samples: List<NewGpsSample>,
            updatedAt: Long
        ): GroupRideSampleAppendResult {
            val existing = records[localRecordId] ?: throw SessionNotFoundException(localRecordId)
            if (existing.status != GroupRideLocalStatus.RECORDING.wireValue) {
                throw SessionConflictException("Cannot append samples to '${existing.status}' record.")
            }
            val existingKeys = this.samples.mapNotNull { it.sampleKey }.toHashSet()
            var nextOrd = (this.samples.filter { it.localRecordId == localRecordId }.mapNotNull { it.ordinal }.maxOrNull() ?: -1) + 1
            val insertedIds = ArrayList<Long>()
            for (s in samples) {
                val ord = s.ordinal ?: nextOrd++
                val key = s.sampleKey ?: "group-ride:$localRecordId:$ord"
                if (existingKeys.add(key)) {
                    val entity = s.toGroupRideEntity(
                        localRecordId = localRecordId,
                        rideId = existing.rideId,
                        trackingSessionId = existing.trackingSessionId,
                        assignedOrdinal = ord,
                        assignedSampleKey = key
                    ).copy(id = nextSampleId++)
                    this.samples.add(entity)
                    insertedIds.add(entity.id)
                }
            }
            val ordered = getSamplesChronological(localRecordId)
            val stats = GroupRideRouteStatsCalculator.compute(existing.startedAt, existing.endedAt, ordered)
            val updated = existing.copy(
                sampleCount = ordered.size,
                distanceMeters = stats.totalDistanceMeters,
                averageSpeedMps = stats.averageSpeedMps,
                maxSpeedMps = stats.maxSpeedMps,
                durationMs = stats.durationMs,
                startLatitude = stats.startLocation?.latitude,
                startLongitude = stats.startLocation?.longitude,
                endLatitude = stats.endLocation?.latitude,
                endLongitude = stats.endLocation?.longitude,
                previewCoordinatesJson = stats.previewCoordinatesJson,
                checkpointCaptureAt = stats.checkpointCaptureAt,
                updatedAt = updatedAt
            )
            records[localRecordId] = updated
            return GroupRideSampleAppendResult(
                insertedSampleIds = insertedIds,
                insertedCount = insertedIds.size,
                skippedCount = samples.size - insertedIds.size,
                totalSampleCount = ordered.size,
                record = updated.toDomain()
            )
        }

        override suspend fun finalizeRecord(
            localRecordId: String,
            status: GroupRideLocalStatus,
            endedAt: Long,
            updatedAt: Long
        ): GroupRideRecord {
            val existing = records[localRecordId] ?: throw SessionNotFoundException(localRecordId)
            if (existing.status == GroupRideLocalStatus.COMPLETED.wireValue && status == GroupRideLocalStatus.INTERRUPTED) {
                return existing.toDomain()
            }
            val ordered = getSamplesChronological(localRecordId)
            val stats = GroupRideRouteStatsCalculator.compute(existing.startedAt, endedAt, ordered)
            val updated = existing.copy(
                status = status.wireValue,
                endedAt = endedAt,
                updatedAt = updatedAt,
                durationMs = stats.durationMs,
                distanceMeters = stats.totalDistanceMeters,
                averageSpeedMps = stats.averageSpeedMps,
                maxSpeedMps = stats.maxSpeedMps,
                sampleCount = ordered.size
            )
            records[localRecordId] = updated
            return updated.toDomain()
        }

        override suspend fun getSamplesPage(localRecordId: String, afterSampleId: Long, limit: Int): GroupRideSamplePage {
            val existing = records[localRecordId] ?: throw SessionNotFoundException(localRecordId)
            val ordered = getSamplesChronological(localRecordId).filter { it.id > afterSampleId }
            val page = ordered.take(limit)
            return GroupRideSamplePage(
                localRecordId = localRecordId,
                rideId = existing.rideId,
                afterSampleId = afterSampleId,
                nextAfterSampleId = page.maxOfOrNull { it.id } ?: afterSampleId,
                hasMore = ordered.size > limit,
                samples = page
            )
        }

        override suspend fun getSamplesChronological(localRecordId: String): List<GroupRideSampleRecord> =
            samples.filter { it.localRecordId == localRecordId }
                .sortedWith(compareBy({ it.timestamp }, { it.ordinal ?: Int.MAX_VALUE }, { it.id }))
                .map { it.toDomain() }

        override suspend fun deleteRecord(localRecordId: String): Boolean {
            val removed = records.remove(localRecordId) != null
            samples.removeAll { it.localRecordId == localRecordId }
            return removed
        }
    }
}
