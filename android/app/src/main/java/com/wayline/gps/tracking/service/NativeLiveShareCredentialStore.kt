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
 * Pure JVM JSON codec for [NativeLiveShareCredentialStore.Credentials], keeping credential
 * serialization & backward-compatible migrations testable without Android framework stubs.
 */
internal object LiveShareCredentialCodec {
    fun encode(credentials: NativeLiveShareCredentialStore.Credentials): String {
        val sb = StringBuilder()
        sb.append('{')
        sb.append("\"url\":").append(quoteString(credentials.supabaseUrl)).append(',')
        sb.append("\"key\":").append(quoteString(credentials.publishableKey)).append(',')
        sb.append("\"access\":").append(quoteString(credentials.accessToken)).append(',')
        sb.append("\"refresh\":").append(quoteString(credentials.refreshToken)).append(',')
        sb.append("\"sessions\":[")
        val cleaned = credentials.sessionIds.map(String::trim).filter(String::isNotEmpty)
        cleaned.forEachIndexed { index, id ->
            if (index > 0) sb.append(',')
            sb.append(quoteString(id))
        }
        sb.append("],")
        sb.append("\"familyEnabled\":").append(if (credentials.familyEnabled) "true" else "false")
        sb.append('}')
        return sb.toString()
    }

    fun decode(rawJson: String): NativeLiveShareCredentialStore.Credentials? {
        return runCatching {
            val map = parseObject(rawJson) ?: return null
            val url = (map["url"] as? String)?.trim().orEmpty()
            val key = (map["key"] as? String)?.trim().orEmpty()
            val access = (map["access"] as? String)?.trim().orEmpty()
            val refresh = (map["refresh"] as? String)?.trim().orEmpty()
            if (url.isBlank() || key.isBlank() || access.isBlank() || refresh.isBlank()) {
                return null
            }
            @Suppress("UNCHECKED_CAST")
            val rawSessions = (map["sessions"] as? List<Any?>).orEmpty()
            val sessionIds = rawSessions.mapNotNull { (it as? String)?.trim()?.takeIf(String::isNotEmpty) }.toSet()
            val familyEnabled = (map["familyEnabled"] as? Boolean) ?: false
            if (sessionIds.isEmpty() && !familyEnabled) {
                return null
            }
            NativeLiveShareCredentialStore.Credentials(
                supabaseUrl = url,
                publishableKey = key,
                accessToken = access,
                refreshToken = refresh,
                sessionIds = sessionIds,
                familyEnabled = familyEnabled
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

    private class Cursor(val text: String) {
        var pos = 0

        fun skipWs() {
            while (pos < text.length && text[pos].isWhitespace()) pos++
        }

        fun peek(): Char? = if (pos < text.length) text[pos] else null

        fun consume(expected: Char): Boolean {
            skipWs()
            if (pos < text.length && text[pos] == expected) {
                pos++
                return true
            }
            return false
        }

        fun readString(): String {
            skipWs()
            require(pos < text.length && text[pos] == '"') { "Expected string" }
            pos++
            val sb = StringBuilder()
            while (pos < text.length) {
                val ch = text[pos++]
                if (ch == '"') return sb.toString()
                if (ch == '\\') {
                    require(pos < text.length) { "Unterminated escape" }
                    when (val esc = text[pos++]) {
                        '"' -> sb.append('"')
                        '\\' -> sb.append('\\')
                        '/' -> sb.append('/')
                        'n' -> sb.append('\n')
                        'r' -> sb.append('\r')
                        't' -> sb.append('\t')
                        'b' -> sb.append('\b')
                        'f' -> sb.append('\u000c')
                        'u' -> {
                            require(pos + 4 <= text.length) { "Invalid unicode escape" }
                            val hex = text.substring(pos, pos + 4)
                            pos += 4
                            sb.append(hex.toInt(16).toChar())
                        }
                        else -> sb.append(esc)
                    }
                } else {
                    sb.append(ch)
                }
            }
            error("Unterminated string")
        }

        fun readValue(): Any? {
            skipWs()
            return when (val ch = peek()) {
                '"' -> readString()
                '{' -> readObject()
                '[' -> readArray()
                't' -> {
                    require(text.startsWith("true", pos))
                    pos += 4
                    true
                }
                'f' -> {
                    require(text.startsWith("false", pos))
                    pos += 5
                    false
                }
                'n' -> {
                    require(text.startsWith("null", pos))
                    pos += 4
                    null
                }
                else -> {
                    if (ch != null && (ch == '-' || ch.isDigit())) {
                        val start = pos
                        while (pos < text.length && text[pos] !in charArrayOf(',', '}', ']', ' ', '\t', '\n', '\r')) {
                            pos++
                        }
                        text.substring(start, pos).toLongOrNull() ?: text.substring(start, pos).toDouble()
                    } else {
                        error("Unexpected JSON token at $pos")
                    }
                }
            }
        }

        fun readArray(): List<Any?> {
            require(consume('['))
            val list = ArrayList<Any?>()
            skipWs()
            if (peek() == ']') {
                pos++
                return list
            }
            while (true) {
                list.add(readValue())
                skipWs()
                if (consume(']')) break
                require(consume(','))
            }
            return list
        }

        fun readObject(): Map<String, Any?> {
            require(consume('{'))
            val map = LinkedHashMap<String, Any?>()
            skipWs()
            if (peek() == '}') {
                pos++
                return map
            }
            while (true) {
                val key = readString()
                require(consume(':'))
                map[key] = readValue()
                skipWs()
                if (consume('}')) break
                require(consume(','))
            }
            return map
        }
    }

    internal fun parseJsonObject(rawJson: String): Map<String, Any?>? {
        return runCatching {
            val cursor = Cursor(rawJson.trim())
            cursor.readObject()
        }.getOrNull()
    }

    private fun parseObject(rawJson: String): Map<String, Any?>? = parseJsonObject(rawJson)
}

/**
 * Pure JVM state-transition logic for credential & target isolation across token refreshes,
 * stale delayed callbacks, and account switches.
 */
internal object LiveShareCredentialStateMachine {

    enum class AuthEnvelopeUpdateStatus {
        UPDATED,
        CLEARED_IDENTITY_CHANGED,
        IGNORED_STALE_TOKEN,
        IGNORED_NO_TARGETS
    }

    data class AuthEnvelopeTransitionResult(
        val status: AuthEnvelopeUpdateStatus,
        val nextCredentials: NativeLiveShareCredentialStore.Credentials?
    )

    fun applyChatSharing(
        current: NativeLiveShareCredentialStore.Credentials?,
        supabaseUrl: String,
        publishableKey: String,
        accessToken: String,
        refreshToken: String,
        sessionIds: Set<String>
    ): NativeLiveShareCredentialStore.Credentials {
        val decision = current?.let {
            LiveLocationSampleValidator.evaluateTokenUpdate(it.accessToken, accessToken)
        } ?: LiveLocationSampleValidator.TokenUpdateDecision.ACCEPT_SAME_IDENTITY

        val sameUser = decision != LiveLocationSampleValidator.TokenUpdateDecision.ACCEPT_IDENTITY_CHANGED
        val useIncomingTokens = current == null ||
            decision != LiveLocationSampleValidator.TokenUpdateDecision.REJECT_STALE_OR_INVALID
        val resolvedAccess = if (useIncomingTokens) accessToken else current!!.accessToken
        val resolvedRefresh = if (useIncomingTokens) refreshToken else current!!.refreshToken
        // Never retain a previous user's Family authorization when identity changes.
        val preservedFamilyEnabled = if (sameUser) (current?.familyEnabled ?: false) else false

        return NativeLiveShareCredentialStore.Credentials(
            supabaseUrl = supabaseUrl.trim(),
            publishableKey = publishableKey.trim(),
            accessToken = resolvedAccess.trim(),
            refreshToken = resolvedRefresh.trim(),
            sessionIds = sessionIds.map(String::trim).filter(String::isNotEmpty).toSet(),
            familyEnabled = preservedFamilyEnabled
        )
    }

    fun applyFamilySharing(
        current: NativeLiveShareCredentialStore.Credentials?,
        supabaseUrl: String,
        publishableKey: String,
        accessToken: String,
        refreshToken: String
    ): NativeLiveShareCredentialStore.Credentials {
        val decision = current?.let {
            LiveLocationSampleValidator.evaluateTokenUpdate(it.accessToken, accessToken)
        } ?: LiveLocationSampleValidator.TokenUpdateDecision.ACCEPT_SAME_IDENTITY

        val sameUser = decision != LiveLocationSampleValidator.TokenUpdateDecision.ACCEPT_IDENTITY_CHANGED
        val useIncomingTokens = current == null ||
            decision != LiveLocationSampleValidator.TokenUpdateDecision.REJECT_STALE_OR_INVALID
        val resolvedAccess = if (useIncomingTokens) accessToken else current!!.accessToken
        val resolvedRefresh = if (useIncomingTokens) refreshToken else current!!.refreshToken
        // Never retain a previous user's Chat sessions when identity changes.
        val preservedSessions = if (sameUser) (current?.sessionIds ?: emptySet()) else emptySet()

        return NativeLiveShareCredentialStore.Credentials(
            supabaseUrl = supabaseUrl.trim(),
            publishableKey = publishableKey.trim(),
            accessToken = resolvedAccess.trim(),
            refreshToken = resolvedRefresh.trim(),
            sessionIds = preservedSessions,
            familyEnabled = true
        )
    }

    fun applyTokenRotation(
        current: NativeLiveShareCredentialStore.Credentials?,
        accessToken: String,
        refreshToken: String
    ): NativeLiveShareCredentialStore.Credentials? {
        if (current == null || !current.hasAnyTarget) return null
        val decision = LiveLocationSampleValidator.evaluateTokenUpdate(current.accessToken, accessToken)
        if (decision != LiveLocationSampleValidator.TokenUpdateDecision.ACCEPT_SAME_IDENTITY) {
            return current
        }
        val nextAccess = accessToken.trim()
        val nextRefresh = refreshToken.trim()
        if (nextAccess.isBlank() || nextRefresh.isBlank()) return current
        return current.copy(accessToken = nextAccess, refreshToken = nextRefresh)
    }

    fun applyAuthEnvelopeUpdate(
        current: NativeLiveShareCredentialStore.Credentials?,
        supabaseUrl: String?,
        publishableKey: String?,
        accessToken: String,
        refreshToken: String
    ): AuthEnvelopeTransitionResult {
        if (current == null || !current.hasAnyTarget) {
            return AuthEnvelopeTransitionResult(
                status = AuthEnvelopeUpdateStatus.IGNORED_NO_TARGETS,
                nextCredentials = null
            )
        }
        val nextAccess = accessToken.trim()
        val nextRefresh = refreshToken.trim()
        if (nextAccess.isBlank() || nextRefresh.isBlank()) {
            return AuthEnvelopeTransitionResult(
                status = AuthEnvelopeUpdateStatus.IGNORED_STALE_TOKEN,
                nextCredentials = current
            )
        }

        return when (LiveLocationSampleValidator.evaluateTokenUpdate(current.accessToken, nextAccess)) {
            LiveLocationSampleValidator.TokenUpdateDecision.REJECT_STALE_OR_INVALID -> {
                AuthEnvelopeTransitionResult(
                    status = AuthEnvelopeUpdateStatus.IGNORED_STALE_TOKEN,
                    nextCredentials = current
                )
            }
            LiveLocationSampleValidator.TokenUpdateDecision.ACCEPT_IDENTITY_CHANGED -> {
                // Account switch without an active sharing target for the new user:
                // purge all previous-user targets so the new user must opt in explicitly.
                AuthEnvelopeTransitionResult(
                    status = AuthEnvelopeUpdateStatus.CLEARED_IDENTITY_CHANGED,
                    nextCredentials = null
                )
            }
            LiveLocationSampleValidator.TokenUpdateDecision.ACCEPT_SAME_IDENTITY -> {
                val updated = current.copy(
                    supabaseUrl = supabaseUrl?.trim()?.takeIf { it.isNotBlank() } ?: current.supabaseUrl,
                    publishableKey = publishableKey?.trim()?.takeIf { it.isNotBlank() } ?: current.publishableKey,
                    accessToken = nextAccess,
                    refreshToken = nextRefresh
                )
                AuthEnvelopeTransitionResult(
                    status = AuthEnvelopeUpdateStatus.UPDATED,
                    nextCredentials = updated
                )
            }
        }
    }
}

/**
 * Stores live-sharing credentials encrypted with an Android Keystore AES-GCM key.
 * All writes use synchronous `.commit()` so credentials survive immediate service kill/restart,
 * and Chat vs Family sharing flags can be updated or cleared independently without clobbering each other
 * for the same user while isolating across identity changes.
 */
internal object NativeLiveShareCredentialStore {
    private const val PREFS = "wayline_live_share_secure"
    private const val ENTRY = "encrypted_payload"
    private const val KEY_ALIAS = "wayline_live_share_credentials_v1"
    private const val TRANSFORMATION = "AES/GCM/NoPadding"
    private const val SEP = ":"

    data class Credentials(
        val supabaseUrl: String,
        val publishableKey: String,
        val accessToken: String,
        val refreshToken: String,
        val sessionIds: Set<String> = emptySet(),
        val familyEnabled: Boolean = false
    ) {
        val hasAnyTarget: Boolean
            get() = sessionIds.isNotEmpty() || familyEnabled
    }

    @Synchronized
    fun save(context: Context, credentials: Credentials) {
        val cleaned = credentials.copy(
            supabaseUrl = credentials.supabaseUrl.trim(),
            publishableKey = credentials.publishableKey.trim(),
            accessToken = credentials.accessToken.trim(),
            refreshToken = credentials.refreshToken.trim(),
            sessionIds = credentials.sessionIds.map(String::trim).filter(String::isNotEmpty).toSet()
        )
        if (!cleaned.hasAnyTarget ||
            cleaned.supabaseUrl.isBlank() ||
            cleaned.publishableKey.isBlank() ||
            cleaned.accessToken.isBlank() ||
            cleaned.refreshToken.isBlank()
        ) {
            clearAll(context)
            return
        }
        val plaintext = LiveShareCredentialCodec.encode(cleaned)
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
    fun load(context: Context): Credentials? {
        val encoded = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .getString(ENTRY, null) ?: return null
        return runCatching {
            val (iv, encrypted) = if (encoded.startsWith("{")) {
                // Backward-compatible wrapper from earlier JSON envelope
                val wrapper = org.json.JSONObject(encoded)
                Base64.decode(wrapper.getString("iv"), Base64.NO_WRAP) to
                    Base64.decode(wrapper.getString("data"), Base64.NO_WRAP)
            } else {
                val splitIdx = encoded.indexOf(SEP)
                if (splitIdx <= 0) return null
                Base64.decode(encoded.substring(0, splitIdx), Base64.NO_WRAP) to
                    Base64.decode(encoded.substring(splitIdx + 1), Base64.NO_WRAP)
            }
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(), GCMParameterSpec(128, iv))
            val plaintext = String(cipher.doFinal(encrypted), Charsets.UTF_8)
            LiveShareCredentialCodec.decode(plaintext)
        }.getOrNull()
    }

    @Synchronized
    fun saveChatSharing(
        context: Context,
        supabaseUrl: String,
        publishableKey: String,
        accessToken: String,
        refreshToken: String,
        sessionIds: Set<String>
    ): Credentials {
        val updated = LiveShareCredentialStateMachine.applyChatSharing(
            current = load(context),
            supabaseUrl = supabaseUrl,
            publishableKey = publishableKey,
            accessToken = accessToken,
            refreshToken = refreshToken,
            sessionIds = sessionIds
        )
        save(context, updated)
        return updated
    }

    @Synchronized
    fun removeChatSessionId(context: Context, sessionId: String): Credentials? {
        val cleanedId = sessionId.trim()
        if (cleanedId.isEmpty()) return load(context)
        val current = load(context) ?: return null
        val nextSessions = current.sessionIds.filterNot { it == cleanedId }.toSet()
        if (nextSessions.size == current.sessionIds.size) {
            return current.takeIf { it.hasAnyTarget }
        }
        val updated = current.copy(sessionIds = nextSessions)
        save(context, updated)
        return updated.takeIf { it.hasAnyTarget }
    }

    @Synchronized
    fun clearChatSharing(context: Context): Credentials? {
        val current = load(context) ?: return null
        val updated = current.copy(sessionIds = emptySet())
        save(context, updated)
        return updated.takeIf { it.hasAnyTarget }
    }

    @Synchronized
    fun saveFamilySharing(
        context: Context,
        supabaseUrl: String,
        publishableKey: String,
        accessToken: String,
        refreshToken: String
    ): Credentials {
        val updated = LiveShareCredentialStateMachine.applyFamilySharing(
            current = load(context),
            supabaseUrl = supabaseUrl,
            publishableKey = publishableKey,
            accessToken = accessToken,
            refreshToken = refreshToken
        )
        save(context, updated)
        return updated
    }

    @Synchronized
    fun clearFamilySharing(context: Context): Credentials? {
        val current = load(context) ?: return null
        val updated = current.copy(familyEnabled = false)
        save(context, updated)
        return updated.takeIf { it.hasAnyTarget }
    }

    @Synchronized
    fun loadAccessToken(context: Context): String? = load(context)?.accessToken

    @Synchronized
    fun updateSessionIds(context: Context, sessionIds: Set<String>) {
        val current = load(context) ?: return
        save(context, current.copy(sessionIds = sessionIds))
    }

    @Synchronized
    fun updateTokens(context: Context, accessToken: String, refreshToken: String) {
        val current = load(context) ?: return
        val next = LiveShareCredentialStateMachine.applyTokenRotation(current, accessToken, refreshToken)
            ?: run {
                clearAll(context)
                return
            }
        if (next !== current) {
            save(context, next)
        }
    }

    @Synchronized
    fun updateAuthEnvelopeResult(
        context: Context,
        supabaseUrl: String?,
        publishableKey: String?,
        accessToken: String,
        refreshToken: String
    ): LiveShareCredentialStateMachine.AuthEnvelopeTransitionResult {
        val current = load(context)
        val result = LiveShareCredentialStateMachine.applyAuthEnvelopeUpdate(
            current = current,
            supabaseUrl = supabaseUrl,
            publishableKey = publishableKey,
            accessToken = accessToken,
            refreshToken = refreshToken
        )
        when (result.status) {
            LiveShareCredentialStateMachine.AuthEnvelopeUpdateStatus.UPDATED -> {
                result.nextCredentials?.let { save(context, it) }
            }
            LiveShareCredentialStateMachine.AuthEnvelopeUpdateStatus.CLEARED_IDENTITY_CHANGED -> {
                clearAll(context)
            }
            LiveShareCredentialStateMachine.AuthEnvelopeUpdateStatus.IGNORED_NO_TARGETS -> {
                if (current != null && !current.hasAnyTarget) {
                    clearAll(context)
                }
            }
            LiveShareCredentialStateMachine.AuthEnvelopeUpdateStatus.IGNORED_STALE_TOKEN -> Unit
        }
        return result
    }

    @Synchronized
    fun updateAuthEnvelope(
        context: Context,
        supabaseUrl: String?,
        publishableKey: String?,
        accessToken: String,
        refreshToken: String
    ): Credentials? {
        val result = updateAuthEnvelopeResult(
            context = context,
            supabaseUrl = supabaseUrl,
            publishableKey = publishableKey,
            accessToken = accessToken,
            refreshToken = refreshToken
        )
        return result.nextCredentials
    }

    @Synchronized
    fun clear(context: Context) {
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
