package com.wayline.gps.tracking.service

import com.wayline.gps.tracking.db.GroupRideLocalStatus
import com.wayline.gps.tracking.db.GroupRideRecord
import com.wayline.gps.tracking.db.GroupRideRepository
import java.net.HttpURLConnection
import java.net.URL
import java.util.Calendar
import java.util.GregorianCalendar
import java.util.TimeZone

internal sealed class GroupRideRemoteStatusOutcome {
    data class StillActive(
        val rideId: String,
        val name: String? = null,
        val participantCount: Int = 1,
        val rotatedAccessToken: String? = null,
        val rotatedRefreshToken: String? = null,
        val rotatedVerifiedSession: NativeGroupRideCredentialStore.VerifiedAuthSession? = null
    ) : GroupRideRemoteStatusOutcome()

    data class EndedOrRemoved(
        val rideId: String,
        val reason: String,
        val endedAtMs: Long? = null,
        val rotatedAccessToken: String? = null,
        val rotatedRefreshToken: String? = null,
        val rotatedVerifiedSession: NativeGroupRideCredentialStore.VerifiedAuthSession? = null
    ) : GroupRideRemoteStatusOutcome()

    data class TransientFailure(
        val reason: String,
        val retryable: Boolean = true
    ) : GroupRideRemoteStatusOutcome()
}

internal interface GroupRideRemoteStatusTransport {
    fun checkRideStatus(
        credentials: NativeGroupRideCredentialStore.GroupRideCredentials
    ): GroupRideRemoteStatusOutcome
}

internal object GroupRideRemoteStatusParser {

    fun classifyResponse(
        rideId: String,
        httpStatus: Int,
        responseBody: String,
        callerUserId: String?,
        rotatedAccessToken: String? = null,
        rotatedRefreshToken: String? = null,
        rotatedVerifiedSession: NativeGroupRideCredentialStore.VerifiedAuthSession? = null
    ): GroupRideRemoteStatusOutcome {
        if (httpStatus in 200..299) {
            val trimmed = responseBody.trim()
            if (trimmed.isEmpty() || trimmed == "[]") {
                return GroupRideRemoteStatusOutcome.EndedOrRemoved(
                    rideId = rideId,
                    reason = "Group Ride no longer exists or caller is no longer active.",
                    rotatedAccessToken = rotatedAccessToken,
                    rotatedRefreshToken = rotatedRefreshToken,
                    rotatedVerifiedSession = rotatedVerifiedSession
                )
            }
            val parsedRow = extractFirstRowMap(trimmed)
                ?: return GroupRideRemoteStatusOutcome.TransientFailure(
                    reason = "Unexpected get_group_ride_details payload.",
                    retryable = true
                )

            val status = (parsedRow["status"] as? String)?.trim()?.lowercase().orEmpty()
            val name = (parsedRow["name"] as? String)?.trim()?.takeIf { it.isNotEmpty() }
            val endedAtMs = parseRemoteEndedAtMs(parsedRow["ended_at"])
            @Suppress("UNCHECKED_CAST")
            val participants = (parsedRow["participants"] as? List<Any?>).orEmpty()
                .mapNotNull { it as? Map<String, Any?> }

            if (status != "active") {
                return GroupRideRemoteStatusOutcome.EndedOrRemoved(
                    rideId = rideId,
                    reason = "Group Ride remote status is '$status'.",
                    endedAtMs = endedAtMs,
                    rotatedAccessToken = rotatedAccessToken,
                    rotatedRefreshToken = rotatedRefreshToken,
                    rotatedVerifiedSession = rotatedVerifiedSession
                )
            }

            if (!callerUserId.isNullOrBlank()) {
                val callerIsActiveParticipant = participants.any { participant ->
                    val uid = (participant["user_id"] as? String)?.trim()
                    val pStatus = (participant["status"] as? String)?.trim()?.lowercase()
                    uid == callerUserId && (pStatus == null || pStatus == "active")
                }
                if (!callerIsActiveParticipant) {
                    return GroupRideRemoteStatusOutcome.EndedOrRemoved(
                        rideId = rideId,
                        reason = "Caller is no longer an active participant in this Group Ride.",
                        rotatedAccessToken = rotatedAccessToken,
                        rotatedRefreshToken = rotatedRefreshToken,
                        rotatedVerifiedSession = rotatedVerifiedSession
                    )
                }
            }

            val activeCount = participants.count { participant ->
                val pStatus = (participant["status"] as? String)?.trim()?.lowercase()
                pStatus == null || pStatus == "active"
            }.coerceAtLeast(1)

            return GroupRideRemoteStatusOutcome.StillActive(
                rideId = rideId,
                name = name,
                participantCount = activeCount,
                rotatedAccessToken = rotatedAccessToken,
                rotatedRefreshToken = rotatedRefreshToken,
                rotatedVerifiedSession = rotatedVerifiedSession
            )
        }

        val errorMap = LiveShareCredentialCodec.parseJsonObject(responseBody)
        val errorCode = (errorMap?.get("code") as? String)?.trim()
        val errorMessage = (errorMap?.get("message") as? String)?.trim()

        if (httpStatus == 403 || httpStatus == 404 || errorCode == "42501" || errorCode == "P0002") {
            return GroupRideRemoteStatusOutcome.EndedOrRemoved(
                rideId = rideId,
                reason = errorMessage ?: "Caller is no longer an active participant in Group Ride '$rideId'.",
                rotatedAccessToken = rotatedAccessToken,
                rotatedRefreshToken = rotatedRefreshToken,
                rotatedVerifiedSession = rotatedVerifiedSession
            )
        }

        return if (httpStatus == 0 || httpStatus == 408 || httpStatus == 429 || httpStatus >= 500) {
            GroupRideRemoteStatusOutcome.TransientFailure(
                reason = errorMessage ?: "Temporary error checking Group Ride status (HTTP $httpStatus).",
                retryable = true
            )
        } else {
            GroupRideRemoteStatusOutcome.TransientFailure(
                reason = errorMessage ?: "Unable to verify Group Ride status (HTTP $httpStatus).",
                retryable = httpStatus != 400 && httpStatus != 401
            )
        }
    }

    private val ISO_TIMESTAMP_REGEX = Regex(
        """^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2})(?::?(\d{2}))?)$""",
        RegexOption.IGNORE_CASE
    )

    /**
     * Parses PostgreSQL/PostgREST RFC3339 / ISO-8601 timestamptz values into epoch millis
     * without requiring `java.time` (keeps compatibility with Android minSdk 24 without desugaring).
     * Returns null for null, blank, malformed, calendar-invalid, or non-positive timestamps.
     */
    internal fun parseRemoteEndedAtMs(raw: Any?): Long? {
        val text = (raw as? String)?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        val match = ISO_TIMESTAMP_REGEX.matchEntire(text) ?: return null
        val year = match.groupValues[1].toIntOrNull() ?: return null
        val month = match.groupValues[2].toIntOrNull() ?: return null
        val day = match.groupValues[3].toIntOrNull() ?: return null
        val hour = match.groupValues[4].toIntOrNull() ?: return null
        val minute = match.groupValues[5].toIntOrNull() ?: return null
        val second = match.groupValues[6].toIntOrNull() ?: return null
        if (month !in 1..12 || day !in 1..31 || hour !in 0..23 || minute !in 0..59 || second !in 0..59) {
            return null
        }

        val frac = match.groupValues[7]
        val millis = if (frac.isEmpty()) 0 else frac.padEnd(3, '0').take(3).toIntOrNull() ?: return null

        val zone = match.groupValues[8]
        val offsetMs = if (zone.equals("Z", ignoreCase = true)) {
            0L
        } else {
            val sign = if (match.groupValues[9] == "-") -1L else 1L
            val offsetHour = match.groupValues[10].toIntOrNull() ?: return null
            val offsetMin = if (match.groupValues[11].isEmpty()) 0 else match.groupValues[11].toIntOrNull() ?: return null
            if (offsetHour !in 0..18 || offsetMin !in 0..59) return null
            sign * ((offsetHour * 60L) + offsetMin) * 60_000L
        }

        val utcMillis = runCatching {
            val calendar = GregorianCalendar(TimeZone.getTimeZone("UTC")).apply {
                isLenient = false
                clear()
                set(year, month - 1, day, hour, minute, second)
                set(Calendar.MILLISECOND, millis)
            }
            calendar.timeInMillis - offsetMs
        }.getOrNull() ?: return null

        return utcMillis.takeIf { it > 0L }
    }

    private fun extractFirstRowMap(trimmedJson: String): Map<String, Any?>? {
        return runCatching {
            val wrapped = "{\"rows\":$trimmedJson}"
            val root = LiveShareCredentialCodec.parseJsonObject(wrapped) ?: return@runCatching null
            @Suppress("UNCHECKED_CAST")
            val rows = root["rows"] as? List<Any?>
            if (rows != null) {
                rows.firstOrNull() as? Map<String, Any?>
            } else {
                root["rows"] as? Map<String, Any?>
            }
        }.getOrNull()
    }
}

internal class HttpUrlConnectionGroupRideStatusTransport(
    private val refreshTransport: LiveLocationTransport = HttpUrlConnectionLiveLocationTransport(),
    private val sessionVerifier: SupabaseSessionVerifier = HttpUrlConnectionSupabaseSessionVerifier(refreshTransport),
    private val clockMs: () -> Long = { System.currentTimeMillis() }
) : GroupRideRemoteStatusTransport {

    override fun checkRideStatus(
        credentials: NativeGroupRideCredentialStore.GroupRideCredentials
    ): GroupRideRemoteStatusOutcome {
        return executeCheck(
            credentials = credentials,
            preVerifiedSession = null
        )
    }

    internal fun checkPreVerifiedRideStatus(
        credentials: NativeGroupRideCredentialStore.GroupRideCredentials,
        preVerifiedSession: NativeGroupRideCredentialStore.VerifiedAuthSession
    ): GroupRideRemoteStatusOutcome {
        return executeCheck(
            credentials = credentials,
            preVerifiedSession = preVerifiedSession
        )
    }

    private fun executeCheck(
        credentials: NativeGroupRideCredentialStore.GroupRideCredentials,
        preVerifiedSession: NativeGroupRideCredentialStore.VerifiedAuthSession?
    ): GroupRideRemoteStatusOutcome {
        val endpointCheck = SupabaseEndpointValidator.validate(credentials.supabaseUrl, credentials.publishableKey)
        if (endpointCheck is SupabaseEndpointValidator.EndpointValidationResult.Invalid) {
            return GroupRideRemoteStatusOutcome.TransientFailure(
                reason = endpointCheck.reason,
                retryable = false
            )
        }
        val validEndpoint = endpointCheck as SupabaseEndpointValidator.EndpointValidationResult.Valid

        // Untrusted structural pre-check only before verifying against Supabase Auth.
        val preCheckClaims = GroupRideIdentityVerifier.parseUntrustedJwtClaims(credentials.accessToken)
            ?: return GroupRideRemoteStatusOutcome.TransientFailure(
                reason = "Missing or malformed JWT subject for Group Ride verification.",
                retryable = false
            )
        val originalSub = preCheckClaims.subject!!
        if (credentials.participantUserId != null && credentials.participantUserId != originalSub) {
            return GroupRideRemoteStatusOutcome.TransientFailure(
                reason = "Group Ride credential identity mismatch.",
                retryable = false
            )
        }

        var accessToken = credentials.accessToken
        var rotatedVerifiedSession: NativeGroupRideCredentialStore.VerifiedAuthSession? = null
        var verifiedCallerUserId: String? = preVerifiedSession
            ?.takeIf {
                it.verifiedUserId == originalSub &&
                    it.accessToken == credentials.accessToken &&
                    SupabaseEndpointValidator.sameOrigin(it.supabaseUrl, validEndpoint.normalizedUrl)
            }
            ?.verifiedUserId

        if (verifiedCallerUserId == null) {
            val isTokenExpired = GroupRideIdentityVerifier.isExpired(preCheckClaims, clockMs())
            val verificationOutcome = if (isTokenExpired) {
                if (credentials.refreshToken.isBlank()) {
                    SessionVerificationOutcome.Rejected("Session expired before Group Ride status verification.")
                } else {
                    sessionVerifier.refreshAndVerifySession(
                        supabaseUrl = validEndpoint.normalizedUrl,
                        publishableKey = validEndpoint.publishableKey,
                        refreshToken = credentials.refreshToken,
                        expectedUserId = originalSub
                    )
                }
            } else {
                when (
                    val initialVerify = sessionVerifier.verifyAccessToken(
                        supabaseUrl = validEndpoint.normalizedUrl,
                        publishableKey = validEndpoint.publishableKey,
                        accessToken = accessToken,
                        refreshToken = credentials.refreshToken
                    )
                ) {
                    is SessionVerificationOutcome.Rejected -> {
                        if (credentials.refreshToken.isNotBlank()) {
                            sessionVerifier.refreshAndVerifySession(
                                supabaseUrl = validEndpoint.normalizedUrl,
                                publishableKey = validEndpoint.publishableKey,
                                refreshToken = credentials.refreshToken,
                                expectedUserId = originalSub
                            )
                        } else {
                            initialVerify
                        }
                    }
                    else -> initialVerify
                }
            }

            when (verificationOutcome) {
                is SessionVerificationOutcome.Verified -> {
                    if (verificationOutcome.session.verifiedUserId != originalSub) {
                        return GroupRideRemoteStatusOutcome.TransientFailure(
                            reason = "Verified Supabase account identity did not match Group Ride owner.",
                            retryable = false
                        )
                    }
                    verifiedCallerUserId = verificationOutcome.session.verifiedUserId
                    if (verificationOutcome.session.accessToken != accessToken) {
                        accessToken = verificationOutcome.session.accessToken
                        rotatedVerifiedSession = verificationOutcome.session
                    }
                }
                is SessionVerificationOutcome.Rejected -> {
                    return GroupRideRemoteStatusOutcome.TransientFailure(
                        reason = verificationOutcome.reason,
                        retryable = false
                    )
                }
                is SessionVerificationOutcome.TransientFailure -> {
                    return GroupRideRemoteStatusOutcome.TransientFailure(
                        reason = verificationOutcome.reason,
                        retryable = true
                    )
                }
            }
        }

        var response = postGetGroupRideDetails(
            supabaseUrl = validEndpoint.normalizedUrl,
            publishableKey = validEndpoint.publishableKey,
            accessToken = accessToken,
            rideId = credentials.activeRideId
        )

        if (response.httpStatus == 401 && rotatedVerifiedSession == null && credentials.refreshToken.isNotBlank()) {
            when (
                val refreshOutcome = sessionVerifier.refreshAndVerifySession(
                    supabaseUrl = validEndpoint.normalizedUrl,
                    publishableKey = validEndpoint.publishableKey,
                    refreshToken = credentials.refreshToken,
                    expectedUserId = originalSub
                )
            ) {
                is SessionVerificationOutcome.Verified -> {
                    if (refreshOutcome.session.verifiedUserId != originalSub) {
                        return GroupRideRemoteStatusOutcome.TransientFailure(
                            reason = "Refreshed token identity did not match Group Ride account.",
                            retryable = false
                        )
                    }
                    verifiedCallerUserId = refreshOutcome.session.verifiedUserId
                    accessToken = refreshOutcome.session.accessToken
                    rotatedVerifiedSession = refreshOutcome.session
                    response = postGetGroupRideDetails(
                        supabaseUrl = validEndpoint.normalizedUrl,
                        publishableKey = validEndpoint.publishableKey,
                        accessToken = accessToken,
                        rideId = credentials.activeRideId
                    )
                }
                is SessionVerificationOutcome.Rejected -> {
                    return GroupRideRemoteStatusOutcome.TransientFailure(
                        reason = refreshOutcome.reason,
                        retryable = false
                    )
                }
                is SessionVerificationOutcome.TransientFailure -> {
                    return GroupRideRemoteStatusOutcome.TransientFailure(
                        reason = refreshOutcome.reason,
                        retryable = true
                    )
                }
            }
        }

        val callerUserId = verifiedCallerUserId
            ?: return GroupRideRemoteStatusOutcome.TransientFailure(
                reason = "Unable to verify caller identity from Supabase session.",
                retryable = false
            )
        if (callerUserId != originalSub) {
            return GroupRideRemoteStatusOutcome.TransientFailure(
                reason = "Verified Supabase user identity does not match Group Ride owner.",
                retryable = false
            )
        }
        return GroupRideRemoteStatusParser.classifyResponse(
            rideId = credentials.activeRideId,
            httpStatus = response.httpStatus,
            responseBody = response.body,
            callerUserId = callerUserId,
            rotatedAccessToken = rotatedVerifiedSession?.accessToken,
            rotatedRefreshToken = rotatedVerifiedSession?.refreshToken,
            rotatedVerifiedSession = rotatedVerifiedSession
        )
    }

    private data class HttpResponse(
        val httpStatus: Int,
        val body: String
    )

    private fun postGetGroupRideDetails(
        supabaseUrl: String,
        publishableKey: String,
        accessToken: String,
        rideId: String
    ): HttpResponse {
        val endpoint = "$supabaseUrl/rest/v1/rpc/get_group_ride_details"
        val bodyJson = "{\"p_ride_id\":${GroupRideCredentialCodec.quoteJsonString(rideId)}}"
        var connection: HttpURLConnection? = null
        return try {
            connection = (URL(endpoint).openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                connectTimeout = 10_000
                readTimeout = 10_000
                doOutput = true
                setRequestProperty("Content-Type", "application/json")
                setRequestProperty("apikey", publishableKey)
                setRequestProperty("Authorization", "Bearer $accessToken")
            }
            connection.outputStream.use { it.write(bodyJson.toByteArray(Charsets.UTF_8)) }
            val status = connection.responseCode
            val responseText = (if (status in 200..299) connection.inputStream else connection.errorStream)
                ?.bufferedReader()
                ?.use { it.readText() }
                .orEmpty()
            HttpResponse(status, responseText)
        } catch (failure: Exception) {
            val wrapped = "{\"message\":${GroupRideCredentialCodec.quoteJsonString(failure.message ?: "Network unreachable.")}}"
            HttpResponse(0, wrapped)
        } finally {
            connection?.disconnect()
        }
    }
}

internal data class GroupRideReconciliationSummary(
    val inspectedCount: Int,
    val resumedRideIds: List<String>,
    val finalizedRideIds: List<String>,
    val pendingRetryRideIds: List<String>
) {
    val hasPendingRetry: Boolean
        get() = pendingRetryRideIds.isNotEmpty()
}

/**
 * Reconciles unfinished Room `group_ride_records` (`status = 'recording'`) against remote
 * Supabase `get_group_ride_details` truth:
 * - Still `active` & caller active participant -> resumes recording while keeping all samples.
 * - Ended (`completed`/`cancelled`), missing, or caller removed -> finalizes Room record as `COMPLETED`
 *   keeping all samples.
 * - Offline / transient failure -> preserves `status = 'recording'` untouched so connectivity recovery
 *   can verify remotely later without false `INTERRUPTED` premature finalization.
 */
internal class GroupRideRecoveryCoordinator(
    private val repository: GroupRideRepository,
    private val transport: GroupRideRemoteStatusTransport,
    private val clockMs: () -> Long = { System.currentTimeMillis() },
    private val sessionVerifier: SupabaseSessionVerifier? = null
) {
    suspend fun reconcileUnfinishedRecords(
        participantUserId: String,
        loadCredentials: (rideId: String, expectedParticipantUserId: String) -> NativeGroupRideCredentialStore.GroupRideCredentials?,
        onTokensRotated: (String, String) -> Unit = { _, _ -> },
        onVerifiedSessionRotated: (NativeGroupRideCredentialStore.VerifiedAuthSession) -> Unit = {},
        onResumeRide: suspend (GroupRideRecord, GroupRideRemoteStatusOutcome.StillActive) -> Boolean,
        onRideFinalized: (rideId: String, localRecordId: String) -> Unit = { _, _ -> },
        onlyRideId: String? = null
    ): GroupRideReconciliationSummary {
        val cleanUserId = participantUserId.trim()
        if (cleanUserId.isEmpty()) {
            return GroupRideReconciliationSummary(0, emptyList(), emptyList(), emptyList())
        }
        val unfinished = repository.getUnfinishedRecordsForParticipant(cleanUserId)
            .filter { it.participantUserId == cleanUserId }
            .filter { onlyRideId == null || it.rideId == onlyRideId }
        if (unfinished.isEmpty()) {
            return GroupRideReconciliationSummary(0, emptyList(), emptyList(), emptyList())
        }

        val resumed = ArrayList<String>()
        val finalized = ArrayList<String>()
        val pendingRetry = ArrayList<String>()

        for (record in unfinished) {
            val ownerUserId = record.participantUserId ?: continue
            val credentials = loadCredentials(record.rideId, ownerUserId)
            if (credentials == null) {
                pendingRetry.add(record.rideId)
                continue
            }
            val nowMs = clockMs()
            val claims = GroupRideIdentityVerifier.parseUntrustedJwtClaims(credentials.accessToken)
            val tokenSub = claims?.subject
            if (claims == null ||
                tokenSub == null ||
                tokenSub != ownerUserId ||
                (credentials.participantUserId != null && credentials.participantUserId != ownerUserId)
            ) {
                // Never verify or finalize a user's ride record without a matching participant identity.
                pendingRetry.add(record.rideId)
                continue
            }
            val isTokenExpired = GroupRideIdentityVerifier.isExpired(claims, nowMs)
            if (isTokenExpired && credentials.refreshToken.isBlank()) {
                pendingRetry.add(record.rideId)
                continue
            }

            var credentialsToUse = credentials
            var preVerifiedSession: NativeGroupRideCredentialStore.VerifiedAuthSession? = null
            if (sessionVerifier != null) {
                val endpointCheck = SupabaseEndpointValidator.validate(
                    credentials.supabaseUrl,
                    credentials.publishableKey
                )
                if (endpointCheck !is SupabaseEndpointValidator.EndpointValidationResult.Valid) {
                    pendingRetry.add(record.rideId)
                    continue
                }
                val verifiedOutcome = if (isTokenExpired) {
                    sessionVerifier.refreshAndVerifySession(
                        supabaseUrl = endpointCheck.normalizedUrl,
                        publishableKey = endpointCheck.publishableKey,
                        refreshToken = credentials.refreshToken,
                        expectedUserId = ownerUserId
                    )
                } else {
                    when (
                        val initial = sessionVerifier.verifyAccessToken(
                            supabaseUrl = endpointCheck.normalizedUrl,
                            publishableKey = endpointCheck.publishableKey,
                            accessToken = credentials.accessToken,
                            refreshToken = credentials.refreshToken
                        )
                    ) {
                        is SessionVerificationOutcome.Rejected -> {
                            if (credentials.refreshToken.isNotBlank()) {
                                sessionVerifier.refreshAndVerifySession(
                                    supabaseUrl = endpointCheck.normalizedUrl,
                                    publishableKey = endpointCheck.publishableKey,
                                    refreshToken = credentials.refreshToken,
                                    expectedUserId = ownerUserId
                                )
                            } else {
                                initial
                            }
                        }
                        else -> initial
                    }
                }

                if (verifiedOutcome !is SessionVerificationOutcome.Verified ||
                    verifiedOutcome.session.verifiedUserId != ownerUserId
                ) {
                    // Server rejected or could not verify credentials: fail closed and keep record intact.
                    pendingRetry.add(record.rideId)
                    continue
                }
                preVerifiedSession = verifiedOutcome.session
                if (verifiedOutcome.session.accessToken != credentials.accessToken) {
                    val rotatedRefresh = verifiedOutcome.session.refreshToken.ifBlank { credentials.refreshToken }
                    onTokensRotated(verifiedOutcome.session.accessToken, rotatedRefresh)
                    onVerifiedSessionRotated(verifiedOutcome.session.copy(refreshToken = rotatedRefresh))
                    credentialsToUse = credentials.copy(
                        accessToken = verifiedOutcome.session.accessToken,
                        refreshToken = rotatedRefresh,
                        participantUserId = ownerUserId
                    )
                }
            }

            val outcome = if (preVerifiedSession != null && transport is HttpUrlConnectionGroupRideStatusTransport) {
                transport.checkPreVerifiedRideStatus(credentialsToUse, preVerifiedSession)
            } else {
                transport.checkRideStatus(credentialsToUse)
            }

            when (outcome) {
                is GroupRideRemoteStatusOutcome.StillActive -> {
                    outcome.rotatedVerifiedSession?.let { rotated ->
                        onVerifiedSessionRotated(rotated)
                    }
                    if (outcome.rotatedAccessToken != null && outcome.rotatedRefreshToken != null) {
                        onTokensRotated(outcome.rotatedAccessToken, outcome.rotatedRefreshToken)
                    }
                    if (onResumeRide(record, outcome)) {
                        resumed.add(record.rideId)
                    } else {
                        pendingRetry.add(record.rideId)
                    }
                }

                is GroupRideRemoteStatusOutcome.EndedOrRemoved -> {
                    outcome.rotatedVerifiedSession?.let { rotated ->
                        onVerifiedSessionRotated(rotated)
                    }
                    if (outcome.rotatedAccessToken != null && outcome.rotatedRefreshToken != null) {
                        onTokensRotated(outcome.rotatedAccessToken, outcome.rotatedRefreshToken)
                    }
                    val now = clockMs()
                    val resolvedEndedAt = resolveAuthoritativeEndedAtMs(
                        startedAtMs = record.startedAt,
                        remoteEndedAtMs = outcome.endedAtMs,
                        checkpointCaptureAtMs = record.checkpointCaptureAt,
                        fallbackClockMs = now
                    )
                    repository.finalizeRecord(
                        localRecordId = record.localRecordId,
                        status = GroupRideLocalStatus.COMPLETED,
                        endedAt = resolvedEndedAt,
                        updatedAt = maxOf(now, resolvedEndedAt),
                        expectedParticipantUserId = ownerUserId
                    )
                    onRideFinalized(record.rideId, record.localRecordId)
                    finalized.add(record.rideId)
                }

                is GroupRideRemoteStatusOutcome.TransientFailure -> {
                    // Never mark COMPLETED or INTERRUPTED blindly on transient/offline failure.
                    pendingRetry.add(record.rideId)
                }
            }
        }

        return GroupRideReconciliationSummary(
            inspectedCount = unfinished.size,
            resumedRideIds = resumed,
            finalizedRideIds = finalized,
            pendingRetryRideIds = pendingRetry
        )
    }

    companion object {
        /**
         * Selects the best end timestamp for a remotely ended Group Ride:
         * 1. Authoritative remote `ended_at` (clamped to >= startedAt to guard against clock skew).
         * 2. Valid local `checkpointCaptureAt` strictly after `startedAt`.
         * 3. Current device clock (clamped to >= startedAt).
         */
        internal fun resolveAuthoritativeEndedAtMs(
            startedAtMs: Long,
            remoteEndedAtMs: Long?,
            checkpointCaptureAtMs: Long?,
            fallbackClockMs: Long
        ): Long {
            return when {
                remoteEndedAtMs != null && remoteEndedAtMs > 0L -> maxOf(startedAtMs, remoteEndedAtMs)
                checkpointCaptureAtMs != null && checkpointCaptureAtMs > startedAtMs -> checkpointCaptureAtMs
                else -> maxOf(startedAtMs, fallbackClockMs)
            }
        }
    }
}
