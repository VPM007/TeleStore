package com.telestore.android.sync

/**
 * Enforces consistent cross-device private channel prefixes across the
 * shared Telegram account:
 *  - Windows PC / Laptop channels:     "PC - <Folder>"
 *  - Android / Mobile phone channels:  "Mobile - <Folder>"
 *
 * Guarantees zero confusion between PC backups and Mobile backups
 * when browsing or retrieving from either device!
 */
object DevicePrefix {
    const val MOBILE_PREFIX = "Mobile"
    const val PC_PREFIX = "PC"

    fun channelTitleForMobileFolder(folderName: String): String {
        val clean = folderName.trim()
        if (clean.isEmpty()) return MOBILE_PREFIX
        if (clean.startsWith("$MOBILE_PREFIX - ", ignoreCase = true) ||
            clean.startsWith("$PC_PREFIX - ", ignoreCase = true)
        ) {
            return clean
        }
        return "$MOBILE_PREFIX - $clean"
    }

    /** Exact virtual path written into the shared teledisco-indice.json index. */
    fun virtualPathForMobile(relativePath: String): String {
        val normalized = relativePath.replace("\\", "/").trimStart('/')
        return "/Mobile/$normalized"
    }
}
