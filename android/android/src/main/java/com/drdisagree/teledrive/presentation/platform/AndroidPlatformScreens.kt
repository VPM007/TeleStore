package com.drdisagree.teledrive.presentation.platform

import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.drdisagree.teledrive.domain.model.UserPreferences
import com.drdisagree.teledrive.domain.repository.SettingsRepository
import com.drdisagree.teledrive.presentation.channels.OtherChatsScreen
import com.drdisagree.teledrive.presentation.music.MusicLibraryScreen
import com.drdisagree.teledrive.presentation.preview.PreviewScreen
import com.drdisagree.teledrive.presentation.vault.PrivateVaultScreen
import org.koin.compose.koinInject

object AndroidPlatformScreens : PlatformScreens {

    @Composable
    override fun Preview(onBack: () -> Unit, onEditNote: (String, String) -> Unit) {
        PreviewScreen(onBack = onBack, onEditNote = onEditNote)
    }

    @Composable
    override fun Music(embedded: Boolean) {
        MusicLibraryScreen(embedded = embedded)
    }

    @Composable
    override fun MusicSortAction() {
        com.drdisagree.teledrive.presentation.music.MusicSortButton()
    }

    @Composable
    override fun GoogleDrive(onBack: () -> Unit) {
        val settings = koinInject<SettingsRepository>()
        val prefs by settings.preferences.collectAsStateWithLifecycle(UserPreferences())
        OtherChatsScreen(
            activeStorageChatId = prefs.storageChatId ?: 0L,
            onBack = onBack
        )
    }

    @Composable
    override fun PrivateVault(onBack: () -> Unit) {
        val settings = koinInject<SettingsRepository>()
        val prefs by settings.preferences.collectAsStateWithLifecycle(UserPreferences())
        PrivateVaultScreen(
            activeStorageChatId = prefs.storageChatId ?: 0L,
            onBack = onBack
        )
    }
}
