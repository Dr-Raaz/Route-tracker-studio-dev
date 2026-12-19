package com.wayline.gps.tracking.service

import com.wayline.gps.tracking.db.GroupRideLocalStatus
import com.wayline.gps.tracking.db.GroupRideLocalStore
import com.wayline.gps.tracking.db.GroupRideMetadataUpdate
import com.wayline.gps.tracking.db.GroupRideRecord
import com.wayline.gps.tracking.db.GroupRideRecordEntity
import com.wayline.gps.tracking.db.GroupRideRepository
import com.wayline.gps.tracking.db.GroupRideRouteStatsCalculator
import com.wayline.gps.tracking.db.GroupRideSampleAppendResult
import com.wayline.gps.tracking.db.GroupRideSampleEntity
import com.wayline.gps.tracking.db.GroupRideSamplePage
import com.wayline.gps.tracking.db.GroupRideSampleRecord
import com.wayline.gps.tracking.db.NewGpsSample
import com.wayline.gps.tracking.db.NewGroupRideRecord
import com.wayline.gps.tracking.db.SessionConflictException
import com.wayline.gps.tracking.db.SessionNotFoundException
import com.wayline.gps.tracking.db.toDomain
import com.wayline.gps.tracking.db.toEntity
import com.wayline.gps.tracking.db.toGroupRideEntity
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Base64

@OptIn(ExperimentalCoroutinesApi::class)
class GroupRideIdentityVerificationTest {

    private val nowMs = 1_760_000_000_000L
    private val nowSec = nowMs / 1_000L

    private fun makeJwt(
        sub: String? = "user-a",
        expSec: Long? = nowSec + 3_600L,
        iatSec: Long? = nowSec - 60L,
        signature: String = "sig"
    ): String {
        val header = Base64.getUrlEncoder().withoutPadding()
            .encodeToString("""{"alg":"HS256","typ":"JWT"}""".toByteArray(Charsets.UTF_8))
        val fields = ArrayList<String>()
        if (sub != null) {
            fields.add("\"sub\":\"$sub\"")
        }
        if (iatSec != null) {
            fields.add("\"iat\":$iatSec")
        }
        if (expSec != null) {
            fields.add("\"exp\":$expSec")
        }
        val payload = Base64.getUrlEncoder().withoutPadding()
            .encodeToString("{${fields.joinToString(",")}}".toByteArray(Charsets.UTF_8))
        return "$header.$payload.$signature"
    }

    private fun makeCreds(
        rideId: String = "ride-1",
        accessToken: String = makeJwt(sub = "user-a"),
        refreshToken: String = "refresh-a",
        participantUserId: String? = "user-a"
    ): NativeGroupRideCredentialStore.GroupRideCredentials {
        return NativeGroupRideCredentialStore.GroupRideCredentials(
            supabaseUrl = "https://example.supabase.co",
            publishableKey = "sb_publishable_test",
            accessToken = accessToken,
            refreshToken = refreshToken,
            activeRideId = rideId,
            participantUserId = participantUserId
        )
    }

    private fun makeLiveShareCreds(
        accessToken: String = makeJwt(sub = "user-a"),
        refreshToken: String = "refresh-live"
    ): NativeLiveShareCredentialStore.Credentials {
        return NativeLiveShareCredentialStore.Credentials(
            supabaseUrl = "https://example.supabase.co",
            publishableKey = "sb_publishable_test",
            accessToken = accessToken,
            refreshToken = refreshToken,
            sessionId = "live-session-1"
        )
    }

    @Test
    fun missingOrBlankAccessTokenIsRejected() {
        val noExplicitNoStored = GroupRideIdentityVerifier.verifyCallerIdentity(
            explicitAccessTokenProvided = false,
            explicitAccessToken = null,
            storedAccessToken = null,
            requestedParticipantUserId = "user-a",
            nowMs = nowMs
        )
        assertTrue(noExplicitNoStored is GroupRideIdentityVerifier.IdentityVerificationResult.Rejected)

        val explicitBlankWithValidStored = GroupRideIdentityVerifier.verifyCallerIdentity(
            explicitAccessTokenProvided = true,
            explicitAccessToken = "   ",
            storedAccessToken = makeJwt(sub = "user-a"),
            requestedParticipantUserId = "user-a",
            nowMs = nowMs
        )
        assertTrue(explicitBlankWithValidStored is GroupRideIdentityVerifier.IdentityVerificationResult.Rejected)

        assertNull(GroupRideIdentityVerifier.extractVerifiedSubject(null, nowMs = nowMs))
        assertNull(GroupRideIdentityVerifier.extractVerifiedSubject("  ", nowMs = nowMs))
        assertNull(
            GroupRideIdentityVerifier.resolveStoredAuthenticatedUserId(
                authSessionAccessToken = null,
                liveShareAccessToken = null,
                activeRideCreds = null,
                nowMs = nowMs
            )
        )
        assertNull(
            GroupRideIdentityVerifier.resolveCredentialsForRide(
                rideId = "ride-1",
                expectedParticipantUserId = "user-a",
                activeRideCreds = makeCreds(accessToken = ""),
                liveShareCreds = null,
                nowMs = nowMs
            )
        )
    }

    @Test
    fun malformedJwtIsRejected() {
        val malformedTokens = listOf(
            "opaque-non-jwt-token",
            "header.payload",
            "a.b.c.d",
            ".payload.sig",
            "header..sig",
            "header.payload.",
            "header.!!!not-base64!!!.sig",
            "header.${Base64.getUrlEncoder().withoutPadding().encodeToString("not-json".toByteArray(Charsets.UTF_8))}.sig"
        )
        for (token in malformedTokens) {
            assertNull("Expected null claims for $token", GroupRideIdentityVerifier.extractVerifiedClaims(token))
            val result = GroupRideIdentityVerifier.verifyCallerIdentity(
                explicitAccessTokenProvided = true,
                explicitAccessToken = token,
                storedAccessToken = makeJwt(sub = "user-a"),
                requestedParticipantUserId = "user-a",
                nowMs = nowMs
            )
            assertTrue(
                "Expected rejection for $token",
                result is GroupRideIdentityVerifier.IdentityVerificationResult.Rejected
            )
        }
    }

    @Test
    fun missingOrBlankSubjectClaimIsRejected() {
        val noSubToken = makeJwt(sub = null)
        val blankSubToken = makeJwt(sub = "   ")
        for (token in listOf(noSubToken, blankSubToken)) {
            assertNull(GroupRideIdentityVerifier.extractVerifiedSubject(token, nowMs = nowMs))
            val result = GroupRideIdentityVerifier.verifyCallerIdentity(
                explicitAccessTokenProvided = true,
                explicitAccessToken = token,
                storedAccessToken = null,
                requestedParticipantUserId = "user-a",
                nowMs = nowMs
            )
            assertTrue(result is GroupRideIdentityVerifier.IdentityVerificationResult.Rejected)
        }
    }

    @Test
    fun expiredJwtIsRejectedUnlessRefreshAllowedInCredentialResolution() {
        val expiredToken = makeJwt(sub = "user-a", expSec = nowSec - 1L, iatSec = nowSec - 3_600L)
        assertNull(GroupRideIdentityVerifier.extractVerifiedSubject(expiredToken, nowMs = nowMs, allowExpired = false))
        assertEquals("user-a", GroupRideIdentityVerifier.extractVerifiedSubject(expiredToken, nowMs = nowMs, allowExpired = true))

        val callerResult = GroupRideIdentityVerifier.verifyCallerIdentity(
            explicitAccessTokenProvided = true,
            explicitAccessToken = expiredToken,
            storedAccessToken = makeJwt(sub = "user-a"),
            requestedParticipantUserId = "user-a",
            nowMs = nowMs
        )
        assertTrue(callerResult is GroupRideIdentityVerifier.IdentityVerificationResult.Rejected)

        assertNull(
            GroupRideIdentityVerifier.resolveStoredAuthenticatedUserId(
                authSessionAccessToken = expiredToken,
                liveShareAccessToken = makeJwt(sub = "user-a"),
                activeRideCreds = makeCreds(accessToken = makeJwt(sub = "user-a")),
                nowMs = nowMs
            )
        )

        // Expired token without refresh token cannot resolve ride credentials.
        assertNull(
            GroupRideIdentityVerifier.resolveCredentialsForRide(
                rideId = "ride-1",
                expectedParticipantUserId = "user-a",
                activeRideCreds = makeCreds(accessToken = expiredToken, refreshToken = ""),
                liveShareCreds = null,
                nowMs = nowMs
            )
        )

        // Expired token with refresh token is allowed for background HTTP 401 refresh flow.
        val resolvedWithRefresh = GroupRideIdentityVerifier.resolveCredentialsForRide(
            rideId = "ride-1",
            expectedParticipantUserId = "user-a",
            activeRideCreds = makeCreds(accessToken = expiredToken, refreshToken = "refresh-a"),
            liveShareCreds = null,
            nowMs = nowMs
        )
        assertNotNull(resolvedWithRefresh)
        assertEquals("user-a", resolvedWithRefresh?.participantUserId)
    }

    @Test
    fun jsSuppliedParticipantUserIdMismatchIsRejected() {
        val tokenA = makeJwt(sub = "user-a")
        val mismatch = GroupRideIdentityVerifier.verifyCallerIdentity(
            explicitAccessTokenProvided = true,
            explicitAccessToken = tokenA,
            storedAccessToken = null,
            requestedParticipantUserId = "user-b",
            nowMs = nowMs
        )
        assertTrue(mismatch is GroupRideIdentityVerifier.IdentityVerificationResult.Rejected)

        val matched = GroupRideIdentityVerifier.verifyCallerIdentity(
            explicitAccessTokenProvided = true,
            explicitAccessToken = tokenA,
            storedAccessToken = null,
            requestedParticipantUserId = "user-a",
            nowMs = nowMs
        )
        assertTrue(matched is GroupRideIdentityVerifier.IdentityVerificationResult.Verified)
        assertEquals("user-a", (matched as GroupRideIdentityVerifier.IdentityVerificationResult.Verified).subject)
    }

    @Test
    fun storedParticipantUserIdIsNeverUsedAsFallbackWhenTokenIsInvalidOrMissing() {
        val corruptedCreds = makeCreds(
            accessToken = "not-a-valid-jwt",
            refreshToken = "refresh-a",
            participantUserId = "user-a"
        )
        assertNull(
            GroupRideIdentityVerifier.resolveStoredAuthenticatedUserId(
                authSessionAccessToken = null,
                liveShareAccessToken = null,
                activeRideCreds = corruptedCreds,
                nowMs = nowMs
            )
        )
        assertNull(
            GroupRideIdentityVerifier.resolveCredentialsForRide(
                rideId = "ride-1",
                expectedParticipantUserId = "user-a",
                activeRideCreds = corruptedCreds,
                liveShareCreds = null,
                nowMs = nowMs
            )
        )

        // When current auth-session slot is present but malformed, never fall back to older stores.
        assertNull(
            GroupRideIdentityVerifier.resolveStoredAuthenticatedUserId(
                authSessionAccessToken = "malformed",
                liveShareAccessToken = makeJwt(sub = "user-a"),
                activeRideCreds = makeCreds(accessToken = makeJwt(sub = "user-a"), participantUserId = "user-a"),
                nowMs = nowMs
            )
        )

        // When stored participantUserId conflicts with JWT subject, fail closed.
        val conflictingCreds = makeCreds(
            accessToken = makeJwt(sub = "user-b"),
            refreshToken = "refresh-b",
            participantUserId = "user-a"
        )
        assertNull(
            GroupRideIdentityVerifier.resolveStoredAuthenticatedUserId(
                authSessionAccessToken = null,
                liveShareAccessToken = null,
                activeRideCreds = conflictingCreds,
                nowMs = nowMs
            )
        )
        assertNull(
            GroupRideIdentityVerifier.resolveCredentialsForRide(
                rideId = "ride-1",
                expectedParticipantUserId = "user-a",
                activeRideCreds = conflictingCreds,
                liveShareCreds = null,
                nowMs = nowMs
            )
        )
    }

    @Test
    fun accountSwitchClearsCredentialsAndPreventsCrossAccountResolution() {
        val tokenA = makeJwt(sub = "user-a", expSec = nowSec + 1_800L, iatSec = nowSec - 100L)
        val tokenB = makeJwt(sub = "user-b", expSec = nowSec + 3_600L, iatSec = nowSec - 10L)
        val credsA = makeCreds(accessToken = tokenA, refreshToken = "refresh-a", participantUserId = "user-a")

        // Cross-account credential resolution is blocked.
        assertNull(
            GroupRideIdentityVerifier.resolveCredentialsForRide(
                rideId = "ride-1",
                expectedParticipantUserId = "user-b",
                activeRideCreds = credsA,
                liveShareCreds = null,
                nowMs = nowMs
            )
        )

        // Active ride creds from A combined with live-share creds from B is blocked.
        assertNull(
            GroupRideIdentityVerifier.resolveCredentialsForRide(
                rideId = "ride-1",
                expectedParticipantUserId = "user-a",
                activeRideCreds = credsA,
                liveShareCreds = makeLiveShareCreds(accessToken = tokenB),
                nowMs = nowMs
            )
        )

        // State machine clears Account A credentials on switch to Account B.
        val switchResult = GroupRideCredentialStateMachine.applyAuthUpdate(
            current = credsA,
            supabaseUrl = null,
            publishableKey = null,
            accessToken = tokenB,
            refreshToken = "refresh-b",
            nowMs = nowMs
        )
        assertEquals(GroupRideCredentialStateMachine.UpdateStatus.CLEARED_IDENTITY_CHANGED, switchResult.status)
        assertNull(switchResult.credentials)

        // Corrupted current token also clears instead of keeping bad state.
        val corruptedSwitch = GroupRideCredentialStateMachine.applyAuthUpdate(
            current = credsA.copy(accessToken = "broken"),
            supabaseUrl = null,
            publishableKey = null,
            accessToken = tokenA,
            refreshToken = "refresh-a-2",
            nowMs = nowMs
        )
        assertEquals(GroupRideCredentialStateMachine.UpdateStatus.CLEARED_IDENTITY_CHANGED, corruptedSwitch.status)
        assertNull(corruptedSwitch.credentials)
    }

    @Test
    fun sameAccountRefreshAcceptsNewerTokenAndRejectsStaleMalformedOrExpiredTokens() {
        val currentToken = makeJwt(sub = "user-a", expSec = nowSec + 1_800L, iatSec = nowSec - 100L)
        val newerToken = makeJwt(sub = "user-a", expSec = nowSec + 3_600L, iatSec = nowSec - 10L)
        val olderToken = makeJwt(sub = "user-a", expSec = nowSec + 900L, iatSec = nowSec - 200L)
        val expiredToken = makeJwt(sub = "user-a", expSec = nowSec - 10L, iatSec = nowSec - 4_000L)
        val creds = makeCreds(accessToken = currentToken, refreshToken = "refresh-1", participantUserId = "user-a")

        val updated = GroupRideCredentialStateMachine.applyAuthUpdate(
            current = creds,
            supabaseUrl = null,
            publishableKey = null,
            accessToken = newerToken,
            refreshToken = "refresh-2",
            nowMs = nowMs
        )
        assertEquals(GroupRideCredentialStateMachine.UpdateStatus.UPDATED, updated.status)
        assertEquals(newerToken, updated.credentials?.accessToken)
        assertEquals("refresh-2", updated.credentials?.refreshToken)
        assertEquals("user-a", updated.credentials?.participantUserId)

        for (badIncoming in listOf(olderToken, expiredToken, "not-a-jwt", makeJwt(sub = null))) {
            val ignored = GroupRideCredentialStateMachine.applyAuthUpdate(
                current = creds,
                supabaseUrl = null,
                publishableKey = null,
                accessToken = badIncoming,
                refreshToken = "refresh-bad",
                nowMs = nowMs
            )
            assertEquals(GroupRideCredentialStateMachine.UpdateStatus.IGNORED_STALE, ignored.status)
            assertEquals(currentToken, ignored.credentials?.accessToken)
        }
    }

    @Test
    fun recoveryCoordinatorSkipsMalformedSubjectlessExpiredOrMismatchedTokens() = runTest {
        val store = InMemoryGroupRideStore()
        val dispatcher = UnconfinedTestDispatcher(testScheduler)
        val repo = GroupRideRepository(store, dispatcher) { nowMs }

        repo.startOrResumeRecord(
            NewGroupRideRecord(
                rideId = "ride-recover-1",
                participantUserId = "user-a",
                trackingSessionId = "grs-1",
                name = "Morning Loop",
                createdAt = nowMs - 60_000L
            )
        )

        var transportCalls = 0
        val coordinator = GroupRideRecoveryCoordinator(
            repository = repo,
            transport = object : GroupRideRemoteStatusTransport {
                override fun checkRideStatus(
                    credentials: NativeGroupRideCredentialStore.GroupRideCredentials
                ): GroupRideRemoteStatusOutcome {
                    transportCalls++
                    return GroupRideRemoteStatusOutcome.EndedOrRemoved(
                        rideId = credentials.activeRideId,
                        reason = "Ended remotely",
                        endedAtMs = nowMs
                    )
                }
            },
            clockMs = { nowMs }
        )

        val invalidCredentials = listOf(
            makeCreds(rideId = "ride-recover-1", accessToken = "malformed-token", participantUserId = "user-a"),
            makeCreds(rideId = "ride-recover-1", accessToken = makeJwt(sub = null), participantUserId = "user-a"),
            makeCreds(
                rideId = "ride-recover-1",
                accessToken = makeJwt(sub = "user-a", expSec = nowSec - 5L),
                refreshToken = "",
                participantUserId = "user-a"
            ),
            makeCreds(rideId = "ride-recover-1", accessToken = makeJwt(sub = "user-b"), participantUserId = "user-a"),
            makeCreds(rideId = "ride-recover-1", accessToken = makeJwt(sub = "user-a"), participantUserId = "user-b")
        )

        for (badCred in invalidCredentials) {
            val summary = coordinator.reconcileUnfinishedRecords(
                participantUserId = "user-a",
                loadCredentials = { _, _ -> badCred },
                onResumeRide = { _, _ -> true }
            )
            assertEquals(1, summary.inspectedCount)
            assertTrue(summary.finalizedRideIds.isEmpty())
            assertTrue(summary.resumedRideIds.isEmpty())
            assertEquals(listOf("ride-recover-1"), summary.pendingRetryRideIds)
            assertEquals(
                GroupRideLocalStatus.RECORDING,
                repo.getRecord("ride-recover-1", "user-a")?.status
            )
        }
        assertEquals(0, transportCalls)

        // Exact verified subject match proceeds and finalizes safely.
        val validSummary = coordinator.reconcileUnfinishedRecords(
            participantUserId = "user-a",
            loadCredentials = { _, _ ->
                makeCreds(rideId = "ride-recover-1", accessToken = makeJwt(sub = "user-a"), participantUserId = "user-a")
            },
            onResumeRide = { _, _ -> true }
        )
        assertEquals(1, transportCalls)
        assertEquals(listOf("ride-recover-1"), validSummary.finalizedRideIds)
        assertEquals(
            GroupRideLocalStatus.COMPLETED,
            repo.getRecord("ride-recover-1", "user-a")?.status
        )
    }

    @Test
    fun statusTransportRejectsMalformedOrMismatchedCredentialsBeforeNetworkCall() {
        val transport = HttpUrlConnectionGroupRideStatusTransport()

        val malformedOutcome = transport.checkRideStatus(
            makeCreds(accessToken = "not-a-jwt", participantUserId = "user-a")
        )
        assertTrue(malformedOutcome is GroupRideRemoteStatusOutcome.TransientFailure)
        assertFalse((malformedOutcome as GroupRideRemoteStatusOutcome.TransientFailure).retryable)

        val noSubOutcome = transport.checkRideStatus(
            makeCreds(accessToken = makeJwt(sub = null), participantUserId = "user-a")
        )
        assertTrue(noSubOutcome is GroupRideRemoteStatusOutcome.TransientFailure)
        assertFalse((noSubOutcome as GroupRideRemoteStatusOutcome.TransientFailure).retryable)

        val mismatchOutcome = transport.checkRideStatus(
            makeCreds(accessToken = makeJwt(sub = "user-b"), participantUserId = "user-a")
        )
        assertTrue(mismatchOutcome is GroupRideRemoteStatusOutcome.TransientFailure)
        assertFalse((mismatchOutcome as GroupRideRemoteStatusOutcome.TransientFailure).retryable)
    }

    private class InMemoryGroupRideStore : GroupRideLocalStore {
        private val records = LinkedHashMap<String, GroupRideRecordEntity>()
        private val samples = ArrayList<GroupRideSampleEntity>()
        private var nextSampleId = 1L

        override suspend fun startOrResumeRecord(input: NewGroupRideRecord): GroupRideRecord {
            val existing = records.values.firstOrNull {
                it.rideId == input.rideId.trim() && it.participantUserId == input.participantUserId.trim()
            }
            if (existing != null && existing.status == GroupRideLocalStatus.COMPLETED.wireValue) {
                throw SessionConflictException("Completed record cannot be resumed.")
            }
            val entity = existing?.copy(
                name = input.name,
                status = GroupRideLocalStatus.RECORDING.wireValue,
                updatedAt = maxOf(existing.updatedAt, input.updatedAt)
            ) ?: input.toEntity()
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
            records.values.filter { it.participantUserId == participantUserId }.map { it.toDomain() }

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
            val insertedIds = ArrayList<Long>()
            var ord = this.samples.count { it.localRecordId == localRecordId }
            for (sample in samples) {
                val id = nextSampleId++
                this.samples.add(
                    sample.toGroupRideEntity(
                        localRecordId = localRecordId,
                        rideId = existing.rideId,
                        trackingSessionId = existing.trackingSessionId,
                        assignedOrdinal = sample.ordinal ?: ord++,
                        assignedSampleKey = sample.sampleKey ?: "k:$localRecordId:$id"
                    ).copy(id = id)
                )
                insertedIds.add(id)
            }
            val ordered = getSamplesChronological(localRecordId)
            val stats = GroupRideRouteStatsCalculator.compute(existing.startedAt, existing.endedAt, ordered)
            val updated = existing.copy(
                sampleCount = ordered.size,
                distanceMeters = stats.totalDistanceMeters,
                durationMs = stats.durationMs,
                updatedAt = updatedAt
            )
            records[localRecordId] = updated
            return GroupRideSampleAppendResult(insertedIds, insertedIds.size, 0, ordered.size, updated.toDomain())
        }

        override suspend fun finalizeRecord(
            localRecordId: String,
            status: GroupRideLocalStatus,
            endedAt: Long,
            updatedAt: Long
        ): GroupRideRecord {
            val existing = records[localRecordId] ?: throw SessionNotFoundException(localRecordId)
            if (existing.status == GroupRideLocalStatus.COMPLETED.wireValue && existing.endedAt != null) {
                return existing.toDomain()
            }
            val resolvedEndAt = maxOf(endedAt, existing.startedAt)
            val updated = existing.copy(
                status = status.wireValue,
                endedAt = resolvedEndAt,
                updatedAt = maxOf(updatedAt, existing.updatedAt)
            )
            records[localRecordId] = updated
            return updated.toDomain()
        }

        override suspend fun getSamplesPage(localRecordId: String, afterSampleId: Long, limit: Int): GroupRideSamplePage {
            val existing = records[localRecordId] ?: throw SessionNotFoundException(localRecordId)
            val ordered = getSamplesChronological(localRecordId).filter { it.id > afterSampleId }
            return GroupRideSamplePage(localRecordId, existing.rideId, afterSampleId, ordered.lastOrNull()?.id ?: afterSampleId, false, ordered)
        }

        override suspend fun getSamplesChronological(localRecordId: String): List<GroupRideSampleRecord> =
            samples.filter { it.localRecordId == localRecordId }.map { it.toDomain() }

        override suspend fun deleteRecord(localRecordId: String): Boolean {
            samples.removeAll { it.localRecordId == localRecordId }
            return records.remove(localRecordId) != null
        }
    }
}
