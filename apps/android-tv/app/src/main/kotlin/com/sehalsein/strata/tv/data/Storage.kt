package com.sehalsein.strata.tv.data

import android.content.Context
import android.content.SharedPreferences
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.Log
import androidx.core.content.edit
import com.sehalsein.strata.core.store.KeyValueStore
import com.sehalsein.strata.core.store.TokenStore
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import java.security.GeneralSecurityException
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

class PreferencesStore(context: Context) : KeyValueStore {
    private val prefs = context.getSharedPreferences("strata", Context.MODE_PRIVATE)
    override fun read(key: String): String? = prefs.getString(key, null)
    override fun write(key: String, value: String?) = prefs.edit { putString(key, value) }
}

/**
 * Tokens, sealed with a key that never leaves this device's Keystore. One it won't seal is kept
 * for this run only, never written in the clear.
 */
class SealedTokenStore(context: Context) : TokenStore {
    private val prefs = context.getSharedPreferences("strata.tokens", Context.MODE_PRIVATE)
    private val unsealed = mutableMapOf<String, String>()

    override fun read(id: String): String? {
        unsealed[id]?.let { return it }
        val sealed = prefs.getString(id, null) ?: return null
        return try {
            val bytes = Base64.decode(sealed, Base64.NO_WRAP)
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(TAG_BITS, bytes, 0, IV_BYTES))
            String(cipher.doFinal(bytes, IV_BYTES, bytes.size - IV_BYTES))
        } catch (e: GeneralSecurityException) {
            Log.w(TAG, "A saved sign-in couldn't be opened: ${e.javaClass.simpleName}")
            null
        } catch (_: IllegalArgumentException) {
            null
        }
    }

    override fun write(id: String, token: String?) {
        unsealed.remove(id)
        if (token == null) return prefs.edit { remove(id) }
        try {
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.ENCRYPT_MODE, key())
            val sealed = cipher.iv + cipher.doFinal(token.toByteArray())
            prefs.edit { putString(id, Base64.encodeToString(sealed, Base64.NO_WRAP)) }
        } catch (e: GeneralSecurityException) {
            Log.w(TAG, "The Keystore wouldn't take a sign-in; it lasts until the app closes: ${e.javaClass.simpleName}")
            prefs.edit { remove(id) }
            unsealed[id] = token
        }
    }

    private fun key(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey(ALIAS, null) as? SecretKey)?.let { return it }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        generator.init(
            KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build(),
        )
        return generator.generateKey()
    }

    private companion object {
        const val TAG = "Strata"
        const val ALIAS = "strata.tokens"
        const val TRANSFORMATION = "AES/GCM/NoPadding"
        const val IV_BYTES = 12
        const val TAG_BITS = 128
    }
}

/** Playback choices kept on this device. */
data class Preferences(
    val autoplayNext: Boolean = true,
    val autoSkipIntro: Boolean = false,
    /** ISO 639-1; null leaves subtitles to the server's settings. */
    val subtitleLanguage: String? = null,
)

class PreferenceStore(context: Context) {
    private val prefs: SharedPreferences = context.getSharedPreferences("strata.playback", Context.MODE_PRIVATE)
    private val mutable = MutableStateFlow(
        Preferences(prefs.getBoolean("autoplayNext", true), prefs.getBoolean("autoSkipIntro", false), prefs.getString("subtitleLanguage", null)),
    )
    val state: StateFlow<Preferences> = mutable.asStateFlow()

    fun update(change: (Preferences) -> Preferences) {
        val next = change(mutable.value)
        mutable.value = next
        prefs.edit {
            putBoolean("autoplayNext", next.autoplayNext)
            putBoolean("autoSkipIntro", next.autoSkipIntro)
            putString("subtitleLanguage", next.subtitleLanguage)
        }
    }
}
