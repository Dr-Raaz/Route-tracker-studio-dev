package com.wayline.gps.tracking.service

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Pure JVM JSON codec and identity-isolation state machine for Group Ride verification credentials.
 */
internal object GroupRideCredentialCodec {
    fun encode(credentials: NativeGroupRideCredentialStore.GroupRideCredentials): String {
        val sb = StringBuilder()
        sb.append('{')
        sb.append("\"url\":").append(quoteString(credentials.supabaseUrl)).append(',')
        sb.append("\"key\":").append(quoteString(credentials.publishableKey)).append(',')
        sb.append("\"access\":").append(quoteString(credentials.accessToken)).append(',')
        sb.append("\"refresh\":").append(quoteString(credentials.refreshToken)).append(',')
        sb.append("\"activeRideId\":").append(quoteString(credentials.activeRideId))
        credentials.participantUserId?.takeIf { it.isNotBlank() }?.let {
            sb.append(",\"participantUserId\":").append(quoteString(it))
        }
        credentials.trackingSessionId?.takeIf { it.isNotBlank() }?.let {
            sb.append(",\"trackingSessionId\":").append(quoteString(it))
        }
        credentials.localRecordId?.takeIf { it.isNotBlank() }?.let {
            sb.append(",\"localRecordId\":").append(quoteString(it))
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

    private fun quoteString(value: String): String {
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

internal object GroupRideIdentityVerifier {

    sealed class IdentityVerificationResult {
        data class Verified(
            val subject: String,
            val accessToken: String
        ) : IdentityVerificationResult()

        data class Rejected(val reason: String) : IdentityVerificationResult()
    }

    fun extractVerifiedClaims(accessToken: String?): LiveLocationSampleValidator.JwtClaims? {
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

    fun extractVerifiedSubject(
        accessToken: String?,
        nowMs: Long = System.currentTimeMillis(),
        allowExpired: Boolean = false
    ): String? {
        val claims = extractVerifiedClaims(accessToken) ?: return null
        if (!allowExpired && isExpired(claims, nowMs)) return null
        return claims.subject
    }

    fun verifyCallerIdentity(
        explicitAccessTokenProvided: Boolean,
        explicitAccessToken: String?,
        storedAccessToken: String?,
        requestedParticipantUserId: String?,
        nowMs: Long = System.currentTimeMillis()
    ): IdentityVerificationResult {
        val candidateToken = if (explicitAccessTokenProvided) {
            explicitAccessToken?.trim().orEmpty()
        } else {
            storedAccessToken?.trim().orEmpty()
        }
        if (candidateToken.isEmpty()) {
            return IdentityVerificationResult.Rejected("Authenticated access token is required.")
        }
        val claims = extractVerifiedClaims(candidateToken)
            ?: return IdentityVerificationResult.Rejected("Access token is malformed or missing a valid subject claim.")
        if (isExpired(claims, nowMs)) {
            return IdentityVerificationResult.Rejected("Access token is expired.")
        }
        val verifiedSubject = claims.subject
            ?: return IdentityVerificationResult.Rejected("Access token is missing a valid subject claim.")
        val requestedUser = requestedParticipantUserId?.trim()?.takeIf { it.isNotEmpty() }
        if (requestedUser != null && requestedUser != verifiedSubject) {
            return IdentityVerificationResult.Rejected("Requested participant identity does not match the signed-in account.")
        }
        return IdentityVerificationResult.Verified(
            subject = verifiedSubject,
            accessToken = candidateToken
        )
    }

    fun resolveStoredAccessToken(
        authSessionAccessToken: String?,
        liveShareAccessToken: String?,
        activeRideCreds: NativeGroupRideCredentialStore.GroupRideCredentials?,
        nowMs: Long = System.currentTimeMillis()
    ): String? {
        if (authSessionAccessToken != null) {
            return authSessionAccessToken.takeIf {
                extractVerifiedSubject(it, nowMs = nowMs, allowExpired = false) != null
            }
        }
        if (liveShareAccessToken != null) {
            return liveShareAccessToken.takeIf {
                extractVerifiedSubject(it, nowMs = nowMs, allowExpired = false) != null
            }
        }
        if (activeRideCreds != null) {
            val tokenSub = extractVerifiedSubject(
                activeRideCreds.accessToken,
                nowMs = nowMs,
                allowExpired = false
            ) ?: return null
            if (activeRideCreds.participantUserId != null && activeRideCreds.participantUserId != tokenSub) {
                return null
            }
            return activeRideCreds.accessToken
        }
        return null
    }

    fun resolveStoredAuthenticatedUserId(
        authSessionAccessToken: String?,
        liveShareAccessToken: String?,
        activeRideCreds: NativeGroupRideCredentialStore.GroupRideCredentials?,
        nowMs: Long = System.currentTimeMillis()
    ): String? {
        val token = resolveStoredAccessToken(
            authSessionAccessToken = authSessionAccessToken,
            liveShareAccessToken = liveShareAccessToken,
            activeRideCreds = activeRideCreds,
            nowMs = nowMs
        ) ?: return null
        return extractVerifiedSubject(token, nowMs = nowMs, allowExpired = false)
    }

    fun resolveCredentialsForRide(
        rideId: String,
        expectedParticipantUserId: String? = null,
        activeRideCreds: NativeGroupRideCredentialStore.GroupRideCredentials?,
        liveShareCreds: NativeLiveShareCredentialStore.Credentials?,
        nowMs: Long = System.currentTimeMillis()
    ): NativeGroupRideCredentialStore.GroupRideCredentials? {
        val cleanedRideId = rideId.trim()
        if (cleanedRideId.isEmpty()) return null
        val requiredUser = expectedParticipantUserId?.trim()?.takeIf { it.isNotEmpty() }

        if (activeRideCreds != null) {
            val tokenSub = extractVerifiedSubject(
                accessToken = activeRideCreds.accessToken,
                nowMs = nowMs,
                allowExpired = activeRideCreds.refreshToken.isNotBlank()
            ) ?: return null
            if (activeRideCreds.participantUserId != null && activeRideCreds.participantUserId != tokenSub) {
                return null
            }
            if (requiredUser != null && tokenSub != requiredUser) {
                return null
            }
            if (liveShareCreds != null) {
                val liveSub = extractVerifiedSubject(
                    accessToken = liveShareCreds.accessToken,
                    nowMs = nowMs,
                    allowExpired = true
                )
                if (liveSub != null && liveSub != tokenSub) {
                    return null
                }
            }
            return activeRideCreds.copy(
                activeRideId = cleanedRideId,
                participantUserId = tokenSub
            )
        }

        val live = liveShareCreds ?: return null
        val liveSub = extractVerifiedSubject(
            accessToken = live.accessToken,
            nowMs = nowMs,
            allowExpired = live.refreshToken.isNotBlank()
        ) ?: return null
        if (requiredUser != null && liveSub != requiredUser) {
            return null
        }
        return NativeGroupRideCredentialStore.GroupRideCredentials(
            supabaseUrl = live.supabaseUrl,
            publishableKey = live.publishableKey,
            accessToken = live.accessToken,
            refreshToken = live.refreshToken,
            activeRideId = cleanedRideId,
            participantUserId = liveSub
        )
    }

    fun isTokenFreshnessAllowed(
        currentAccessToken: String?,
        incomingAccessToken: String,
        nowMs: Long = System.currentTimeMillis()
    ): Boolean {
        val incomingClaims = extractVerifiedClaims(incomingAccessToken) ?: return false
        if (isExpired(incomingClaims, nowMs)) return false
        val currentClaims = extractVerifiedClaims(currentAccessToken) ?: return true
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
        val incomingSub = GroupRideIdentityVerifier.extractVerifiedSubject(
            accessToken = nextAccess,
            nowMs = nowMs,
            allowExpired = false
        ) ?: return UpdateResult(UpdateStatus.IGNORED_STALE, current)

        val currentTokenSub = GroupRideIdentityVerifier.extractVerifiedSubject(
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
 * Also stores a lightweight encrypted verified auth-session token (wiped on sign-out) so Group Ride
 * history queries continue to enforce verified JWT identity even when no ride or live share is active.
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

    @Synchronized
    fun saveAuthSession(
        context: Context,
        accessToken: String,
        nowMs: Long = System.currentTimeMillis()
    ): Boolean {
        val nextAccess = accessToken.trim()
        val incomingSub = GroupRideIdentityVerifier.extractVerifiedSubject(
            accessToken = nextAccess,
            nowMs = nowMs,
            allowExpired = false
        ) ?: return false
        val existingAccess = loadAuthSessionAccessToken(context)
        val existingSub = GroupRideIdentityVerifier.extractVerifiedSubject(
            accessToken = existingAccess,
            nowMs = nowMs,
            allowExpired = true
        )
        if (existingSub == incomingSub &&
            !GroupRideIdentityVerifier.isTokenFreshnessAllowed(existingAccess, nextAccess, nowMs)
        ) {
            return false
        }
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
        val encrypted = cipher.doFinal(nextAccess.toByteArray(Charsets.UTF_8))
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
    fun loadAuthSessionAccessToken(context: Context): String? {
        val encoded = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .getString(AUTH_SESSION_ENTRY, null) ?: return null
        return runCatching {
            val splitIdx = encoded.indexOf(SEP)
            if (splitIdx <= 0) return null
            val iv = Base64.decode(encoded.substring(0, splitIdx), Base64.NO_WRAP)
            val encrypted = Base64.decode(encoded.substring(splitIdx + 1), Base64.NO_WRAP)
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(), GCMParameterSpec(128, iv))
            String(cipher.doFinal(encrypted), Charsets.UTF_8).trim().takeIf { it.isNotEmpty() }
        }.getOrNull()
    }

    @Synchronized
    fun saveActiveRideAuth(
        context: Context,
        supabaseUrl: String,
        publishableKey: String,
        accessToken: String,
        refreshToken: String,
        activeRideId: String,
        participantUserId: String? = null,
        trackingSessionId: String? = null,
        localRecordId: String? = null,
        nowMs: Long = System.currentTimeMillis()
    ): Boolean {
        val cleanedAccess = accessToken.trim()
        val jwtSubject = GroupRideIdentityVerifier.extractVerifiedSubject(
            accessToken = cleanedAccess,
            nowMs = nowMs,
            allowExpired = false
        ) ?: return false
        val requestedUser = participantUserId?.trim()?.takeIf { it.isNotEmpty() }
        if (requestedUser != null && requestedUser != jwtSubject) {
            return false
        }
        val cleaned = GroupRideCredentials(
            supabaseUrl = supabaseUrl.trim(),
            publishableKey = publishableKey.trim(),
            accessToken = cleanedAccess,
            refreshToken = refreshToken.trim(),
            activeRideId = activeRideId.trim(),
            participantUserId = jwtSubject,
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
        saveAuthSession(context, cleaned.accessToken, nowMs = nowMs)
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
    fun resolveVerifiedAccessToken(
        context: Context,
        nowMs: Long = System.currentTimeMillis()
    ): String? {
        return GroupRideIdentityVerifier.resolveStoredAccessToken(
            authSessionAccessToken = loadAuthSessionAccessToken(context),
            liveShareAccessToken = NativeLiveShareCredentialStore.load(context)?.accessToken,
            activeRideCreds = load(context),
            nowMs = nowMs
        )
    }

    @Synchronized
    fun resolveAuthenticatedUserId(
        context: Context,
        nowMs: Long = System.currentTimeMillis()
    ): String? {
        return GroupRideIdentityVerifier.resolveStoredAuthenticatedUserId(
            authSessionAccessToken = loadAuthSessionAccessToken(context),
            liveShareAccessToken = NativeLiveShareCredentialStore.load(context)?.accessToken,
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
            activeRideCreds = load(context),
            liveShareCreds = NativeLiveShareCredentialStore.load(context),
            nowMs = nowMs
        )
    }

    @Synchronized
    fun syncAuthEnvelope(
        context: Context,
        supabaseUrl: String?,
        publishableKey: String?,
        accessToken: String,
        refreshToken: String,
        nowMs: Long = System.currentTimeMillis()
    ): GroupRideCredentialStateMachine.UpdateResult {
        val incomingSub = GroupRideIdentityVerifier.extractVerifiedSubject(
            accessToken = accessToken,
            nowMs = nowMs,
            allowExpired = false
        )
        if (incomingSub == null) {
            return GroupRideCredentialStateMachine.UpdateResult(
                GroupRideCredentialStateMachine.UpdateStatus.IGNORED_STALE,
                load(context)
            )
        }
        val current = load(context)
        val priorAuthSessionSub = GroupRideIdentityVerifier.extractVerifiedSubject(
            accessToken = loadAuthSessionAccessToken(context),
            nowMs = nowMs,
            allowExpired = true
        )
        val result = GroupRideCredentialStateMachine.applyAuthUpdate(
            current = current,
            supabaseUrl = supabaseUrl,
            publishableKey = publishableKey,
            accessToken = accessToken,
            refreshToken = refreshToken,
            nowMs = nowMs
        )
        when (result.status) {
            GroupRideCredentialStateMachine.UpdateStatus.UPDATED -> {
                result.credentials?.let {
                    saveActiveRideAuth(
                        context = context,
                        supabaseUrl = it.supabaseUrl,
                        publishableKey = it.publishableKey,
                        accessToken = it.accessToken,
                        refreshToken = it.refreshToken,
                        activeRideId = it.activeRideId,
                        participantUserId = it.participantUserId,
                        trackingSessionId = it.trackingSessionId,
                        localRecordId = it.localRecordId,
                        nowMs = nowMs
                    )
                }
            }
            GroupRideCredentialStateMachine.UpdateStatus.CLEARED_IDENTITY_CHANGED -> {
                clearActiveRideCredentialsOnly(context)
                saveAuthSession(context, accessToken, nowMs = nowMs)
            }
            GroupRideCredentialStateMachine.UpdateStatus.IGNORED_STALE -> Unit
            GroupRideCredentialStateMachine.UpdateStatus.IGNORED_NONE -> {
                saveAuthSession(context, accessToken, nowMs = nowMs)
                if (priorAuthSessionSub != null && priorAuthSessionSub != incomingSub) {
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
            val tokenSub = GroupRideIdentityVerifier.extractVerifiedSubject(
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
