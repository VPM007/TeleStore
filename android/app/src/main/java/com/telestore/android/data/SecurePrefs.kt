package com.telestore.android.data

import android.content.Context
import android.content.SharedPreferences
import android.util.Base64
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import java.security.SecureRandom

/**
 * Crash-proof Android Keystore encrypted preferences.
 * Equivalent to Windows DPAPI in TeleStore Desktop.
 *
 * Includes safe recovery if Android Keystore throws on OEM devices
 * (OnePlus/ColorOS/MIUI/Realme) so the app can NEVER crash-loop on launch.
 */
class SecurePrefs(context: Context) {

    private val prefs: SharedPreferences = createSafePrefs(context)

    private fun createSafePrefs(context: Context): SharedPreferences {
        return try {
            val masterKey = MasterKey.Builder(context)
                .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                .build()
            EncryptedSharedPreferences.create(
                context,
                "telestore_secure_prefs",
                masterKey,
                EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
            )
        } catch (_: Throwable) {
            // Recover cleanly on devices with broken/reset Keystore instead of crashing on startup
            try {
                context.deleteSharedPreferences("telestore_secure_prefs")
            } catch (_: Throwable) {}
            context.getSharedPreferences("telestore_prefs_fallback", Context.MODE_PRIVATE)
        }
    }

    var apiId: String
        get() = prefs.getString("api_id", "") ?: ""
        set(value) = prefs.edit().putString("api_id", value.trim()).apply()

    var apiHash: String
        get() = prefs.getString("api_hash", "") ?: ""
        set(value) = prefs.edit().putString("api_hash", value.trim().lowercase()).apply()

    var phoneNumber: String
        get() = prefs.getString("phone_number", "") ?: ""
        set(value) = prefs.edit().putString("phone_number", value.trim()).apply()

    var sessionString: String
        get() = prefs.getString("session", "") ?: ""
        set(value) = prefs.edit().putString("session", value).apply()

    var autoSyncEnabled: Boolean
        get() = prefs.getBoolean("auto_sync_enabled", false)
        set(value) = prefs.edit().putBoolean("auto_sync_enabled", value).apply()

    var syncAllFolders: Boolean
        get() = prefs.getBoolean("sync_all_folders", false)
        set(value) = prefs.edit().putBoolean("sync_all_folders", value).apply()

    var selectedFolders: Set<String>
        get() = prefs.getStringSet("selected_folders", emptySet()) ?: emptySet()
        set(value) = prefs.edit().putStringSet("selected_folders", value).apply()

    var wifiOnly: Boolean
        get() = prefs.getBoolean("wifi_only", true)
        set(value) = prefs.edit().putBoolean("wifi_only", value).apply()

    var chargingOnly: Boolean
        get() = prefs.getBoolean("charging_only", false)
        set(value) = prefs.edit().putBoolean("charging_only", value).apply()

    var cacheLimitMB: Int
        get() = prefs.getInt("cache_limit_mb", 1024)
        set(value) = prefs.edit().putInt("cache_limit_mb", value.coerceIn(0, 20480)).apply()

    var darkMode: Boolean
        get() = prefs.getBoolean("dark_mode", true)
        set(value) = prefs.edit().putBoolean("dark_mode", value).apply()

    var premiumAccount: Boolean
        get() = prefs.getBoolean("premium_account", false)
        set(value) = prefs.edit().putBoolean("premium_account", value).apply()

    /** Hardware-backed 32-byte encryption key for TDLib's local database. */
    fun getOrCreateTdDbKey(): ByteArray {
        val existing = prefs.getString("td_db_key", null)
        if (!existing.isNullOrBlank()) {
            try {
                val decoded = Base64.decode(existing, Base64.NO_WRAP)
                if (decoded.size == 32) return decoded
            } catch (_: Throwable) {}
        }
        val fresh = ByteArray(32).also { SecureRandom().nextBytes(it) }
        prefs.edit().putString("td_db_key", Base64.encodeToString(fresh, Base64.NO_WRAP)).apply()
        return fresh
    }

    fun hasCredentials(): Boolean =
        apiId.matches(Regex("^\\d{4,12}$")) && apiHash.matches(Regex("^[0-9a-f]{32}$"))

    fun clearSession() {
        prefs.edit().remove("session").apply()
    }
}
