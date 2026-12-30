package com.sehalsein.strata.core.model

import com.sehalsein.strata.core.net.StrataException
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/** `GET /api/info` (no sign-in needed). */
@Serializable
data class ServerInfo(
    /** Always "strata": tells a Strata server from anything else on that port. */
    val name: String,
    val serverName: String,
    val id: String,
    val version: String,
    val apiVersion: Int,
    val apis: List<Int>? = null,
    val setupRequired: Boolean = false,
    val mode: String? = null,
    /** This device is on the server's home network and may join without a password. */
    val localJoin: Boolean? = null,
) {
    val isStrata: Boolean get() = name == "strata"
    val isCompatible: Boolean get() = apis?.contains(REQUIRED_API) == true

    /** Throws what to do about it when this app can't work with the server. */
    fun requireCompatible() {
        if (isCompatible) return
        val newer = (apis?.minOrNull() ?: apiVersion) > REQUIRED_API
        throw StrataException(
            StrataException.Kind.Incompatible,
            if (newer) "$serverName runs a newer Strata ($version). Update this app to connect."
            else "$serverName runs Strata $version. This app needs $MINIMUM_VERSION or later: update the server.",
        )
    }

    companion object {
        const val REQUIRED_API = 2
        const val MINIMUM_VERSION = "0.2.0"
    }
}

@Serializable
data class Household(
    val id: String,
    val name: String,
    val role: String = "member",
    val contentLimit: String? = null,
    val isKids: Boolean = false,
)

/** `GET /api/me`. */
@Serializable
data class Me(
    val user: User,
    /** Signed in without a password (a home-network join, a TV code): can watch, not administer. */
    val viewerOnly: Boolean = false,
    /** Null until one is chosen. */
    val household: Household? = null,
    val mustChangePassword: Boolean? = null,
    val hasPin: Boolean? = null,
) {
    @Serializable
    data class User(val id: String, val username: String? = null, val name: String, val image: String? = null)
}

@Serializable
data class HouseholdSummary(val id: String, val name: String)

/** Who can be picked to join a home server without a password. */
@Serializable
data class HomeJoinChoices(val household: HouseholdSummary, val members: List<Member> = emptyList()) {
    @Serializable
    data class Member(val id: String, val name: String, val image: String? = null, val isKids: Boolean = false)
}

/** The code a TV shows, and the secret it polls with (RFC 8628). */
@Serializable
data class DeviceCode(
    @SerialName("device_code") val deviceCode: String,
    @SerialName("user_code") val userCode: String,
    @SerialName("verification_uri") val verificationUri: String = "",
    @SerialName("verification_uri_complete") val verificationUriComplete: String? = null,
    /** Seconds. */
    @SerialName("expires_in") val expiresIn: Int,
    /** Seconds between polls. */
    val interval: Int = 5,
) {
    /** "K9Y9-33UB", easier to read across a room. */
    val displayCode: String
        get() {
            val code = userCode.uppercase().filter { it in 'A'..'Z' || it in '0'..'9' }
            return if (code.length == 8) "${code.take(4)}-${code.drop(4)}" else code
        }

    /** What the QR code opens: the server's own link, else one at the address this TV uses. */
    fun qrUrl(serverUrl: String): String =
        verificationUriComplete?.takeIf { it.startsWith("http://") || it.startsWith("https://") }
            ?: "${serverUrl.trimEnd('/')}/link?user_code=$userCode"
}

sealed interface DeviceTokenPoll {
    data object Pending : DeviceTokenPoll
    /** Polled too often: wait 5 s longer between polls. */
    data object SlowDown : DeviceTokenPoll
    data class Approved(val token: String) : DeviceTokenPoll
    data object Expired : DeviceTokenPoll
    data object Denied : DeviceTokenPoll
}
