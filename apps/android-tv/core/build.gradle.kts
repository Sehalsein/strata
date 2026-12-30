plugins {
    alias(libs.plugins.kotlin.jvm)
    alias(libs.plugins.kotlin.serialization)
}

kotlin {
    compilerOptions {
        jvmTarget = org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17
    }
}

java {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
}

dependencies {
    api(libs.kotlinx.coroutines.core)
    api(libs.kotlinx.serialization.json)
    api(libs.okhttp)

    testImplementation(libs.junit)
    testImplementation(libs.kotlinx.coroutines.test)
    testImplementation(libs.okhttp.mockwebserver)
}

// The JSON the Apple apps decode, which apps/server/test/contract.test.ts checks the live
// server against: one set of fixtures for every app.
val fixtures = rootDir.resolve("../apple/Packages/StrataKit/Tests/StrataKitTests/Fixtures")

tasks.test {
    inputs.dir(fixtures).withPropertyName("fixtures").withPathSensitivity(PathSensitivity.RELATIVE)
    systemProperty("strata.fixtures", fixtures.path)
    // Live tests against a running server (see README.md); skipped without an address.
    for (name in listOf("STRATA_TEST_SERVER", "STRATA_TEST_LOGIN", "STRATA_TEST_PASSWORD")) {
        inputs.property(name, providers.environmentVariable(name).orElse(""))
    }
    testLogging { events("failed", "skipped"); exceptionFormat = org.gradle.api.tasks.testing.logging.TestExceptionFormat.FULL }
}
