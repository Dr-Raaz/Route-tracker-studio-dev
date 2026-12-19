package com.wayline.gps.tracking.service

import com.sun.net.httpserver.HttpServer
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
import java.net.InetSocketAddress
import java.util.Base64

@OptIn(ExperimentalCoroutinesApi::class)
class GroupRideIdentityVerificationTest {

    private val nowMs = 1_760_000_000_000L
    private val nowSec = nowMs / 1_000L
    private val defaultUrl = "https://example.supabase.co"
    private val defaultKey = "sb_publishable_test"

    private fun makeJwt(
        sub: String? = "user-a",
        expSec: Long? = nowSec + 3_600L,
        iatSec: Long? = nowSec - 60L,
        signature: String = "sig",
        role: String? = null
    ): String {
        val header = Base64.getUrlEncoder().withoutPadding()
            .encodeToString("""{"alg":"HS256","typ":"JWT"}""".toByteArray(Charsets.UTF_8))
        val fields = ArrayList<String>()
        if (sub != null) {
            fields.add("\"sub\":\"$sub\"")
        }
        if (role != null) {
            fields.add("\"role\":\"$role\"")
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

    private fun makeSession(
        userId: String = "user-a",
        accessToken: String = makeJwt(sub = userId),
        refreshToken: String = "refresh-a",
        supabaseUrl: String = defaultUrl,
        publishableKey: String = defaultKey,
        verifiedAtMs: Long = nowMs
    ): NativeGroupRideCredentialStore.VerifiedAuthSession {
        return NativeGroupRideCredentialStore.VerifiedAuthSession(
            supabaseUrl = supabaseUrl,
            publishableKey = publishableKey,
            verifiedUserId = userId,
            accessToken = accessToken,
            refreshToken = refreshToken,
            verifiedAtMs = verifiedAtMs
        )
    }

    private fun makeCreds(
        rideId: String = "ride-1",
        accessToken: String = makeJwt(sub = "user-a"),
        refreshToken: String = "refresh-a",
        participantUserId: String? = "user-a",
        supabaseUrl: String = defaultUrl,
        publishableKey: String = defaultKey
    ): NativeGroupRideCredentialStore.GroupRideCredentials {
        return NativeGroupRideCredentialStore.GroupRideCredentials(
            supabaseUrl = supabaseUrl,
            publishableKey = publishableKey,
            accessToken = accessToken,
            refreshToken = refreshToken,
            activeRideId = rideId,
            participantUserId = participantUserId
        )
    }

    private fun acceptingVerifier(
        overrideUserId: String? = null,
        refreshAccessToken: String? = null,
        refreshRefreshToken: String = "refresh-rotated",
        refreshUserId: String? = null
    ): SupabaseSessionVerifier {
        return object : SupabaseSessionVerifier {
            override fun verifyAccessToken(
                supabaseUrl: String,
                publishableKey: String,
                accessToken: String,
                refreshToken: String
            ): SessionVerificationOutcome {
                val sub = overrideUserId
                    ?: GroupRideIdentityVerifier.parseUntrustedSubject(accessToken, nowMs = nowMs)
                    ?: return SessionVerificationOutcome.Rejected("Missing subject")
                return SessionVerificationOutcome.Verified(
                    NativeGroupRideCredentialStore.VerifiedAuthSession(
                        supabaseUrl = supabaseUrl,
                        publishableKey = publishableKey,
                        verifiedUserId = sub,
                        accessToken = accessToken,
                        refreshToken = refreshToken,
                        verifiedAtMs = nowMs
                    )
                )
            }

            override fun refreshAndVerifySession(
                supabaseUrl: String,
                publishableKey: String,
                refreshToken: String,
                expectedUserId: String
            ): SessionVerificationOutcome {
                val nextAccess = refreshAccessToken ?: makeJwt(sub = refreshUserId ?: expectedUserId)
                val resolvedUser = refreshUserId ?: expectedUserId
                if (resolvedUser != expectedUserId) {
                    return SessionVerificationOutcome.Rejected("Refreshed user mismatch")
                }
                return SessionVerificationOutcome.Verified(
                    NativeGroupRideCredentialStore.VerifiedAuthSession(
                        supabaseUrl = supabaseUrl,
                        publishableKey = publishableKey,
                        verifiedUserId = resolvedUser,
                        accessToken = nextAccess,
                        refreshToken = refreshRefreshToken,
                        verifiedAtMs = nowMs
                    )
                )
            }
        }
    }

    private fun rejectingVerifier(reason: String = "Invalid JWT signature", transient: Boolean = false): SupabaseSessionVerifier {
        return object : SupabaseSessionVerifier {
            override fun verifyAccessToken(
                supabaseUrl: String,
                publishableKey: String,
                accessToken: String,
                refreshToken: String
            ): SessionVerificationOutcome {
                return if (transient) {
                    SessionVerificationOutcome.TransientFailure(reason)
                } else {
                    SessionVerificationOutcome.Rejected(reason)
                }
            }

            override fun refreshAndVerifySession(
                supabaseUrl: String,
                publishableKey: String,
                refreshToken: String,
                expectedUserId: String
            ): SessionVerificationOutcome {
                return if (transient) {
                    SessionVerificationOutcome.TransientFailure(reason)
                } else {
                    SessionVerificationOutcome.Rejected(reason)
                }
            }
        }
    }

    // Scenario 1: missing or blank access token
    @Test
    fun missingOrBlankAccessTokenIsRejected() {
        val verifier = acceptingVerifier()
        val noExplicitNoStored = GroupRideIdentityVerifier.verifyCallerSession(
            explicitAccessTokenProvided = false,
            explicitAccessToken = null,
            storedSession = null,
            requestedParticipantUserId = "user-a",
            verifier = verifier,
            nowMs = nowMs
        )
        assertTrue(noExplicitNoStored is GroupRideIdentityVerifier.IdentityVerificationResult.Rejected)

        val explicitBlankWithValidStored = GroupRideIdentityVerifier.verifyCallerSession(
            explicitAccessTokenProvided = true,
            explicitAccessToken = "   ",
            explicitSupabaseUrl = defaultUrl,
            explicitPublishableKey = defaultKey,
            storedSession = makeSession(),
            requestedParticipantUserId = "user-a",
            verifier = verifier,
            nowMs = nowMs
        )
        assertTrue(explicitBlankWithValidStored is GroupRideIdentityVerifier.IdentityVerificationResult.Rejected)

        assertNull(GroupRideIdentityVerifier.parseUntrustedSubject(null, nowMs = nowMs))
        assertNull(GroupRideIdentityVerifier.parseUntrustedSubject("  ", nowMs = nowMs))
        assertNull(GroupRideIdentityVerifier.resolveStoredAuthenticatedUserId(storedSession = null, nowMs = nowMs))
        assertNull(
            GroupRideIdentityVerifier.resolveCredentialsForRide(
                rideId = "ride-1",
                expectedParticipantUserId = "user-a",
                storedSession = makeSession(accessToken = ""),
                activeRideCreds = makeCreds(accessToken = ""),
                nowMs = nowMs
            )
        )
    }

    // Scenario 2: malformed JWT
    @Test
    fun malformedJwtIsRejected() {
        val verifier = acceptingVerifier()
        val validSession = makeSession()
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
            assertNull("Expected null claims for $token", GroupRideIdentityVerifier.parseUntrustedJwtClaims(token))
            val result = GroupRideIdentityVerifier.verifyCallerSession(
                explicitAccessTokenProvided = true,
                explicitAccessToken = token,
                explicitSupabaseUrl = defaultUrl,
                explicitPublishableKey = defaultKey,
                storedSession = validSession,
                requestedParticipantUserId = "user-a",
                verifier = verifier,
                nowMs = nowMs
            )
            assertTrue(
                "Expected rejection for $token",
                result is GroupRideIdentityVerifier.IdentityVerificationResult.Rejected
            )
        }
    }

    // Scenario 3: missing or blank subject claim
    @Test
    fun missingOrBlankSubjectClaimIsRejected() {
        val verifier = acceptingVerifier()
        val noSubToken = makeJwt(sub = null)
        val blankSubToken = makeJwt(sub = "   ")
        for (token in listOf(noSubToken, blankSubToken)) {
            assertNull(GroupRideIdentityVerifier.parseUntrustedSubject(token, nowMs = nowMs))
            val result = GroupRideIdentityVerifier.verifyCallerSession(
                explicitAccessTokenProvided = true,
                explicitAccessToken = token,
                explicitSupabaseUrl = defaultUrl,
                explicitPublishableKey = defaultKey,
                storedSession = null,
                requestedParticipantUserId = "user-a",
                verifier = verifier,
                nowMs = nowMs
            )
            assertTrue(result is GroupRideIdentityVerifier.IdentityVerificationResult.Rejected)
        }
    }

    // Scenario 4: expired JWT
    @Test
    fun expiredJwtIsRejectedUnlessRefreshAllowedInRecoverableResolution() {
        val verifier = acceptingVerifier()
        val expiredToken = makeJwt(sub = "user-a", expSec = nowSec - 1L, iatSec = nowSec - 3_600L)
        assertNull(GroupRideIdentityVerifier.parseUntrustedSubject(expiredToken, nowMs = nowMs, allowExpired = false))
        assertEquals("user-a", GroupRideIdentityVerifier.parseUntrustedSubject(expiredToken, nowMs = nowMs, allowExpired = true))

        val callerResult = GroupRideIdentityVerifier.verifyCallerSession(
            explicitAccessTokenProvided = true,
            explicitAccessToken = expiredToken,
            explicitSupabaseUrl = defaultUrl,
            explicitPublishableKey = defaultKey,
            storedSession = makeSession(),
            requestedParticipantUserId = "user-a",
            verifier = verifier,
            nowMs = nowMs
        )
        assertTrue(callerResult is GroupRideIdentityVerifier.IdentityVerificationResult.Rejected)

        val expiredSessionNoRefresh = makeSession(accessToken = expiredToken, refreshToken = "")
        assertNull(GroupRideIdentityVerifier.resolveStoredAuthenticatedUserId(expiredSessionNoRefresh, nowMs = nowMs))
        assertNull(GroupRideIdentityVerifier.resolveRecoverableAuthenticatedUserId(expiredSessionNoRefresh, null, nowMs = nowMs))
        assertNull(
            GroupRideIdentityVerifier.resolveCredentialsForRide(
                rideId = "ride-1",
                expectedParticipantUserId = "user-a",
                storedSession = expiredSessionNoRefresh,
                activeRideCreds = makeCreds(accessToken = expiredToken, refreshToken = ""),
                nowMs = nowMs
            )
        )

        // Expired token with active VerifiedAuthSession + refresh token IS eligible for background refresh.
        val expiredSessionWithRefresh = makeSession(accessToken = expiredToken, refreshToken = "refresh-a")
        assertNull(GroupRideIdentityVerifier.resolveStoredAuthenticatedUserId(expiredSessionWithRefresh, nowMs = nowMs))
        assertEquals("user-a", GroupRideIdentityVerifier.resolveRecoverableAuthenticatedUserId(expiredSessionWithRefresh, null, nowMs = nowMs))
        val resolvedWithRefresh = GroupRideIdentityVerifier.resolveCredentialsForRide(
            rideId = "ride-1",
            expectedParticipantUserId = "user-a",
            storedSession = expiredSessionWithRefresh,
            activeRideCreds = makeCreds(accessToken = expiredToken, refreshToken = "refresh-a"),
            nowMs = nowMs
        )
        assertNotNull(resolvedWithRefresh)
        assertEquals("user-a", resolvedWithRefresh?.participantUserId)
    }

    // Scenario 5: JS-supplied participantUserId mismatch
    @Test
    fun jsSuppliedParticipantUserIdMismatchIsRejected() {
        val verifier = acceptingVerifier()
        val tokenA = makeJwt(sub = "user-a")
        val mismatch = GroupRideIdentityVerifier.verifyCallerSession(
            explicitAccessTokenProvided = true,
            explicitAccessToken = tokenA,
            explicitSupabaseUrl = defaultUrl,
            explicitPublishableKey = defaultKey,
            storedSession = null,
            requestedParticipantUserId = "user-b",
            verifier = verifier,
            nowMs = nowMs
        )
        assertTrue(mismatch is GroupRideIdentityVerifier.IdentityVerificationResult.Rejected)

        val matched = GroupRideIdentityVerifier.verifyCallerSession(
            explicitAccessTokenProvided = true,
            explicitAccessToken = tokenA,
            explicitSupabaseUrl = defaultUrl,
            explicitPublishableKey = defaultKey,
            storedSession = null,
            requestedParticipantUserId = "user-a",
            verifier = verifier,
            nowMs = nowMs
        )
        assertTrue(matched is GroupRideIdentityVerifier.IdentityVerificationResult.Verified)
        assertEquals("user-a", (matched as GroupRideIdentityVerifier.IdentityVerificationResult.Verified).subject)
    }

    // Scenario 6: fabricated JWT with arbitrary chosen `sub` rejected by Supabase Auth backend check + endpoint checks
    @Test
    fun fabricatedJwtWithArbitrarySubIsRejectedByLoopbackBackendVerifierAndEndpointValidator() {
        val fabricatedJwtForVictim = makeJwt(sub = "victim-user-id", signature = "forged-sig")
        var authUserRequests = 0
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/auth/v1/user") { exchange ->
            authUserRequests++
            val authHeader = exchange.requestHeaders.getFirst("Authorization")
            val body = if (authHeader == "Bearer $fabricatedJwtForVictim") {
                """{"code":401,"msg":"invalid JWT: unable to parse or verify signature"}"""
            } else {
                """{"id":"user-a"}"""
            }
            val status = if (authHeader == "Bearer $fabricatedJwtForVictim") 401 else 200
            val bytes = body.toByteArray(Charsets.UTF_8)
            exchange.sendResponseHeaders(status, bytes.size.toLong())
            exchange.responseBody.use { it.write(bytes) }
        }
        server.start()
        try {
            val serverUrl = "http://127.0.0.1:${server.address.port}"
            val realVerifier = HttpUrlConnectionSupabaseSessionVerifier(clockMs = { nowMs })

            val outcome = realVerifier.verifyAccessToken(
                supabaseUrl = serverUrl,
                publishableKey = defaultKey,
                accessToken = fabricatedJwtForVictim,
                refreshToken = ""
            )
            assertTrue(outcome is SessionVerificationOutcome.Rejected)
            assertEquals(1, authUserRequests)

            // Even if JS supplies both the fabricated token AND the victim participantUserId, verifyCallerSession fails closed.
            val bridgeResult = GroupRideIdentityVerifier.verifyCallerSession(
                explicitAccessTokenProvided = true,
                explicitAccessToken = fabricatedJwtForVictim,
                explicitSupabaseUrl = serverUrl,
                explicitPublishableKey = defaultKey,
                storedSession = null,
                requestedParticipantUserId = "victim-user-id",
                verifier = realVerifier,
                nowMs = nowMs
            )
            assertTrue(bridgeResult is GroupRideIdentityVerifier.IdentityVerificationResult.Rejected)
            assertFalse((bridgeResult as GroupRideIdentityVerifier.IdentityVerificationResult.Rejected).isTransient)

            // Transient backend failures MUST fail closed for unverified explicit tokens as well.
            val transientBridgeResult = GroupRideIdentityVerifier.verifyCallerSession(
                explicitAccessTokenProvided = true,
                explicitAccessToken = fabricatedJwtForVictim,
                explicitSupabaseUrl = serverUrl,
                explicitPublishableKey = defaultKey,
                storedSession = null,
                requestedParticipantUserId = "victim-user-id",
                verifier = rejectingVerifier("Network down", transient = true),
                nowMs = nowMs
            )
            assertTrue(transientBridgeResult is GroupRideIdentityVerifier.IdentityVerificationResult.Rejected)
            assertTrue((transientBridgeResult as GroupRideIdentityVerifier.IdentityVerificationResult.Rejected).isTransient)
        } finally {
            server.stop(0)
        }

        // Backend user mismatch against JWT subject must be rejected even on HTTP 200.
        val mismatchServer = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        mismatchServer.createContext("/auth/v1/user") { exchange ->
            val bytes = """{"id":"real-user-b"}""".toByteArray(Charsets.UTF_8)
            exchange.sendResponseHeaders(200, bytes.size.toLong())
            exchange.responseBody.use { it.write(bytes) }
        }
        mismatchServer.start()
        try {
            val mismatchUrl = "http://127.0.0.1:${mismatchServer.address.port}"
            val realVerifier = HttpUrlConnectionSupabaseSessionVerifier(clockMs = { nowMs })
            val mismatchOutcome = realVerifier.verifyAccessToken(
                supabaseUrl = mismatchUrl,
                publishableKey = defaultKey,
                accessToken = makeJwt(sub = "user-a"),
                refreshToken = ""
            )
            assertTrue(mismatchOutcome is SessionVerificationOutcome.Rejected)
        } finally {
            mismatchServer.stop(0)
        }

        // Endpoint validator rejects insecure non-HTTPS remote URLs, secret keys, and cross-origin hijack.
        assertTrue(SupabaseEndpointValidator.validate("http://evil.example.com", defaultKey) is SupabaseEndpointValidator.EndpointValidationResult.Invalid)
        assertTrue(SupabaseEndpointValidator.validate("https://example.supabase.co?redirect=evil", defaultKey) is SupabaseEndpointValidator.EndpointValidationResult.Invalid)
        assertTrue(SupabaseEndpointValidator.validate(defaultUrl, "sb_secret_123") is SupabaseEndpointValidator.EndpointValidationResult.Invalid)
        assertTrue(SupabaseEndpointValidator.validate(defaultUrl, makeJwt(sub = null, role = "service_role")) is SupabaseEndpointValidator.EndpointValidationResult.Invalid)
        assertTrue(
            SupabaseEndpointValidator.validate(
                supabaseUrl = "https://attacker.supabase.co",
                publishableKey = defaultKey,
                expectedOriginUrl = defaultUrl
            ) is SupabaseEndpointValidator.EndpointValidationResult.Invalid
        )
    }

    // Scenario 7: stale encrypted activeRideCreds / liveShareCreds without current VerifiedAuthSession
    @Test
    fun staleCredentialsWithoutVerifiedAuthSessionNeverSupplyIdentity() {
        val validJwtA = makeJwt(sub = "user-a")
        val staleRideCreds = makeCreds(
            accessToken = validJwtA,
            refreshToken = "refresh-a",
            participantUserId = "user-a"
        )

        // When signed out (storedSession == null), orphaned activeRideCreds MUST NOT leak or supply identity.
        assertNull(GroupRideIdentityVerifier.resolveStoredAuthenticatedUserId(storedSession = null, nowMs = nowMs))
        assertNull(
            GroupRideIdentityVerifier.resolveRecoverableAuthenticatedUserId(
                storedSession = null,
                activeRideCreds = staleRideCreds,
                nowMs = nowMs
            )
        )
        assertNull(
            GroupRideIdentityVerifier.resolveCredentialsForRide(
                rideId = "ride-1",
                expectedParticipantUserId = "user-a",
                storedSession = null,
                activeRideCreds = staleRideCreds,
                nowMs = nowMs
            )
        )
        val noSessionCall = GroupRideIdentityVerifier.verifyCallerSession(
            explicitAccessTokenProvided = false,
            explicitAccessToken = null,
            storedSession = null,
            requestedParticipantUserId = "user-a",
            verifier = acceptingVerifier(),
            nowMs = nowMs
        )
        assertTrue(noSessionCall is GroupRideIdentityVerifier.IdentityVerificationResult.Rejected)

        // Old non-JSON raw strings stored in Keystore decode to null VerifiedAuthSession.
        assertNull(GroupRideCredentialCodec.decodeAuthSession(validJwtA))

        // Corrupted or conflicting activeRideCreds alongside valid storedSession must fail closed.
        val validSessionA = makeSession(userId = "user-a", accessToken = validJwtA)
        assertNull(
            GroupRideIdentityVerifier.resolveCredentialsForRide(
                rideId = "ride-1",
                expectedParticipantUserId = "user-a",
                storedSession = validSessionA,
                activeRideCreds = makeCreds(accessToken = "not-a-jwt", participantUserId = "user-a"),
                nowMs = nowMs
            )
        )
        assertNull(
            GroupRideIdentityVerifier.resolveCredentialsForRide(
                rideId = "ride-1",
                expectedParticipantUserId = "user-a",
                storedSession = validSessionA,
                activeRideCreds = makeCreds(accessToken = makeJwt(sub = "user-b"), participantUserId = "user-a"),
                nowMs = nowMs
            )
        )
        assertNull(
            GroupRideIdentityVerifier.resolveCredentialsForRide(
                rideId = "ride-1",
                expectedParticipantUserId = "user-a",
                storedSession = validSessionA,
                activeRideCreds = makeCreds(
                    supabaseUrl = "https://other.supabase.co",
                    accessToken = validJwtA,
                    participantUserId = "user-a"
                ),
                nowMs = nowMs
            )
        )
    }

    // Scenario 8: cross-account record access isolation
    @Test
    fun crossAccountRecordAccessAndMutationsAreBlockedInRepository() = runTest {
        val store = InMemoryGroupRideStore()
        val dispatcher = UnconfinedTestDispatcher(testScheduler)
        val repo = GroupRideRepository(store, dispatcher) { nowMs }

        store.seedLegacyRecord(rideId = "shared-ride-id", name = "Legacy Ride", startedAt = nowMs - 120_000L)
        val recA = repo.startOrResumeRecord(
            NewGroupRideRecord(
                rideId = "shared-ride-id",
                participantUserId = "user-a",
                trackingSessionId = "grs-user-a",
                name = "User A Ride",
                createdAt = nowMs - 60_000L
            )
        )
        repo.appendSample(
            localRecordId = recA.localRecordId,
            sample = NewGpsSample(latitude = 37.8, longitude = -122.4, timestamp = nowMs - 30_000L, accuracyMeters = 4.0),
            expectedParticipantUserId = "user-a"
        )
        val recB = repo.startOrResumeRecord(
            NewGroupRideRecord(
                rideId = "shared-ride-id",
                participantUserId = "user-b",
                trackingSessionId = "grs-user-b",
                name = "User B Ride",
                createdAt = nowMs - 20_000L
            )
        )

        assertEquals(listOf(recA.localRecordId), repo.getRecordsForParticipant("user-a").map { it.localRecordId })
        assertEquals(listOf(recB.localRecordId), repo.getRecordsForParticipant("user-b").map { it.localRecordId })
        assertTrue(repo.getRecordsForParticipant("user-c").isEmpty())

        // Cross-account sample read against User A's localRecordId as User B is rejected.
        var crossSampleRejected = false
        try {
            repo.getSamplesPageForParticipant(
                rideId = "shared-ride-id",
                participantUserId = "user-b",
                localRecordId = recA.localRecordId
            )
        } catch (_: SessionConflictException) {
            crossSampleRejected = true
        }
        assertTrue(crossSampleRejected)

        // Cross-account delete / finalize on User A's localRecordId as User B cannot affect User A.
        assertFalse(repo.deleteRecordForParticipant("shared-ride-id", "user-b", recA.localRecordId))
        assertNotNull(repo.getRecord("shared-ride-id", "user-a"))

        var crossFinalizeRejected = false
        try {
            repo.finalizeRecord(
                localRecordId = recA.localRecordId,
                status = GroupRideLocalStatus.COMPLETED,
                endedAt = nowMs,
                expectedParticipantUserId = "user-b"
            )
        } catch (_: SessionConflictException) {
            crossFinalizeRejected = true
        }
        assertTrue(crossFinalizeRejected)
        assertEquals(GroupRideLocalStatus.RECORDING, repo.getRecord("shared-ride-id", "user-a")?.status)
    }

    // Scenario 9: same-account token refresh
    @Test
    fun sameAccountRefreshVerifiesWithBackendAndRejectsStaleOrMismatchedRefresh() {
        val currentToken = makeJwt(sub = "user-a", expSec = nowSec + 1_800L, iatSec = nowSec - 100L)
        val newerToken = makeJwt(sub = "user-a", expSec = nowSec + 3_600L, iatSec = nowSec - 10L)
        val olderToken = makeJwt(sub = "user-a", expSec = nowSec + 900L, iatSec = nowSec - 200L)
        val expiredToken = makeJwt(sub = "user-a", expSec = nowSec - 10L, iatSec = nowSec - 4_000L)
        val creds = makeCreds(accessToken = currentToken, refreshToken = "refresh-1", participantUserId = "user-a")

        val updated = GroupRideCredentialStateMachine.applyVerifiedAuthUpdate(
            current = creds,
            verifiedSession = makeSession(userId = "user-a", accessToken = newerToken, refreshToken = "refresh-2"),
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

        // Loopback HTTP server verifies refreshed access token belongs to expected user-a, rejects user-b.
        val rotatedJwtA = makeJwt(sub = "user-a", expSec = nowSec + 7_200L)
        val wrongUserJwtB = makeJwt(sub = "user-b", expSec = nowSec + 7_200L)
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/auth/v1/token") { exchange ->
            val reqBody = exchange.requestBody.bufferedReader().readText()
            val body = if (reqBody.contains("refresh-wrong-user")) {
                """{"access_token":"$wrongUserJwtB","refresh_token":"refresh-b-2"}"""
            } else {
                """{"access_token":"$rotatedJwtA","refresh_token":"refresh-a-2"}"""
            }
            val bytes = body.toByteArray(Charsets.UTF_8)
            exchange.sendResponseHeaders(200, bytes.size.toLong())
            exchange.responseBody.use { it.write(bytes) }
        }
        server.createContext("/auth/v1/user") { exchange ->
            val authHeader = exchange.requestHeaders.getFirst("Authorization")
            val body = if (authHeader == "Bearer $rotatedJwtA") {
                """{"id":"user-a"}"""
            } else {
                """{"id":"user-b"}"""
            }
            val bytes = body.toByteArray(Charsets.UTF_8)
            exchange.sendResponseHeaders(200, bytes.size.toLong())
            exchange.responseBody.use { it.write(bytes) }
        }
        server.start()
        try {
            val url = "http://127.0.0.1:${server.address.port}"
            val verifier = HttpUrlConnectionSupabaseSessionVerifier(clockMs = { nowMs })

            val ok = verifier.refreshAndVerifySession(url, defaultKey, "refresh-a-1", "user-a")
            assertTrue(ok is SessionVerificationOutcome.Verified)
            val okSession = (ok as SessionVerificationOutcome.Verified).session
            assertEquals("user-a", okSession.verifiedUserId)
            assertEquals(rotatedJwtA, okSession.accessToken)
            assertEquals("refresh-a-2", okSession.refreshToken)

            val wrong = verifier.refreshAndVerifySession(url, defaultKey, "refresh-wrong-user", "user-a")
            assertTrue(wrong is SessionVerificationOutcome.Rejected)
        } finally {
            server.stop(0)
        }
    }

    // Scenario 10: account switching
    @Test
    fun accountSwitchClearsCredentialsAndPreventsCrossAccountResolution() {
        val tokenA = makeJwt(sub = "user-a", expSec = nowSec + 1_800L, iatSec = nowSec - 100L)
        val tokenB = makeJwt(sub = "user-b", expSec = nowSec + 3_600L, iatSec = nowSec - 10L)
        val sessionA = makeSession(userId = "user-a", accessToken = tokenA, refreshToken = "refresh-a")
        val sessionB = makeSession(userId = "user-b", accessToken = tokenB, refreshToken = "refresh-b")
        val credsA = makeCreds(accessToken = tokenA, refreshToken = "refresh-a", participantUserId = "user-a")

        // Cross-account credential resolution is blocked both directions.
        assertNull(
            GroupRideIdentityVerifier.resolveCredentialsForRide(
                rideId = "ride-1",
                expectedParticipantUserId = "user-b",
                storedSession = sessionA,
                activeRideCreds = credsA,
                nowMs = nowMs
            )
        )
        assertNull(
            GroupRideIdentityVerifier.resolveCredentialsForRide(
                rideId = "ride-1",
                expectedParticipantUserId = "user-a",
                storedSession = sessionB,
                activeRideCreds = credsA,
                nowMs = nowMs
            )
        )
        assertNull(
            GroupRideIdentityVerifier.resolveCredentialsForRide(
                rideId = "ride-1",
                expectedParticipantUserId = "user-b",
                storedSession = sessionB,
                activeRideCreds = credsA,
                nowMs = nowMs
            )
        )

        // State machine clears Account A credentials on verified switch to Account B.
        val switchResult = GroupRideCredentialStateMachine.applyVerifiedAuthUpdate(
            current = credsA,
            verifiedSession = sessionB,
            nowMs = nowMs
        )
        assertEquals(GroupRideCredentialStateMachine.UpdateStatus.CLEARED_IDENTITY_CHANGED, switchResult.status)
        assertNull(switchResult.credentials)

        // Trying to pass tokenA with another Supabase origin while signed into sessionA fails closed.
        val originHijack = GroupRideIdentityVerifier.verifyCallerSession(
            explicitAccessTokenProvided = true,
            explicitAccessToken = tokenB,
            explicitSupabaseUrl = "https://other-project.supabase.co",
            explicitPublishableKey = defaultKey,
            storedSession = sessionA,
            requestedParticipantUserId = "user-b",
            verifier = acceptingVerifier(),
            nowMs = nowMs
        )
        assertTrue(originHijack is GroupRideIdentityVerifier.IdentityVerificationResult.Rejected)
    }

    // Scenario 11: background recovery with valid / refreshed credentials (full loopback HTTP flow)
    @Test
    fun backgroundRecoveryWithValidAndRefreshedCredentialsFinalizesAndResumesCorrectly() = runTest {
        val expiredToken = makeJwt(sub = "user-a", expSec = nowSec - 60L, iatSec = nowSec - 3_660L)
        val freshToken = makeJwt(sub = "user-a", expSec = nowSec + 3_600L, iatSec = nowSec)
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        var detailsAuthHeader: String? = null
        var rideStatusMode = "completed"

        server.createContext("/auth/v1/token") { exchange ->
            val bytes = """{"access_token":"$freshToken","refresh_token":"refresh-rotated"}""".toByteArray(Charsets.UTF_8)
            exchange.sendResponseHeaders(200, bytes.size.toLong())
            exchange.responseBody.use { it.write(bytes) }
        }
        server.createContext("/auth/v1/user") { exchange ->
            val authHeader = exchange.requestHeaders.getFirst("Authorization")
            val (status, body) = if (authHeader == "Bearer $freshToken") {
                200 to """{"id":"user-a"}"""
            } else {
                401 to """{"msg":"token expired"}"""
            }
            val bytes = body.toByteArray(Charsets.UTF_8)
            exchange.sendResponseHeaders(status, bytes.size.toLong())
            exchange.responseBody.use { it.write(bytes) }
        }
        server.createContext("/rest/v1/rpc/get_group_ride_details") { exchange ->
            detailsAuthHeader = exchange.requestHeaders.getFirst("Authorization")
            val body = if (rideStatusMode == "completed") {
                """[{"status":"completed","name":"Morning Loop","ended_at":"2025-10-09T09:00:00Z","participants":[{"user_id":"user-a","status":"active"}]}]"""
            } else {
                """[{"status":"active","name":"Afternoon Loop","participants":[{"user_id":"user-a","status":"active"},{"user_id":"user-b","status":"active"}]}]"""
            }
            val bytes = body.toByteArray(Charsets.UTF_8)
            exchange.sendResponseHeaders(200, bytes.size.toLong())
            exchange.responseBody.use { it.write(bytes) }
        }
        server.start()
        try {
            val baseUrl = "http://127.0.0.1:${server.address.port}"
            val verifier = HttpUrlConnectionSupabaseSessionVerifier(clockMs = { nowMs })
            val transport = HttpUrlConnectionGroupRideStatusTransport(
                sessionVerifier = verifier,
                clockMs = { nowMs }
            )
            val store = InMemoryGroupRideStore()
            val dispatcher = UnconfinedTestDispatcher(testScheduler)
            val repo = GroupRideRepository(store, dispatcher) { nowMs }
            val coordinator = GroupRideRecoveryCoordinator(
                repository = repo,
                transport = transport,
                clockMs = { nowMs },
                sessionVerifier = verifier
            )

            // 11a: Active ride with expired token refreshes -> verifies user -> resumes ride + rotates session.
            rideStatusMode = "active"
            repo.startOrResumeRecord(
                NewGroupRideRecord(
                    rideId = "ride-active-1",
                    participantUserId = "user-a",
                    trackingSessionId = "grs-active-1",
                    name = "Afternoon Loop",
                    createdAt = nowMs - 60_000L
                )
            )
            var rotatedSession: NativeGroupRideCredentialStore.VerifiedAuthSession? = null
            var resumedRecord: GroupRideRecord? = null
            val activeSummary = coordinator.reconcileUnfinishedRecords(
                participantUserId = "user-a",
                loadCredentials = { rideId, _ ->
                    makeCreds(
                        rideId = rideId,
                        accessToken = expiredToken,
                        refreshToken = "refresh-a",
                        participantUserId = "user-a",
                        supabaseUrl = baseUrl
                    )
                },
                onVerifiedSessionRotated = { rotatedSession = it },
                onResumeRide = { record, outcome ->
                    resumedRecord = record
                    outcome.participantCount == 2
                }
            )
            assertEquals(listOf("ride-active-1"), activeSummary.resumedRideIds)
            assertEquals(GroupRideLocalStatus.RECORDING, resumedRecord?.status)
            assertEquals("Bearer $freshToken", detailsAuthHeader)
            assertEquals(freshToken, rotatedSession?.accessToken)
            assertEquals("refresh-rotated", rotatedSession?.refreshToken)

            // 11b: Completed ride with valid rotated token -> verifies user -> finalizes COMPLETED preserving samples.
            rideStatusMode = "completed"
            val completedRec = repo.startOrResumeRecord(
                NewGroupRideRecord(
                    rideId = "ride-done-1",
                    participantUserId = "user-a",
                    trackingSessionId = "grs-done-1",
                    name = "Morning Loop",
                    createdAt = 1_760_000_000_000L - 120_000L
                )
            )
            repo.appendSample(
                localRecordId = completedRec.localRecordId,
                sample = NewGpsSample(latitude = 37.8, longitude = -122.4, timestamp = nowMs - 60_000L, accuracyMeters = 4.0),
                expectedParticipantUserId = "user-a"
            )
            var finalizedCallbackId: String? = null
            val doneSummary = coordinator.reconcileUnfinishedRecords(
                participantUserId = "user-a",
                onlyRideId = "ride-done-1",
                loadCredentials = { rideId, _ ->
                    makeCreds(
                        rideId = rideId,
                        accessToken = freshToken,
                        refreshToken = "refresh-rotated",
                        participantUserId = "user-a",
                        supabaseUrl = baseUrl
                    )
                },
                onResumeRide = { _, _ -> false },
                onRideFinalized = { rideId, _ -> finalizedCallbackId = rideId }
            )
            assertEquals(listOf("ride-done-1"), doneSummary.finalizedRideIds)
            assertEquals("ride-done-1", finalizedCallbackId)
            val persistedDone = repo.getRecord("ride-done-1", "user-a")
            assertEquals(GroupRideLocalStatus.COMPLETED, persistedDone?.status)
            assertEquals(1, persistedDone?.sampleCount)
        } finally {
            server.stop(0)
        }
    }

    // Scenario 12: background recovery fails closed on invalid, fabricated, expired, or wrong-user credentials
    @Test
    fun backgroundRecoveryFailsClosedOnInvalidFabricatedOrMismatchedCredentials() = runTest {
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
        val rejectingCoordinator = GroupRideRecoveryCoordinator(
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
            clockMs = { nowMs },
            sessionVerifier = rejectingVerifier("Signature rejected by Supabase Auth")
        )

        // Even with a structurally valid, non-expired fabricated JWT for user-a, server rejection MUST fail closed.
        val fabricatedButStructurallyValid = makeCreds(
            rideId = "ride-recover-1",
            accessToken = makeJwt(sub = "user-a"),
            participantUserId = "user-a"
        )
        val fabricatedSummary = rejectingCoordinator.reconcileUnfinishedRecords(
            participantUserId = "user-a",
            loadCredentials = { _, _ -> fabricatedButStructurallyValid },
            onResumeRide = { _, _ -> true }
        )
        assertEquals(0, transportCalls)
        assertTrue(fabricatedSummary.finalizedRideIds.isEmpty())
        assertTrue(fabricatedSummary.resumedRideIds.isEmpty())
        assertEquals(listOf("ride-recover-1"), fabricatedSummary.pendingRetryRideIds)
        assertEquals(GroupRideLocalStatus.RECORDING, repo.getRecord("ride-recover-1", "user-a")?.status)

        // Also test structural / ownership pre-checks across invalid credentials.
        val acceptingCoordinator = GroupRideRecoveryCoordinator(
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
            clockMs = { nowMs },
            sessionVerifier = acceptingVerifier()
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
            makeCreds(rideId = "ride-recover-1", accessToken = makeJwt(sub = "user-a"), participantUserId = "user-b"),
            makeCreds(supabaseUrl = "http://insecure.example.com", rideId = "ride-recover-1", accessToken = makeJwt(sub = "user-a"), participantUserId = "user-a")
        )
        for (badCred in invalidCredentials) {
            val summary = acceptingCoordinator.reconcileUnfinishedRecords(
                participantUserId = "user-a",
                loadCredentials = { _, _ -> badCred },
                onResumeRide = { _, _ -> true }
            )
            assertEquals(1, summary.inspectedCount)
            assertTrue(summary.finalizedRideIds.isEmpty())
            assertTrue(summary.resumedRideIds.isEmpty())
            assertEquals(listOf("ride-recover-1"), summary.pendingRetryRideIds)
            assertEquals(GroupRideLocalStatus.RECORDING, repo.getRecord("ride-recover-1", "user-a")?.status)
        }
        assertEquals(0, transportCalls)
    }

    @Test
    fun statusTransportRejectsMalformedMismatchedOrRejectedCredentialsBeforePostgrestRpc() {
        val transport = HttpUrlConnectionGroupRideStatusTransport(
            sessionVerifier = rejectingVerifier("Signature rejected"),
            clockMs = { nowMs }
        )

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

        val rejectedOutcome = transport.checkRideStatus(
            makeCreds(accessToken = makeJwt(sub = "user-a"), participantUserId = "user-a")
        )
        assertTrue(rejectedOutcome is GroupRideRemoteStatusOutcome.TransientFailure)
        assertFalse((rejectedOutcome as GroupRideRemoteStatusOutcome.TransientFailure).retryable)
    }

    private class InMemoryGroupRideStore : GroupRideLocalStore {
        private val records = LinkedHashMap<String, GroupRideRecordEntity>()
        private val samples = ArrayList<GroupRideSampleEntity>()
        private var nextSampleId = 1L

        fun seedLegacyRecord(rideId: String, name: String, startedAt: Long) {
            val legacyId = "legacy:$rideId"
            records[legacyId] = GroupRideRecordEntity(
                localRecordId = legacyId,
                rideId = rideId,
                participantUserId = null,
                trackingSessionId = "legacy-session:$rideId",
                name = name,
                status = GroupRideLocalStatus.RECORDING.wireValue,
                createdAt = startedAt,
                startedAt = startedAt,
                updatedAt = startedAt
            )
        }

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
