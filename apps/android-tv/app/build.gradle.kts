plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.compose)
}

android {
    namespace = "com.sehalsein.strata.tv"
    compileSdk {
        version = release(37) { minorApiLevel = 1 }
    }
    buildToolsVersion = "36.1.0"

    defaultConfig {
        applicationId = "com.sehalsein.strata.tv"
        // Android 8: every Android TV and Google TV device still getting apps.
        minSdk = 26
        targetSdk = 36
        // CI numbers its builds; a build made by hand is 1.
        versionCode = providers.environmentVariable("STRATA_VERSION_CODE").map { it.toInt() }.getOrElse(1)
        versionName = "0.1.0"
    }

    buildTypes {
        release {
            // No signing key is kept here: a release build comes out unsigned (see README.md).
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    testOptions {
        unitTests {
            // Robolectric runs the screens on the JVM, with the app's own resources.
            isIncludeAndroidResources = true
            all { test ->
                test.maxHeapSize = "3g"
                test.systemProperty("robolectric.graphicsMode", "NATIVE")
                test.systemProperty("robolectric.pixelCopyRenderMode", "hardware")
                test.systemProperty("strata.fixtures", rootDir.resolve("../apple/Packages/StrataKit/Tests/StrataKitTests/Fixtures").path)
                test.inputs.property("live", providers.environmentVariable("STRATA_TEST_SERVER").orElse(""))
                // Screenshots of the screens, for a look (see README.md).
                providers.environmentVariable("STRATA_SCREENSHOTS").orNull?.let { test.inputs.property("screenshots", it) }
                test.testLogging {
                    events("failed", "skipped")
                    exceptionFormat = org.gradle.api.tasks.testing.logging.TestExceptionFormat.FULL
                }
            }
        }
    }

    lint {
        warningsAsErrors = false
        abortOnError = true
        // English only in this version (see README.md).
        disable += listOf("SetTextI18n")
    }

    packaging {
        resources.excludes += setOf("META-INF/{AL2.0,LGPL2.1}", "META-INF/versions/9/OSGI-INF/MANIFEST.MF")
    }
}

dependencies {
    implementation(project(":core"))
    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.kotlinx.coroutines.guava)
    implementation(libs.androidx.core)
    implementation(libs.activity.compose)
    implementation(libs.lifecycle.runtime.compose)
    implementation(platform(libs.compose.bom))
    implementation(libs.compose.ui)
    implementation(libs.compose.foundation)
    implementation(libs.tv.material)
    implementation(libs.media3.exoplayer)
    implementation(libs.media3.exoplayer.hls)
    implementation(libs.media3.datasource.okhttp)
    implementation(libs.media3.session)
    implementation(libs.media3.ui)
    implementation(libs.media3.inspector)
    implementation(libs.coil.compose)
    implementation(libs.coil.network.okhttp)
    implementation(libs.zxing.core)

    testImplementation(libs.junit)
    testImplementation(libs.robolectric)
    testImplementation(libs.androidx.test.core)
    testImplementation(libs.androidx.test.junit)
    testImplementation(platform(libs.compose.bom))
    testImplementation(libs.compose.ui.test.junit4)
    testImplementation(libs.media3.test.utils.robolectric)
    testImplementation(libs.okhttp.mockwebserver)
    debugImplementation(libs.compose.ui.test.manifest)
}
