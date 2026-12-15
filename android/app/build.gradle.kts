import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// One version line with the Windows app (desktop/package.json). Bump it for every APK that is released:
// the app offers an update when the newest GitHub release carries a Valu-Dash-Android-<version>.apk above its own.
val appVersion = "1.0.2"

// The demo house is the hub's own web app, copied in at build time (without the voice speaker's firmware).
val webDir = layout.buildDirectory.dir("generated/web")
val copyWeb = tasks.register<Sync>("copyWeb") {
    from(rootProject.file("../public")) { exclude("firmware/**", "sw.js", ".DS_Store") }
    into(webDir.map { it.dir("www") })
}

android {
    namespace = "com.valusoft.valudash"
    compileSdk = 35
    buildToolsVersion = "35.0.0"

    defaultConfig {
        applicationId = "com.valusoft.valudash"
        minSdk = 25          // Fire OS 6
        targetSdk = 35
        versionName = appVersion
        versionCode = appVersion.split(".").map { it.toInt() }.let { it[0] * 10000 + it[1] * 100 + it[2] }
    }

    // build-apk.sh passes these in from the keychain; without them the release APK is simply left unsigned.
    val ksPass = System.getenv("VD_KS_PASS")
    signingConfigs {
        if (!ksPass.isNullOrEmpty()) create("release") {
            storeFile = file(System.getenv("VD_KS_FILE"))
            storePassword = ksPass
            keyAlias = "valudash"
            keyPassword = ksPass
        }
    }
    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.findByName("release")
        }
    }
    buildFeatures { buildConfig = true }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    sourceSets["main"].assets.srcDir(files(webDir).builtBy(copyWeb))
    lint { checkReleaseBuilds = false }
}
tasks.named("preBuild") { dependsOn(copyWeb) }

kotlin { compilerOptions { jvmTarget.set(JvmTarget.JVM_17) } }

dependencies {
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.webkit:webkit:1.13.0")
}
