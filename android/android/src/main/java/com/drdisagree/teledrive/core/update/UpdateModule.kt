package com.drdisagree.teledrive.core.update

import com.drdisagree.teledrive.BuildConfig
import org.koin.android.ext.koin.androidContext
import org.koin.androidx.workmanager.dsl.workerOf
import org.koin.core.module.dsl.singleOf
import org.koin.dsl.module

val updateModule = module {
    single {
        UpdateChecker(
            BuildConfig.VERSION_NAME,
            installerAsset = ANDROID_INSTALLER,
            repositories = listOf(AppLinks.ANDROID_REPOSITORY_SLUG, AppLinks.PC_REPOSITORY_SLUG).distinct()
        )
    }
    workerOf(::UpdateCheckWorker)
    single<UpdateInstaller> { AndroidUpdateInstaller(androidContext()) }
}

/** TeleStore Android release APK asset published by GitHub Actions. */
const val ANDROID_INSTALLER = "TeleStore-Android.apk"
