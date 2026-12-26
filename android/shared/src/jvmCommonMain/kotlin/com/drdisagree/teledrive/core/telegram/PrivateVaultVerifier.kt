package com.drdisagree.teledrive.core.telegram

import java.security.MessageDigest
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.PBEKeySpec

/**
 * JVM/Android verifier for Windows TeleStore's `/Private Vault` password hash
 * (`PBKDF2-HMAC-SHA256`, 100,000 iterations, byte-for-byte identical to Node.js `crypto.pbkdf2Sync`).
 */
object PrivateVaultVerifier {
    @Volatile
    var activeMeta: PrivateVaultMeta? = null

    @Volatile
    var unlocked: Boolean = false

    fun hasPassword(): Boolean = activeMeta != null

    fun lock() {
        unlocked = false
    }

    fun verify(password: String, meta: PrivateVaultMeta? = activeMeta): Boolean {
        if (meta == null || meta.salt.isBlank() || meta.hash.isBlank()) return false
        return runCatching {
            val spec = PBEKeySpec(
                password.toCharArray(),
                meta.salt.toByteArray(Charsets.UTF_8),
                if (meta.iter > 0) meta.iter else 100_000,
                256
            )
            val factory = SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256")
            val derived = factory.generateSecret(spec).encoded
            val expected = meta.hash.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
            val match = MessageDigest.isEqual(derived, expected)
            if (match) unlocked = true
            match
        }.getOrDefault(false)
    }
}
