package com.wayline.gps.tracking.service

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Pure JVM JSON codec for Group Ride active-ride credentials and server-verified auth sessions.
 */
internal object GroupRideCredentialCodec {
    fun encode(credentials: NativeGroupRideCredentialStore.GroupRideCredentials): String {
        val sb = StringBuilder()
        sb.append('{')
        sb.append("\"url\":").append(quoteJsonString(credentials.supabaseUrl)).append(',')
        sb.append("\"key\":").append(quoteJsonString(credentials.publishableKey)).append(',')
        sb.append("\"access\":").append(quoteJsonString(credentials.accessToken)).append(',')
        sb.append("\"refresh\":").append(quoteJsonString(credentials.refreshToken)).append(',')
        sb.append("\"activeRideId\":").append(quoteJsonString(credentials.activeRideId))
        credentials.participantUserId?.takeIf { it.isNotBlank() }?.let {
            sb.append(",\"participantUserId\":").append(quoteJsonString(it))
        }
        credentials.trackingSessionId?.takeIf { it.isNotBlank() }?.let {
            sb.append(",\"trackingSessionId\":").append(quoteJsonString(it))
        }
        credentials.localRecordId?.takeIf { it.isNotBlank() }?.let {
            sb.append(",\"localRecordId\":").append(quoteJsonString(it))
        }
        sb.append('}')
        return sb.toString()
    }

    fun decode(rawJson: String): NativeGroupRideCredentialStore.GroupRideCredentials? {
        return runCatching {
            val map = LiveShareCredentialCodec.parseJsonObject(rawJson) ?: return null
            val url = (map["url"] as? String)?.trim().orEmpty()
            val key = (map["key"] as? String)?.trim().orEmpty()
            val access = (map["access"] as? String)?.trim().orEmpty()
            val refresh = (map["refresh"] as? String)?.trim().orEmpty()
            val activeRideId = (map["activeRideId"] as? String)?.trim().orEmpty()
            val participantUserId = (map["participantUserId"] as? String)?.trim()?.takeIf { it.isNotEmpty() }
            val trackingSessionId = (map["trackingSessionId"] as? String)?.trim()?.takeIf { it.isNotEmpty() }
            val localRecordId = (map["localRecordId"] as? String)?.trim()?.takeIf { it.isNotEmpty() }
            if (url.isBlank() || key.isBlank() || access.isBlank() || refresh.isBlank() || activeRideId.isBlank()) {
                return null
            }
            NativeGroupRideCredentialStore.GroupRideCredentials(
                supabaseUrl = url,
                publishableKey = key,
                accessToken = access,
                refreshToken = refresh,
                activeRideId = activeRideId,
                participantUserId = participantUserId,
                trackingSessionId = trackingSessionId,
                localRecordId = localRecordId
            )
        }.getOrNull()
    }

    fun encodeAuthSession(session: NativeGroupRideCredentialStore.VerifiedAuthSession): String {
        val sb = StringBuilder()
        sb.append('{')
        sb.append("\"url\":").append(quoteJsonString(session.supabaseUrl)).append(',')
        sb.append("\"key\":").append(quoteJsonString(session.publishableKey)).append(',')
        sb.append("\"userId\":").append(quoteJsonString(session.verifiedUserId)).append(',')
        sb.append("\"access\":").append(quoteJsonString(session.accessToken)).append(',')
        sb.append("\"refresh\":").append(quoteJsonString(session.refreshToken)).append(',')
        sb.append("\"verifiedAtMs\":").append(session.verifiedAtMs)
        sb.append('}')
        return sb.toString()
    }

    fun decodeAuthSession(rawJson: String): NativeGroupRideCredentialStore.VerifiedAuthSession? {
        return runCatching {
            val map = LiveShareCredentialCodec.parseJsonObject(rawJson) ?: return null
            val url = (map["url"] as? String)?.trim().orEmpty()
            val key = (map["key"] as? String)?.trim().orEmpty()
            val userId = (map["userId"] as? String)?.trim().orEmpty()
            val access = (map["access"] as? String)?.trim().orEmpty()
            val refresh = (map["refresh"] as? String)?.trim().orEmpty()
            val verifiedAtMs = (map["verifiedAtMs"] as? Number)?.toLong() ?: 0L
            if (url.isBlank() || key.isBlank() || userId.isBlank() || access.isBlank()) {
                return null
            }
            NativeGroupRideCredentialStore.VerifiedAuthSession(
                supabaseUrl = url,
                publishableKey = key,
                verifiedUserId = userId,
                accessToken = access,
                refreshToken = refresh,
                verifiedAtMs = verifiedAtMs
            )
        }.getOrNull()
    }

    internal fun quoteJsonString(value: String): String {
        val sb = StringBuilder(value.length + 2)
        sb.append('"')
        for (ch in value) {
            when (ch) {
                '\\' -> sb.append("\\\\")
                '"' -> sb.append("\\\"")
                '\n' -> sb.append("\\n")
                '\r' -> sb.append("\\r")
                '\t' -> sb.append("\\t")
                '\b' -> sb.append("\\b")
                else -> {
                    if (ch.code < 0x20) {
                        sb.append("\\u").append(ch.code.toString(16).padStart(4, '0'))
                    } else {
                        sb.append(ch)
                    }
                }
            }
        }
        sb.append('"')
        return sb.toString()
    }
}

/**
 * Pure JVM validator for Supabase Auth endpoint URLs and publishable API keys.
 * Prevents insecure transport, credential injection into URLs, secret/service-role key misuse,
 * and cross-origin verification redirects away from an active verified backend origin.
 */
internal object SupabaseEndpointValidator {
    sealed class EndpointValidationResult {
        data class Valid(
            val normalizedUrl: String,
            val publishableKey: String
        ) : EndpointValidationResult()

        data class Invalid(val reason: String) : EndpointValidationResult()
    }

    fun validate(
        supabaseUrl: String?,
        publishableKey: String?,
        expectedOriginUrl: String? = null
    ): EndpointValidationResult {
        val rawUrl = supabaseUrl?.trim()?.trimEnd('/').orEmpty()
        val rawKey = publishableKey?.trim().orEmpty()
        if (rawUrl.isEmpty() || rawKey.isEmpty()) {
            return EndpointValidationResult.Invalid("Supabase URL and publishable key are required.")
        }
        if (rawKey.any { it.isWhitespace() || it.code < 0x20 }) {
            return EndpointValidationResult.Invalid("Supabase publishable key contains invalid characters.")
        }
        if (rawKey.startsWith("sb_secret_", ignoreCase = true) || isServiceRoleJwt(rawKey)) {
            return EndpointValidationResult.Invalid("Secret or service-role keys must never be used on mobile clients.")
        }

        val parsed = parseNormalizedUri(rawUrl)
            ?: return EndpointValidationResult.Invalid("Supabase URL is malformed.")
        val scheme = parsed.scheme.lowercase()
        val host = parsed.host.lowercase()
        if (parsed.rawUserInfo != null || parsed.rawQuery != null || parsed.rawFragment != null) {
            return EndpointValidationResult.Invalid("Supabase URL must not contain userinfo, query parameters, or fragments.")
        }
        val isLoopback = host == "localhost" || host == "127.0.0.1" || host == "10.0.2.2"
        if (scheme != "https" && !(scheme == "http" && isLoopback)) {
            return EndpointValidationResult.Invalid("Supabase endpoint must use HTTPS.")
        }

        val expected = expectedOriginUrl?.trim()?.takeIf { it.isNotEmpty() }
        if (expected != null && !sameOrigin(rawUrl, expected)) {
            return EndpointValidationResult.Invalid("Supabase endpoint origin does not match the active verified session.")
        }

        return EndpointValidationResult.Valid(
            normalizedUrl = rawUrl,
            publishableKey = rawKey
        )
    }

    fun sameOrigin(urlA: String?, urlB: String?): Boolean {
        val uriA = parseNormalizedUri(urlA) ?: return false
        val uriB = parseNormalizedUri(urlB) ?: return false
        return uriA.scheme.equals(uriB.scheme, ignoreCase = true) &&
            uriA.host.equals(uriB.host, ignoreCase = true) &&
            effectivePort(uriA) == effectivePort(uriB)
    }

    private fun parseNormalizedUri(raw: String?): URI? {
        val trimmed = raw?.trim()?.trimEnd('/').orEmpty()
        if (trimmed.isEmpty()) return null
        val uri = runCatching { URI(trimmed) }.getOrNull() ?: return null
        if (uri.scheme.isNullOrBlank() || uri.host.isNullOrBlank()) return null
        return uri
    }

    private fun effectivePort(uri: URI): Int {
        if (uri.port != -1) return uri.port
        return if (uri.scheme.equals("http", ignoreCase = true)) 80 else 443
    }

    private fun isServiceRoleJwt(key: String): Boolean {
        val parts = key.split('.')
        if (parts.size != 3 || parts[1].isBlank()) return false
        val payloadBytes = decodeBase64UrlBytes(parts[1]) ?: return false
        val map = LiveShareCredentialCodec.parseJsonObject(payloadBytes.toString(Charsets.UTF_8)) ?: return false
        val role = (map["role"] as? String)?.trim()?.lowercase()
        return role == "service_role"
    }

    internal fun decodeBase64UrlBytes(input: String): ByteArray? {
        if (input.isEmpty()) return null
        var acc = 0
        var bits = 0
        val out = ArrayList<Byte>((input.length * 3) / 4)
        for (ch in input) {
            if (ch == '=') break
            val value = when (ch) {
                in 'A'..'Z' -> ch.code - 'A'.code
                in 'a'..'z' -> ch.code - 'a'.code + 26
                in '0'..'9' -> ch.code - '0'.code + 52
                '+', '-' -> 62
                '/', '_' -> 63
                else -> return null
            }
            acc = (acc shl 6) or value
            bits += 6
            if (bits >= 8) {
                bits -= 8
                out.add(((acc ushr bits) and 0xFF).toByte())
            }
        }
        return out.toByteArray()
    }
}

internal sealed class SessionVerificationOutcome {
    data class Verified(
        val session: NativeGroupRideCredentialStore.VerifiedAuthSession
    ) : SessionVerificationOutcome()

    data class Rejected(val reason: String) : SessionVerificationOutcome()

    data class TransientFailure(val reason: String) : SessionVerificationOutcome()
}

internal interface SupabaseSessionVerifier {
    fun verifyAccessToken(
        supabaseUrl: String,
        publishableKey: String,
        accessToken: String,
        refreshToken: String = ""
    ): SessionVerificationOutcome

    fun refreshAndVerifySession(
        supabaseUrl: String,
        publishableKey: String,
        refreshToken: String,
        expectedUserId: String
    ): SessionVerificationOutcome
}

/**
 * Verifies Supabase user sessions against the backend Auth service (`GET /auth/v1/user`
 * and `POST /auth/v1/token?grant_type=refresh_token`) rather than trusting client-decoded JWT payloads.
 * Pure JVM implementation (`HttpURLConnection` + [LiveShareCredentialCodec]) with zero Android framework calls.
 */
internal class HttpUrlConnectionSupabaseSessionVerifier(
    private val refreshTransport: LiveLocationTransport? = null,
    private val clockMs: () -> Long = { System.currentTimeMillis() }
) : SupabaseSessionVerifier {

    override fun verifyAccessToken(
        supabaseUrl: String,
        publishableKey: String,
        accessToken: String,
        refreshToken: String
    ): SessionVerificationOutcome {
        val endpointCheck = SupabaseEndpointValidator.validate(supabaseUrl, publishableKey)
        if (endpointCheck is SupabaseEndpointValidator.EndpointValidationResult.Invalid) {
            return SessionVerificationOutcome.Rejected(endpointCheck.reason)
        }
        val validEndpoint = endpointCheck as SupabaseEndpointValidator.EndpointValidationResult.Valid

        val trimmedAccess = accessToken.trim()
        val nowMs = clockMs()
        // Untrusted structural pre-check only; never treated as signature proof.
        val preCheckClaims = GroupRideIdentityVerifier.parseUntrustedJwtClaims(trimmedAccess)
            ?: return SessionVerificationOutcome.Rejected("Access token is malformed or missing a subject claim.")
        if (GroupRideIdentityVerifier.isExpired(preCheckClaims, nowMs)) {
            return SessionVerificationOutcome.Rejected("Access token is expired.")
        }

        val response = getAuthUser(
            supabaseUrl = validEndpoint.normalizedUrl,
            publishableKey = validEndpoint.publishableKey,
            accessToken = trimmedAccess
        )

        if (response.httpStatus in 200..299) {
            val map = LiveShareCredentialCodec.parseJsonObject(response.body)
            val verifiedUserId = (map?.get("id") as? String)?.trim().orEmpty()
            if (verifiedUserId.isEmpty()) {
                return SessionVerificationOutcome.Rejected("Supabase Auth response is missing user identity.")
            }
            if (verifiedUserId != preCheckClaims.subject) {
                return SessionVerificationOutcome.Rejected("Supabase Auth user does not match access token subject.")
            }
            return SessionVerificationOutcome.Verified(
                NativeGroupRideCredentialStore.VerifiedAuthSession(
                    supabaseUrl = validEndpoint.normalizedUrl,
                    publishableKey = validEndpoint.publishableKey,
                    verifiedUserId = verifiedUserId,
                    accessToken = trimmedAccess,
                    refreshToken = refreshToken.trim(),
                    verifiedAtMs = nowMs
                )
            )
        }

        val errorMsg = extractErrorMessage(response.body)
        if (response.httpStatus == 400 ||
            response.httpStatus == 401 ||
            response.httpStatus == 403 ||
            response.httpStatus == 404 ||
            response.httpStatus == 422
        ) {
            return SessionVerificationOutcome.Rejected(
                errorMsg ?: "Supabase Auth rejected access token (HTTP ${response.httpStatus})."
            )
        }

        return SessionVerificationOutcome.TransientFailure(
            errorMsg ?: "Unable to verify Supabase session (HTTP ${response.httpStatus})."
        )
    }

    override fun refreshAndVerifySession(
        supabaseUrl: String,
        publishableKey: String,
        refreshToken: String,
        expectedUserId: String
    ): SessionVerificationOutcome {
        val endpointCheck = SupabaseEndpointValidator.validate(supabaseUrl, publishableKey)
        if (endpointCheck is SupabaseEndpointValidator.EndpointValidationResult.Invalid) {
            return SessionVerificationOutcome.Rejected(endpointCheck.reason)
        }
        val validEndpoint = endpointCheck as SupabaseEndpointValidator.EndpointValidationResult.Valid

        val trimmedRefresh = refreshToken.trim()
        val cleanExpectedUser = expectedUserId.trim()
        if (trimmedRefresh.isEmpty() || cleanExpectedUser.isEmpty()) {
            return SessionVerificationOutcome.Rejected("Refresh token and expected participant identity are required.")
        }

        val refreshOutcome = if (refreshTransport != null) {
            refreshTransport.refreshSessionTokens(
                validEndpoint.normalizedUrl,
                validEndpoint.publishableKey,
                trimmedRefresh
            )
        } else {
            postRefreshToken(
                validEndpoint.normalizedUrl,
                validEndpoint.publishableKey,
                trimmedRefresh
            )
        }

        return when (refreshOutcome) {
            is TokenRefreshOutcome.Success -> {
                when (
                    val verified = verifyAccessToken(
                        supabaseUrl = validEndpoint.normalizedUrl,
                        publishableKey = validEndpoint.publishableKey,
                        accessToken = refreshOutcome.accessToken,
                        refreshToken = refreshOutcome.refreshToken
                    )
                ) {
                    is SessionVerificationOutcome.Verified -> {
                        if (verified.session.verifiedUserId != cleanExpectedUser) {
                            SessionVerificationOutcome.Rejected("Refreshed Supabase session belongs to a different user.")
                        } else {
                            verified
                        }
                    }
                    is SessionVerificationOutcome.Rejected -> verified
                    is SessionVerificationOutcome.TransientFailure -> verified
                }
            }
            is TokenRefreshOutcome.InvalidGrant -> {
                SessionVerificationOutcome.Rejected(
                    refreshOutcome.errorMessage ?: "Session expired and refresh token was rejected."
                )
            }
            is TokenRefreshOutcome.TransientError -> {
                SessionVerificationOutcome.TransientFailure(
                    refreshOutcome.errorMessage ?: "Temporary error refreshing Supabase session."
                )
            }
        }
    }

    private data class HttpResult(val httpStatus: Int, val body: String)

    private fun getAuthUser(
        supabaseUrl: String,
        publishableKey: String,
        accessToken: String
    ): HttpResult {
        val endpoint = "$supabaseUrl/auth/v1/user"
        var connection: HttpURLConnection? = null
        return try {
            connection = (URL(endpoint).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = 10_000
                readTimeout = 10_000
                setRequestProperty("apikey", publishableKey)
                setRequestProperty("Authorization", "Bearer $accessToken")
            }
            val status = connection.responseCode
            val body = (if (status in 200..299) connection.inputStream else connection.errorStream)
                ?.bufferedReader()
                ?.use { it.readText() }
                .orEmpty()
            HttpResult(status, body)
        } catch (failure: Exception) {
            HttpResult(0, failure.message ?: "Network unreachable.")
        } finally {
            connection?.disconnect()
        }
    }

    private fun postRefreshToken(
        supabaseUrl: String,
        publishableKey: String,
        refreshToken: String
    ): TokenRefreshOutcome {
        val endpoint = "$supabaseUrl/auth/v1/token?grant_type=refresh_token"
        val bodyJson = "{\"refresh_token\":${GroupRideCredentialCodec.quoteJsonString(refreshToken)}}"
        var connection: HttpURLConnection? = null
        return try {
            connection = (URL(endpoint).openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                connectTimeout = 10_000
                readTimeout = 10_000
                doOutput = true
                setRequestProperty("Content-Type", "application/json")
                setRequestProperty("apikey", publishableKey)
            }
            connection.outputStream.use { it.write(bodyJson.toByteArray(Charsets.UTF_8)) }
            val status = connection.responseCode
            val responseText = (if (status in 200..299) connection.inputStream else connection.errorStream)
                ?.bufferedReader()
                ?.use { it.readText() }
                .orEmpty()
            if (status in 200..299) {
                val map = LiveShareCredentialCodec.parseJsonObject(responseText)
                val newAccess = (map?.get("access_token") as? String)?.trim().orEmpty()
                val newRefresh = (map?.get("refresh_token") as? String)?.trim().orEmpty()
                if (newAccess.isBlank() || newRefresh.isBlank()) {
                    TokenRefreshOutcome.TransientError(status, "Token refresh returned blank credentials.")
                } else {
                    TokenRefreshOutcome.Success(newAccess, newRefresh)
                }
            } else {
                val message = extractErrorMessage(responseText)
                if (status in 400..499 && status != 408 && status != 429) {
                    TokenRefreshOutcome.InvalidGrant(status, message)
                } else {
                    TokenRefreshOutcome.TransientError(status, message)
                }
            }
        } catch (failure: Exception) {
            TokenRefreshOutcome.TransientError(0, failure.message)
        } finally {
            connection?.disconnect()
        }
    }

    private fun extractErrorMessage(responseText: String): String? {
        if (responseText.isBlank()) return null
        val map = LiveShareCredentialCodec.parseJsonObject(responseText) ?: return null
        return listOf("msg", "message", "error_description", "error")
            .firstNotNullOfOrNull { key -> (map[key] as? String)?.trim()?.takeIf { it.isNotEmpty() } }
    }
}

internal object GroupRideIdentityVerifier {

    sealed class IdentityVerificationResult {
        data class Verified(
            val subject: String,
            val accessToken: String,
            val session: NativeGroupRideCredentialStore.VerifiedAuthSession
        ) : IdentityVerificationResult()

        data class Rejected(
            val reason: String,
            val isTransient: Boolean = false
        ) : IdentityVerificationResult()
    }

    /**
     * Untrusted structural pre-check ONLY. Base64URL-decoding JWT payload claims NEVER proves
     * cryptographic signature authenticity and MUST NEVER be accepted as standalone authentication.
     */
    fun parseUntrustedJwtClaims(accessToken: String?): LiveLocationSampleValidator.JwtClaims? {
        val trimmed = accessToken?.trim().orEmpty()
        if (trimmed.isEmpty()) return null
        val parts = trimmed.split('.')
        if (parts.size != 3 || parts.any { it.isBlank() }) return null
        val claims = LiveLocationSampleValidator.extractJwtClaims(trimmed) ?: return null
        if (claims.subject.isNullOrBlank()) return null
        return claims
    }

    fun isExpired(claims: LiveLocationSampleValidator.JwtClaims, nowMs: Long): Boolean {
        val expMs = claims.expiresAtMs ?: return false
        return expMs <= nowMs
    }

    /**
     * Untrusted claim extraction for structural pre-checks and freshness ordering only.
     * Caller identity MUST come from [VerifiedAuthSession] verified via [SupabaseSessionVerifier].
     */
    fun parseUntrustedSubject(
        accessToken: String?,
        nowMs: Long = System.currentTimeMillis(),
        allowExpired: Boolean = false
    ): String? {
        val claims = parseUntrustedJwtClaims(accessToken) ?: return null
        if (!allowExpired && isExpired(claims, nowMs)) return null
        return claims.subject
    }

    fun verifyStoredSession(
        storedSession: NativeGroupRideCredentialStore.VerifiedAuthSession?,
        requestedParticipantUserId: String? = null,
        nowMs: Long = System.currentTimeMillis()
    ): IdentityVerificationResult {
        val session = storedSession
            ?: return IdentityVerificationResult.Rejected("Authenticated Supabase session is required.")
        if (session.verifiedUserId.isBlank()) {
            return IdentityVerificationResult.Rejected("Stored auth session is missing verified user identity.")
        }
        val endpointCheck = SupabaseEndpointValidator.validate(session.supabaseUrl, session.publishableKey)
        if (endpointCheck is SupabaseEndpointValidator.EndpointValidationResult.Invalid) {
            return IdentityVerificationResult.Rejected(endpointCheck.reason)
        }
        val claims = parseUntrustedJwtClaims(session.accessToken)
            ?: return IdentityVerificationResult.Rejected("Stored access token is malformed or missing a subject claim.")
        if (isExpired(claims, nowMs)) {
            return IdentityVerificationResult.Rejected("Stored access token is expired.")
        }
        if (claims.subject != session.verifiedUserId) {
            return IdentityVerificationResult.Rejected("Stored auth session user does not match token subject.")
        }
        val requestedUser = requestedParticipantUserId?.trim()?.takeIf { it.isNotEmpty() }
        if (requestedUser != null && requestedUser != session.verifiedUserId) {
            return IdentityVerificationResult.Rejected("Requested participant identity does not match the signed-in account.")
        }
        return IdentityVerificationResult.Verified(
            subject = session.verifiedUserId,
            accessToken = session.accessToken,
            session = session
        )
    }

    fun verifyCallerSession(
        explicitAccessTokenProvided: Boolean,
        explicitAccessToken: String?,
        explicitRefreshToken: String? = null,
        explicitSupabaseUrl: String? = null,
        explicitPublishableKey: String? = null,
        storedSession: NativeGroupRideCredentialStore.VerifiedAuthSession?,
        requestedParticipantUserId: String?,
        verifier: SupabaseSessionVerifier,
        nowMs: Long = System.currentTimeMillis()
    ): IdentityVerificationResult {
        if (!explicitAccessTokenProvided) {
            return verifyStoredSession(
                storedSession = storedSession,
                requestedParticipantUserId = requestedParticipantUserId,
                nowMs = nowMs
            )
        }

        val candidateToken = explicitAccessToken?.trim().orEmpty()
        if (candidateToken.isEmpty()) {
            return IdentityVerificationResult.Rejected("Authenticated access token is required.")
        }
        val claims = parseUntrustedJwtClaims(candidateToken)
            ?: return IdentityVerificationResult.Rejected("Access token is malformed or missing a valid subject claim.")
        if (isExpired(claims, nowMs)) {
            return IdentityVerificationResult.Rejected("Access token is expired.")
        }
        val requestedUser = requestedParticipantUserId?.trim()?.takeIf { it.isNotEmpty() }
        if (requestedUser != null && requestedUser != claims.subject) {
            return IdentityVerificationResult.Rejected("Requested participant identity does not match the token subject.")
        }

        // Fast path: exact token already server-verified & stored for the same user & backend origin.
        if (storedSession != null &&
            storedSession.accessToken == candidateToken &&
            storedSession.verifiedUserId == claims.subject &&
            SupabaseEndpointValidator.validate(storedSession.supabaseUrl, storedSession.publishableKey) is SupabaseEndpointValidator.EndpointValidationResult.Valid &&
            (explicitSupabaseUrl.isNullOrBlank() || SupabaseEndpointValidator.sameOrigin(explicitSupabaseUrl, storedSession.supabaseUrl))
        ) {
            val resolvedSession = explicitRefreshToken?.trim()?.takeIf { it.isNotEmpty() && storedSession.refreshToken.isBlank() }
                ?.let { storedSession.copy(refreshToken = it) }
                ?: storedSession
            return IdentityVerificationResult.Verified(
                subject = resolvedSession.verifiedUserId,
                accessToken = candidateToken,
                session = resolvedSession
            )
        }

        val candidateUrl = explicitSupabaseUrl?.trim()?.takeIf { it.isNotEmpty() }
            ?: storedSession?.supabaseUrl.orEmpty()
        val candidateKey = explicitPublishableKey?.trim()?.takeIf { it.isNotEmpty() }
            ?: storedSession?.publishableKey.orEmpty()
        val endpointCheck = SupabaseEndpointValidator.validate(
            supabaseUrl = candidateUrl,
            publishableKey = candidateKey,
            expectedOriginUrl = storedSession?.supabaseUrl
        )
        if (endpointCheck is SupabaseEndpointValidator.EndpointValidationResult.Invalid) {
            return IdentityVerificationResult.Rejected(endpointCheck.reason)
        }
        val validEndpoint = endpointCheck as SupabaseEndpointValidator.EndpointValidationResult.Valid

        val refresh = explicitRefreshToken?.trim()?.takeIf { it.isNotEmpty() }
            ?: storedSession?.takeIf { it.verifiedUserId == claims.subject }?.refreshToken.orEmpty()

        return when (
            val outcome = verifier.verifyAccessToken(
                supabaseUrl = validEndpoint.normalizedUrl,
                publishableKey = validEndpoint.publishableKey,
                accessToken = candidateToken,
                refreshToken = refresh
            )
        ) {
            is SessionVerificationOutcome.Verified -> {
                if (requestedUser != null && outcome.session.verifiedUserId != requestedUser) {
                    IdentityVerificationResult.Rejected("Requested participant identity does not match the signed-in account.")
                } else {
                    IdentityVerificationResult.Verified(
                        subject = outcome.session.verifiedUserId,
                        accessToken = outcome.session.accessToken,
                        session = outcome.session
                    )
                }
            }
            is SessionVerificationOutcome.Rejected -> {
                IdentityVerificationResult.Rejected(outcome.reason, isTransient = false)
            }
            is SessionVerificationOutcome.TransientFailure -> {
                // Fail closed when offline/unreachable if this token has not been server-verified.
                IdentityVerificationResult.Rejected(outcome.reason, isTransient = true)
            }
        }
    }

    /**
     * Resolves the current server-verified user ID strictly from [storedSession].
     * Never falls back to stale `activeRideCreds` or `liveShareCreds` when no active verified session exists.
     */
    fun resolveStoredAuthenticatedUserId(
        storedSession: NativeGroupRideCredentialStore.VerifiedAuthSession?,
        nowMs: Long = System.currentTimeMillis()
    ): String? {
        return (verifyStoredSession(storedSession, requestedParticipantUserId = null, nowMs = nowMs)
            as? IdentityVerificationResult.Verified)?.subject
    }

    /**
     * Resolves a user ID eligible for background recovery ONLY from an active [storedSession].
     * Permits an expired access token only when a non-blank refresh token is available for
     * backend refresh verification; still fails closed whenever [storedSession] is absent/cleared.
     */
    fun resolveRecoverableAuthenticatedUserId(
        storedSession: NativeGroupRideCredentialStore.VerifiedAuthSession?,
        activeRideCreds: NativeGroupRideCredentialStore.GroupRideCredentials? = null,
        nowMs: Long = System.currentTimeMillis()
    ): String? {
        val session = storedSession ?: return null
        if (session.verifiedUserId.isBlank()) return null
        if (SupabaseEndpointValidator.validate(session.supabaseUrl, session.publishableKey) !is SupabaseEndpointValidator.EndpointValidationResult.Valid) {
            return null
        }
        val sessionClaims = parseUntrustedJwtClaims(session.accessToken) ?: return null
        if (sessionClaims.subject != session.verifiedUserId) return null

        if (!isExpired(sessionClaims, nowMs)) {
            return session.verifiedUserId
        }
        val matchingActiveRideRefresh = activeRideCreds
            ?.takeIf {
                (it.participantUserId == null || it.participantUserId == session.verifiedUserId) &&
                    parseUntrustedSubject(it.accessToken, nowMs = nowMs, allowExpired = true) == session.verifiedUserId
            }
            ?.refreshToken
            ?.trim()
            ?.takeIf { it.isNotEmpty() }
        val hasRefresh = session.refreshToken.isNotBlank() || matchingActiveRideRefresh != null
        return if (hasRefresh) session.verifiedUserId else null
    }

    /**
     * Resolves credentials for background ride status reconciliation.
     * Requires a matching server-verified [storedSession] for [expectedParticipantUserId] and
     * NEVER falls back to orphaned [activeRideCreds] or live-share stores when signed out.
     */
    fun resolveCredentialsForRide(
        rideId: String,
        expectedParticipantUserId: String? = null,
        storedSession: NativeGroupRideCredentialStore.VerifiedAuthSession?,
        activeRideCreds: NativeGroupRideCredentialStore.GroupRideCredentials?,
        nowMs: Long = System.currentTimeMillis()
    ): NativeGroupRideCredentialStore.GroupRideCredentials? {
        val cleanedRideId = rideId.trim()
        if (cleanedRideId.isEmpty()) return null
        val session = storedSession ?: return null
        if (session.verifiedUserId.isBlank()) return null
        if (SupabaseEndpointValidator.validate(session.supabaseUrl, session.publishableKey) !is SupabaseEndpointValidator.EndpointValidationResult.Valid) {
            return null
        }
        val sessionClaims = parseUntrustedJwtClaims(session.accessToken) ?: return null
        if (sessionClaims.subject != session.verifiedUserId) return null

        val requiredUser = expectedParticipantUserId?.trim()?.takeIf { it.isNotEmpty() }
        if (requiredUser != null && requiredUser != session.verifiedUserId) {
            return null
        }

        if (activeRideCreds != null) {
            val rideTokenSub = parseUntrustedSubject(
                accessToken = activeRideCreds.accessToken,
                nowMs = nowMs,
                allowExpired = true
            ) ?: return null
            if (rideTokenSub != session.verifiedUserId) return null
            if (activeRideCreds.participantUserId != null && activeRideCreds.participantUserId != session.verifiedUserId) {
                return null
            }
            if (!SupabaseEndpointValidator.sameOrigin(activeRideCreds.supabaseUrl, session.supabaseUrl)) {
                return null
            }

            val useSessionToken = isTokenFreshnessAllowed(activeRideCreds.accessToken, session.accessToken, nowMs)
            val chosenAccess = if (useSessionToken) session.accessToken else activeRideCreds.accessToken
            val chosenRefresh = if (useSessionToken && session.refreshToken.isNotBlank()) {
                session.refreshToken
            } else {
                activeRideCreds.refreshToken.takeIf { it.isNotBlank() } ?: session.refreshToken
            }
            val chosenClaims = parseUntrustedJwtClaims(chosenAccess) ?: return null
            if (isExpired(chosenClaims, nowMs) && chosenRefresh.isBlank()) {
                return null
            }
            return activeRideCreds.copy(
                supabaseUrl = session.supabaseUrl,
                publishableKey = session.publishableKey,
                accessToken = chosenAccess,
                refreshToken = chosenRefresh,
                activeRideId = cleanedRideId,
                participantUserId = session.verifiedUserId
            )
        }

        val resolvedRefresh = session.refreshToken.trim()
        if (isExpired(sessionClaims, nowMs) && resolvedRefresh.isEmpty()) {
            return null
        }
        if (resolvedRefresh.isEmpty()) {
            // Even for a live session, refreshToken is required for GroupRideCredentials.
            return null
        }
        return NativeGroupRideCredentialStore.GroupRideCredentials(
            supabaseUrl = session.supabaseUrl,
            publishableKey = session.publishableKey,
            accessToken = session.accessToken,
            refreshToken = resolvedRefresh,
            activeRideId = cleanedRideId,
            participantUserId = session.verifiedUserId
        )
    }

    fun isTokenFreshnessAllowed(
        currentAccessToken: String?,
        incomingAccessToken: String,
        nowMs: Long = System.currentTimeMillis()
    ): Boolean {
        val incomingClaims = parseUntrustedJwtClaims(incomingAccessToken) ?: return false
        if (isExpired(incomingClaims, nowMs)) return false
        val currentClaims = parseUntrustedJwtClaims(currentAccessToken) ?: return true
        if (currentClaims.subject != incomingClaims.subject) return true
        if (currentClaims.expiresAtMs != null && incomingClaims.expiresAtMs != null) {
            if (incomingClaims.expiresAtMs < currentClaims.expiresAtMs) return false
            if (incomingClaims.expiresAtMs > currentClaims.expiresAtMs) return true
        }
        if (currentClaims.issuedAtMs != null && incomingClaims.issuedAtMs != null) {
            if (incomingClaims.issuedAtMs < currentClaims.issuedAtMs) return false
            if (incomingClaims.issuedAtMs > currentClaims.issuedAtMs) return true
        }
        return true
    }
}

internal object GroupRideCredentialStateMachine {
    enum class UpdateStatus {
        UPDATED,
        CLEARED_IDENTITY_CHANGED,
        IGNORED_STALE,
        IGNORED_NONE
    }

    data class UpdateResult(
        val status: UpdateStatus,
        val credentials: NativeGroupRideCredentialStore.GroupRideCredentials?
    )

    fun applyVerifiedAuthUpdate(
        current: NativeGroupRideCredentialStore.GroupRideCredentials?,
        verifiedSession: NativeGroupRideCredentialStore.VerifiedAuthSession,
        nowMs: Long = System.currentTimeMillis()
    ): UpdateResult {
        if (current == null || current.activeRideId.isBlank()) {
            return UpdateResult(UpdateStatus.IGNORED_NONE, null)
        }
        if (verifiedSession.verifiedUserId.isBlank() || verifiedSession.accessToken.isBlank()) {
            return UpdateResult(UpdateStatus.IGNORED_STALE, current)
        }
        return applyAuthUpdate(
            current = current,
            supabaseUrl = verifiedSession.supabaseUrl,
            publishableKey = verifiedSession.publishableKey,
            accessToken = verifiedSession.accessToken,
            refreshToken = verifiedSession.refreshToken.ifBlank { current.refreshToken },
            nowMs = nowMs
        )
    }

    fun applyAuthUpdate(
        current: NativeGroupRideCredentialStore.GroupRideCredentials?,
        supabaseUrl: String?,
        publishableKey: String?,
        accessToken: String,
        refreshToken: String,
        nowMs: Long = System.currentTimeMillis()
    ): UpdateResult {
        if (current == null || current.activeRideId.isBlank()) {
            return UpdateResult(UpdateStatus.IGNORED_NONE, null)
        }
        val nextAccess = accessToken.trim()
        val nextRefresh = refreshToken.trim()
        if (nextAccess.isBlank() || nextRefresh.isBlank()) {
            return UpdateResult(UpdateStatus.IGNORED_STALE, current)
        }
        val incomingSub = GroupRideIdentityVerifier.parseUntrustedSubject(
            accessToken = nextAccess,
            nowMs = nowMs,
            allowExpired = false
        ) ?: return UpdateResult(UpdateStatus.IGNORED_STALE, current)

        val currentTokenSub = GroupRideIdentityVerifier.parseUntrustedSubject(
            accessToken = current.accessToken,
            nowMs = nowMs,
            allowExpired = true
        )
        if (currentTokenSub == null ||
            (current.participantUserId != null && current.participantUserId != currentTokenSub) ||
            currentTokenSub != incomingSub
        ) {
            return UpdateResult(UpdateStatus.CLEARED_IDENTITY_CHANGED, null)
        }
        if (!GroupRideIdentityVerifier.isTokenFreshnessAllowed(current.accessToken, nextAccess, nowMs)) {
            return UpdateResult(UpdateStatus.IGNORED_STALE, current)
        }
        val updated = current.copy(
            supabaseUrl = supabaseUrl?.trim()?.takeIf { it.isNotBlank() } ?: current.supabaseUrl,
            publishableKey = publishableKey?.trim()?.takeIf { it.isNotBlank() } ?: current.publishableKey,
            accessToken = nextAccess,
            refreshToken = nextRefresh,
            participantUserId = incomingSub
        )
        return UpdateResult(UpdateStatus.UPDATED, updated)
    }
}

/**
 * Stores Supabase credentials + active Group Ride ID encrypted with an Android Keystore AES-GCM key
 * using synchronous `.commit()` so sticky process-death recovery and background ride-end checks can
 * verify remote ride status even while WebView is destroyed.
 *
 * Also stores an encrypted [VerifiedAuthSession] (wiped on sign-out) populated ONLY after backend
 * verification with Supabase Auth (`GET /auth/v1/user` or refresh flow), with zero fallback to
 * orphaned ride/live-share credential slots when signed out.
 */
internal object NativeGroupRideCredentialStore {
    private const val PREFS = "wayline_group_ride_secure"
    private const val ENTRY = "encrypted_payload"
    private const val AUTH_SESSION_ENTRY = "encrypted_auth_session"
    private const val KEY_ALIAS = "wayline_group_ride_credentials_v1"
    private const val TRANSFORMATION = "AES/GCM/NoPadding"
    private const val SEP = ":"

    data class GroupRideCredentials(
        val supabaseUrl: String,
        val publishableKey: String,
        val accessToken: String,
        val refreshToken: String,
        val activeRideId: String,
        val participantUserId: String? = null,
        val trackingSessionId: String? = null,
        val localRecordId: String? = null
    )

    data class VerifiedAuthSession(
        val supabaseUrl: String,
        val publishableKey: String,
        val verifiedUserId: String,
        val accessToken: String,
        val refreshToken: String = "",
        val verifiedAtMs: Long = 0L
    )

    @Synchronized
    fun saveAuthSession(
        context: Context,
        session: VerifiedAuthSession,
        nowMs: Long = System.currentTimeMillis()
    ): Boolean {
        val check = GroupRideIdentityVerifier.verifyStoredSession(session, nowMs = nowMs)
        if (check !is GroupRideIdentityVerifier.IdentityVerificationResult.Verified) {
            return false
        }
        val existing = loadAuthSession(context)
        if (existing != null &&
            existing.verifiedUserId == session.verifiedUserId &&
            !GroupRideIdentityVerifier.isTokenFreshnessAllowed(existing.accessToken, session.accessToken, nowMs)
        ) {
            return false
        }
        val toStore = if (existing != null && existing.verifiedUserId == session.verifiedUserId && session.refreshToken.isBlank()) {
            session.copy(refreshToken = existing.refreshToken)
        } else {
            session
        }
        val plaintext = GroupRideCredentialCodec.encodeAuthSession(toStore)
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
        val encrypted = cipher.doFinal(plaintext.toByteArray(Charsets.UTF_8))
        val encoded = Base64.encodeToString(cipher.iv, Base64.NO_WRAP) +
            SEP +
            Base64.encodeToString(encrypted, Base64.NO_WRAP)
        context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .edit()
            .putString(AUTH_SESSION_ENTRY, encoded)
            .commit()
        return true
    }

    @Synchronized
    fun loadAuthSession(context: Context): VerifiedAuthSession? {
        val encoded = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .getString(AUTH_SESSION_ENTRY, null) ?: return null
        return runCatching {
            val splitIdx = encoded.indexOf(SEP)
            if (splitIdx <= 0) return null
            val iv = Base64.decode(encoded.substring(0, splitIdx), Base64.NO_WRAP)
            val encrypted = Base64.decode(encoded.substring(splitIdx + 1), Base64.NO_WRAP)
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(), GCMParameterSpec(128, iv))
            val plaintext = String(cipher.doFinal(encrypted), Charsets.UTF_8).trim()
            GroupRideCredentialCodec.decodeAuthSession(plaintext)
        }.getOrNull()
    }

    @Synchronized
    fun saveActiveRideAuth(
        context: Context,
        verifiedSession: VerifiedAuthSession,
        refreshToken: String,
        activeRideId: String,
        trackingSessionId: String? = null,
        localRecordId: String? = null,
        nowMs: Long = System.currentTimeMillis()
    ): Boolean {
        val sessionCheck = GroupRideIdentityVerifier.verifyStoredSession(verifiedSession, nowMs = nowMs)
        if (sessionCheck !is GroupRideIdentityVerifier.IdentityVerificationResult.Verified) {
            return false
        }
        val resolvedRefresh = refreshToken.trim().ifBlank { verifiedSession.refreshToken.trim() }
        val cleaned = GroupRideCredentials(
            supabaseUrl = verifiedSession.supabaseUrl.trim(),
            publishableKey = verifiedSession.publishableKey.trim(),
            accessToken = verifiedSession.accessToken.trim(),
            refreshToken = resolvedRefresh,
            activeRideId = activeRideId.trim(),
            participantUserId = verifiedSession.verifiedUserId,
            trackingSessionId = trackingSessionId?.trim()?.takeIf { it.isNotEmpty() },
            localRecordId = localRecordId?.trim()?.takeIf { it.isNotEmpty() }
        )
        if (cleaned.supabaseUrl.isBlank() ||
            cleaned.publishableKey.isBlank() ||
            cleaned.accessToken.isBlank() ||
            cleaned.refreshToken.isBlank() ||
            cleaned.activeRideId.isBlank()
        ) {
            return false
        }
        val plaintext = GroupRideCredentialCodec.encode(cleaned)
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
        val encrypted = cipher.doFinal(plaintext.toByteArray(Charsets.UTF_8))
        val encoded = Base64.encodeToString(cipher.iv, Base64.NO_WRAP) +
            SEP +
            Base64.encodeToString(encrypted, Base64.NO_WRAP)
        context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .edit()
            .putString(ENTRY, encoded)
            .commit()
        saveAuthSession(context, verifiedSession.copy(refreshToken = resolvedRefresh), nowMs = nowMs)
        return true
    }

    @Synchronized
    fun load(context: Context): GroupRideCredentials? {
        val encoded = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .getString(ENTRY, null) ?: return null
        return runCatching {
            val splitIdx = encoded.indexOf(SEP)
            if (splitIdx <= 0) return null
            val iv = Base64.decode(encoded.substring(0, splitIdx), Base64.NO_WRAP)
            val encrypted = Base64.decode(encoded.substring(splitIdx + 1), Base64.NO_WRAP)
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(), GCMParameterSpec(128, iv))
            val plaintext = String(cipher.doFinal(encrypted), Charsets.UTF_8)
            GroupRideCredentialCodec.decode(plaintext)
        }.getOrNull()
    }

    @Synchronized
    fun resolveAuthenticatedUserId(
        context: Context,
        nowMs: Long = System.currentTimeMillis()
    ): String? {
        return GroupRideIdentityVerifier.resolveStoredAuthenticatedUserId(
            storedSession = loadAuthSession(context),
            nowMs = nowMs
        )
    }

    @Synchronized
    fun resolveRecoverableUserId(
        context: Context,
        nowMs: Long = System.currentTimeMillis()
    ): String? {
        return GroupRideIdentityVerifier.resolveRecoverableAuthenticatedUserId(
            storedSession = loadAuthSession(context),
            activeRideCreds = load(context),
            nowMs = nowMs
        )
    }

    @Synchronized
    fun resolveForRide(
        context: Context,
        rideId: String,
        expectedParticipantUserId: String? = null,
        nowMs: Long = System.currentTimeMillis()
    ): GroupRideCredentials? {
        return GroupRideIdentityVerifier.resolveCredentialsForRide(
            rideId = rideId,
            expectedParticipantUserId = expectedParticipantUserId,
            storedSession = loadAuthSession(context),
            activeRideCreds = load(context),
            nowMs = nowMs
        )
    }

    @Synchronized
    fun syncVerifiedAuthSession(
        context: Context,
        verifiedSession: VerifiedAuthSession,
        nowMs: Long = System.currentTimeMillis()
    ): GroupRideCredentialStateMachine.UpdateResult {
        val check = GroupRideIdentityVerifier.verifyStoredSession(verifiedSession, nowMs = nowMs)
        if (check !is GroupRideIdentityVerifier.IdentityVerificationResult.Verified) {
            return GroupRideCredentialStateMachine.UpdateResult(
                GroupRideCredentialStateMachine.UpdateStatus.IGNORED_STALE,
                load(context)
            )
        }
        val current = load(context)
        val priorAuthSession = loadAuthSession(context)
        val result = GroupRideCredentialStateMachine.applyVerifiedAuthUpdate(
            current = current,
            verifiedSession = verifiedSession,
            nowMs = nowMs
        )
        when (result.status) {
            GroupRideCredentialStateMachine.UpdateStatus.UPDATED -> {
                result.credentials?.let {
                    saveActiveRideAuth(
                        context = context,
                        verifiedSession = verifiedSession,
                        refreshToken = it.refreshToken,
                        activeRideId = it.activeRideId,
                        trackingSessionId = it.trackingSessionId,
                        localRecordId = it.localRecordId,
                        nowMs = nowMs
                    )
                }
            }
            GroupRideCredentialStateMachine.UpdateStatus.CLEARED_IDENTITY_CHANGED -> {
                clearActiveRideCredentialsOnly(context)
                saveAuthSession(context, verifiedSession, nowMs = nowMs)
            }
            GroupRideCredentialStateMachine.UpdateStatus.IGNORED_STALE -> Unit
            GroupRideCredentialStateMachine.UpdateStatus.IGNORED_NONE -> {
                saveAuthSession(context, verifiedSession, nowMs = nowMs)
                if (priorAuthSession != null && priorAuthSession.verifiedUserId != verifiedSession.verifiedUserId) {
                    return GroupRideCredentialStateMachine.UpdateResult(
                        GroupRideCredentialStateMachine.UpdateStatus.CLEARED_IDENTITY_CHANGED,
                        null
                    )
                }
            }
        }
        return result
    }

    @Synchronized
    fun clearRide(context: Context, rideId: String?, expectedParticipantUserId: String? = null) {
        val cleaned = rideId?.trim()
        val expectedUser = expectedParticipantUserId?.trim()?.takeIf { it.isNotEmpty() }
        if (cleaned != null || expectedUser != null) {
            val current = load(context) ?: return
            if (cleaned != null && current.activeRideId != cleaned) {
                return
            }
            val tokenSub = GroupRideIdentityVerifier.parseUntrustedSubject(
                current.accessToken,
                allowExpired = true
            )
            if (expectedUser != null && current.participantUserId != null && current.participantUserId != expectedUser) {
                return
            }
            if (expectedUser != null && tokenSub != null && tokenSub != expectedUser) {
                return
            }
        }
        clearActiveRideCredentialsOnly(context)
    }

    @Synchronized
    private fun clearActiveRideCredentialsOnly(context: Context) {
        context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .edit()
            .remove(ENTRY)
            .commit()
    }

    @Synchronized
    fun clearAll(context: Context) {
        context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .edit()
            .remove(ENTRY)
            .remove(AUTH_SESSION_ENTRY)
            .commit()
    }

    private fun getOrCreateKey(): SecretKey {
        val keyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (keyStore.getKey(KEY_ALIAS, null) as? SecretKey)?.let { return it }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        generator.init(
            KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setRandomizedEncryptionRequired(true)
                .build()
        )
        return generator.generateKey()
    }
}
