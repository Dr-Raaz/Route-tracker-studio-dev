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
    fun repositoryTracksDistanceSpeedChronologyMetadataAndTerminalStatusProtection() = runTest {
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

        now += 4_000L
        repository.appendSamples(
            "gr-1",
            listOf(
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
            )
        )

        val afterSamples = repository.getRecord("gr-1")!!
        assertEquals(2, afterSamples.sampleCount)
        assertTrue(afterSamples.distanceMeters > 100.0)
        assertEquals(9.5, afterSamples.maxSpeedMps!!, 0.001)
        assertNotNull(afterSamples.startLocation)
        assertNotNull(afterSamples.endLocation)
        assertTrue(afterSamples.previewCoordinatesJson.startsWith("[["))

        now += 20_000L
        repository.updateMetadata(
            "gr-1",
            GroupRideMetadataUpdate(participantCount = 5, participantNamesJson = """["Alex","Sam","Kai","Mina","Leo"]""")
        )
        assertEquals(5, repository.getRecord("gr-1")!!.participantCount)

        val completed = repository.finalizeRecord("gr-1", GroupRideLocalStatus.COMPLETED, endedAt = now)
        assertEquals(GroupRideLocalStatus.COMPLETED, completed.status)

        // Subsequent teardown INTERRUPTED must never overwrite COMPLETED
        val postDestroy = repository.finalizeRecord("gr-1", GroupRideLocalStatus.INTERRUPTED, endedAt = now + 5_000L)
        assertEquals(GroupRideLocalStatus.COMPLETED, postDestroy.status)

        val deleted = repository.deleteRecord("gr-1")
        assertTrue(deleted)
        assertNull(repository.getRecord("gr-1"))
        assertFalse(repository.deleteRecord("gr-1"))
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

    private class InMemoryGroupRideStore : GroupRideLocalStore {
        private val records = LinkedHashMap<String, GroupRideRecordEntity>()
        private val samples = ArrayList<GroupRideSampleEntity>()
        private var nextSampleId = 1L

        override suspend fun startOrResumeRecord(input: NewGroupRideRecord): GroupRideRecord {
            val entity = input.toEntity()
            records[entity.rideId] = entity
            return entity.toDomain()
        }

        override suspend fun getRecord(rideId: String): GroupRideRecord? = records[rideId]?.toDomain()

        override suspend fun getAllRecords(): List<GroupRideRecord> =
            records.values.sortedByDescending { it.startedAt }.map { it.toDomain() }

        override suspend fun getUnfinishedRecords(): List<GroupRideRecord> =
            records.values.filter { it.status == GroupRideLocalStatus.RECORDING.wireValue }.map { it.toDomain() }

        override suspend fun updateMetadata(
            rideId: String,
            update: GroupRideMetadataUpdate,
            defaultUpdatedAt: Long
        ): GroupRideRecord {
            val existing = records[rideId] ?: throw SessionNotFoundException(rideId)
            val updated = existing.copy(
                name = update.name ?: existing.name,
                participantCount = update.participantCount ?: existing.participantCount,
                participantNamesJson = update.participantNamesJson ?: existing.participantNamesJson,
                updatedAt = update.updatedAt ?: defaultUpdatedAt
            )
            records[rideId] = updated
            return updated.toDomain()
        }

        override suspend fun appendSamples(
            rideId: String,
            samples: List<NewGpsSample>,
            updatedAt: Long
        ): GroupRideSampleAppendResult {
            val existing = records[rideId] ?: throw SessionNotFoundException(rideId)
            val existingKeys = this.samples.mapNotNull { it.sampleKey }.toHashSet()
            var nextOrd = (this.samples.filter { it.rideId == rideId }.mapNotNull { it.ordinal }.maxOrNull() ?: -1) + 1
            val insertedIds = ArrayList<Long>()
            for (s in samples) {
                val ord = s.ordinal ?: nextOrd++
                val key = s.sampleKey ?: "group-ride:$rideId:$ord"
                if (existingKeys.add(key)) {
                    val entity = s.toGroupRideEntity(rideId, ord, key).copy(id = nextSampleId++)
                    this.samples.add(entity)
                    insertedIds.add(entity.id)
                }
            }
            val ordered = getSamplesChronological(rideId)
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
            records[rideId] = updated
            return GroupRideSampleAppendResult(
                insertedSampleIds = insertedIds,
                insertedCount = insertedIds.size,
                skippedCount = samples.size - insertedIds.size,
                totalSampleCount = ordered.size,
                record = updated.toDomain()
            )
        }

        override suspend fun finalizeRecord(
            rideId: String,
            status: GroupRideLocalStatus,
            endedAt: Long,
            updatedAt: Long
        ): GroupRideRecord {
            val existing = records[rideId] ?: throw SessionNotFoundException(rideId)
            if (existing.status == GroupRideLocalStatus.COMPLETED.wireValue && status == GroupRideLocalStatus.INTERRUPTED) {
                return existing.toDomain()
            }
            val ordered = getSamplesChronological(rideId)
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
            records[rideId] = updated
            return updated.toDomain()
        }

        override suspend fun getSamplesPage(rideId: String, afterSampleId: Long, limit: Int): GroupRideSamplePage {
            val ordered = getSamplesChronological(rideId).filter { it.id > afterSampleId }
            val page = ordered.take(limit)
            return GroupRideSamplePage(
                rideId = rideId,
                afterSampleId = afterSampleId,
                nextAfterSampleId = page.maxOfOrNull { it.id } ?: afterSampleId,
                hasMore = ordered.size > limit,
                samples = page
            )
        }

        override suspend fun getSamplesChronological(rideId: String): List<GroupRideSampleRecord> =
            samples.filter { it.rideId == rideId }
                .sortedWith(compareBy({ it.timestamp }, { it.ordinal ?: Int.MAX_VALUE }, { it.id }))
                .map { it.toDomain() }

        override suspend fun deleteRecord(rideId: String): Boolean {
            val removed = records.remove(rideId) != null
            samples.removeAll { it.rideId == rideId }
            return removed
        }
    }
}
