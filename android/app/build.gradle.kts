plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.telestore.android"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.telestore.android"
        minSdk = 26
        targetSdk = 35
        versionCode = 5
        versionName = "3.0.0"

        ndk {
            abiFilters += listOf("arm64-v8a", "armeabi-v7a")
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
    buildFeatures {
        viewBinding = false
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.recyclerview:recyclerview:1.3.2")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.activity:activity-ktx:1.9.2")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.8.6")

    // Low-battery background Auto-Sync job scheduler
    implementation("androidx.work:work-runtime-ktx:2.9.1")

    // Hardware-backed Android Keystore encrypted preferences (DPAPI equivalent)
    implementation("androidx.security:security-crypto:1.1.0-alpha06")

    // Lightweight coroutines for smooth non-blocking UI
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.8.1")

    // Real Telegram MTProto engine (prebuilt TDLib AAR + libtdjni.so via JitPack)
    implementation("com.github.tdlibx:td:1.8.56")
}
