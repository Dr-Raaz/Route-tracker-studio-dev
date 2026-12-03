package com.wayline.gps.tracking.service

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Stores live-sharing credentials encrypted with an Android Keystore AES-GCM key.
 * The Supabase publishable key is public configuration; access and refresh tokens are secrets.
 */
internal object NativeLiveShareCredentialStore {
    private const val PREFS = "wayline_live_share_secure"
    private const val ENTRY = "encrypted_payload"
    private const val KEY_ALIAS = "wayline_live_share_credentials_v1"
    private const val TRANSFORMATION = "AES/GCM/NoPadding"

    data class Credentials(
        val supabaseUrl: String,
        val publishableKey: String,
        val accessToken: String,
        val refreshToken: String,
        val sessionIds: Set<String>
    )

    @Synchronized
    fun save(context: Context, credentials: Credentials) {
        val json = JSONObject()
            .put("url", credentials.supabaseUrl)
            .put("key", credentials.publishableKey)
            .put("access", credentials.accessToken)
            .put("refresh", credentials.refreshToken)
            .put("sessions", JSONArray(credentials.sessionIds.toList()))
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
        val encrypted = cipher.doFinal(json.toString().toByteArray(Charsets.UTF_8))
        val encoded = JSONObject()
            .put("iv", Base64.encodeToString(cipher.iv, Base64.NO_WRAP))
            .put("data", Base64.encodeToString(encrypted, Base64.NO_WRAP))
            .toString()
        context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .edit().putString(ENTRY, encoded).apply()
    }

    @Synchronized
    fun load(context: Context): Credentials? {
        val encoded = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .getString(ENTRY, null) ?: return null
        return runCatching {
            val wrapper = JSONObject(encoded)
            val iv = Base64.decode(wrapper.getString("iv"), Base64.NO_WRAP)
            val encrypted = Base64.decode(wrapper.getString("data"), Base64.NO_WRAP)
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(), GCMParameterSpec(128, iv))
            val json = JSONObject(String(cipher.doFinal(encrypted), Charsets.UTF_8))
            val sessions = json.getJSONArray("sessions")
            Credentials(
                supabaseUrl = json.getString("url"),
                publishableKey = json.getString("key"),
                accessToken = json.getString("access"),
                refreshToken = json.getString("refresh"),
                sessionIds = buildSet { for (index in 0 until sessions.length()) add(sessions.getString(index)) }
            )
        }.getOrNull()
    }

    @Synchronized
    fun loadAccessToken(context: Context): String? = load(context)?.accessToken

    @Synchronized
    fun updateSessionIds(context: Context, sessionIds: Set<String>) {
        val current = load(context) ?: return
        if (sessionIds.isEmpty()) {
            clear(context)
        } else {
            save(context, current.copy(sessionIds = sessionIds))
        }
    }

    @Synchronized
    fun updateTokens(context: Context, accessToken: String, refreshToken: String) {
        val current = load(context) ?: return
        save(context, current.copy(accessToken = accessToken, refreshToken = refreshToken))
    }

    @Synchronized
    fun clear(context: Context) {
        context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .edit().remove(ENTRY).apply()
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
