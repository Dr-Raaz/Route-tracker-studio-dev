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
            if (url.isBlank() || key.isBlank() || access.isBlank() || refresh.isBlank() || activeRideId.isBlank()) {
                return null
            }
            NativeGroupRideCredentialStore.GroupRideCredentials(
                supabaseUrl = url,
                publishableKey = key,
                accessToken = access,
                refreshToken = refresh,
                activeRideId = activeRideId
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
        refreshToken: String
    ): UpdateResult {
        if (current == null || current.activeRideId.isBlank()) {
            return UpdateResult(UpdateStatus.IGNORED_NONE, null)
        }
        val nextAccess = accessToken.trim()
        val nextRefresh = refreshToken.trim()
        if (nextAccess.isBlank() || nextRefresh.isBlank()) {
            return UpdateResult(UpdateStatus.IGNORED_STALE, current)
        }
        return when (LiveLocationSampleValidator.evaluateTokenUpdate(current.accessToken, nextAccess)) {
            LiveLocationSampleValidator.TokenUpdateDecision.REJECT_STALE_OR_INVALID ->
                UpdateResult(UpdateStatus.IGNORED_STALE, current)
            LiveLocationSampleValidator.TokenUpdateDecision.ACCEPT_IDENTITY_CHANGED ->
                UpdateResult(UpdateStatus.CLEARED_IDENTITY_CHANGED, null)
            LiveLocationSampleValidator.TokenUpdateDecision.ACCEPT_SAME_IDENTITY -> {
                val updated = current.copy(
                    supabaseUrl = supabaseUrl?.trim()?.takeIf { it.isNotBlank() } ?: current.supabaseUrl,
                    publishableKey = publishableKey?.trim()?.takeIf { it.isNotBlank() } ?: current.publishableKey,
                    accessToken = nextAccess,
                    refreshToken = nextRefresh
                )
                UpdateResult(UpdateStatus.UPDATED, updated)
            }
        }
    }
}

/**
 * Stores Supabase credentials + active Group Ride ID encrypted with an Android Keystore AES-GCM key
 * using synchronous `.commit()` so sticky process-death recovery and background ride-end checks can
 * verify remote ride status even while WebView is destroyed.
 */
internal object NativeGroupRideCredentialStore {
    private const val PREFS = "wayline_group_ride_secure"
    private const val ENTRY = "encrypted_payload"
    private const val KEY_ALIAS = "wayline_group_ride_credentials_v1"
    private const val TRANSFORMATION = "AES/GCM/NoPadding"
    private const val SEP = ":"

    data class GroupRideCredentials(
        val supabaseUrl: String,
        val publishableKey: String,
        val accessToken: String,
        val refreshToken: String,
        val activeRideId: String
    )

    @Synchronized
    fun saveActiveRideAuth(
        context: Context,
        supabaseUrl: String,
        publishableKey: String,
        accessToken: String,
        refreshToken: String,
        activeRideId: String
    ) {
        val cleaned = GroupRideCredentials(
            supabaseUrl = supabaseUrl.trim(),
            publishableKey = publishableKey.trim(),
            accessToken = accessToken.trim(),
            refreshToken = refreshToken.trim(),
            activeRideId = activeRideId.trim()
        )
        if (cleaned.supabaseUrl.isBlank() ||
            cleaned.publishableKey.isBlank() ||
            cleaned.accessToken.isBlank() ||
            cleaned.refreshToken.isBlank() ||
            cleaned.activeRideId.isBlank()
        ) {
            return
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
    fun resolveForRide(context: Context, rideId: String): GroupRideCredentials? {
        val cleanedRideId = rideId.trim()
        if (cleanedRideId.isEmpty()) return null
        val groupCreds = load(context)
        if (groupCreds != null) {
            return groupCreds.copy(activeRideId = cleanedRideId)
        }
        val liveShareCreds = NativeLiveShareCredentialStore.load(context) ?: return null
        return GroupRideCredentials(
            supabaseUrl = liveShareCreds.supabaseUrl,
            publishableKey = liveShareCreds.publishableKey,
            accessToken = liveShareCreds.accessToken,
            refreshToken = liveShareCreds.refreshToken,
            activeRideId = cleanedRideId
        )
    }

    @Synchronized
    fun syncAuthEnvelope(
        context: Context,
        supabaseUrl: String?,
        publishableKey: String?,
        accessToken: String,
        refreshToken: String
    ): GroupRideCredentialStateMachine.UpdateResult {
        val current = load(context)
        val result = GroupRideCredentialStateMachine.applyAuthUpdate(
            current = current,
            supabaseUrl = supabaseUrl,
            publishableKey = publishableKey,
            accessToken = accessToken,
            refreshToken = refreshToken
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
                        activeRideId = it.activeRideId
                    )
                }
            }
            GroupRideCredentialStateMachine.UpdateStatus.CLEARED_IDENTITY_CHANGED -> clearAll(context)
            GroupRideCredentialStateMachine.UpdateStatus.IGNORED_STALE,
            GroupRideCredentialStateMachine.UpdateStatus.IGNORED_NONE -> Unit
        }
        return result
    }

    @Synchronized
    fun clearRide(context: Context, rideId: String?) {
        val cleaned = rideId?.trim()
        if (cleaned != null) {
            val current = load(context)
            if (current != null && current.activeRideId != cleaned) {
                return
            }
        }
        clearAll(context)
    }

    @Synchronized
    fun clearAll(context: Context) {
        context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .edit()
            .remove(ENTRY)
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
