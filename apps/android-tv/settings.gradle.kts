pluginManagement {
    repositories {
        google {
            content {
                includeGroupByRegex("com\\.android.*")
                includeGroupByRegex("com\\.google.*")
                includeGroupByRegex("androidx.*")
            }
        }
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode = RepositoriesMode.FAIL_ON_PROJECT_REPOS
    repositories {
        google()
        mavenCentral()
    }
}

rootProject.name = "strata-android-tv"

// The API client, models and playback logic: plain Kotlin, tested without the Android SDK.
include(":core")
// The Android TV app. `-PcoreOnly` leaves it out, for a machine without the Android SDK.
if (!providers.gradleProperty("coreOnly").isPresent) include(":app")
