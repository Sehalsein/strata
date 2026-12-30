package com.sehalsein.strata.core

import com.sehalsein.strata.core.model.StrataJson
import kotlinx.serialization.KSerializer
import java.io.File

/** The Apple app's JSON fixtures, which the server's contract test checks against live answers. */
object Fixtures {
    private val folder = File(System.getProperty("strata.fixtures") ?: "../../apple/Packages/StrataKit/Tests/StrataKitTests/Fixtures")
    fun text(name: String) = File(folder, "$name.json").readText()
    fun <T> decode(type: KSerializer<T>, name: String): T = StrataJson.decodeFromString(type, text(name))
}
