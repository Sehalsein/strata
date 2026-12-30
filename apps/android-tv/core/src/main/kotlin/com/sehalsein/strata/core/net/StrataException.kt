package com.sehalsein.strata.core.net

import kotlinx.serialization.SerializationException
import java.io.InterruptedIOException
import java.net.ConnectException
import java.net.NoRouteToHostException
import java.net.UnknownHostException
import javax.net.ssl.SSLException
import kotlin.coroutines.cancellation.CancellationException

/** Every failure from the client or the store, with a message fit to show. */
class StrataException(
    val kind: Kind,
    override val message: String,
    /** For [Kind.Http]. */
    val status: Int? = null,
    /** The server's own code for it ("INVALID_USERNAME_OR_PASSWORD", "expired_token"). */
    val code: String? = null,
    /** Nothing answered at the address, as opposed to something that answered badly. */
    val nothingListening: Boolean = false,
    cause: Throwable? = null,
) : Exception(message, cause) {
    enum class Kind { Http, Network, Decoding, NotStrata, Incompatible, InvalidInput }

    /** Worth trying another address of the same server. */
    val isConnectivity: Boolean get() = kind == Kind.Network
    val isUnauthorized: Boolean get() = status == 401

    /** 409 "Choose a household first". */
    val needsHousehold: Boolean get() = status == 409 && message.contains("household", ignoreCase = true)

    companion object {
        fun http(status: Int, serverMessage: String?, code: String? = null): StrataException {
            val said = serverMessage?.trim()?.ifEmpty { null }
            return StrataException(
                Kind.Http,
                said ?: when (status) {
                    401 -> "Your session has expired. Sign in again."
                    403 -> "You don't have access to that."
                    404 -> "Not found."
                    409 -> "That conflicts with the server's current state."
                    429 -> "Too many attempts. Wait a few minutes and try again."
                    in 500..599 -> "The server ran into a problem ($status)."
                    else -> "Request failed ($status)."
                },
                status = status,
                code = code,
            )
        }

        /** Any failure as a [StrataException]. A cancellation is rethrown: it isn't a failure. */
        fun wrap(error: Throwable, host: String? = null): StrataException {
            val at = host?.let { " at $it" }.orEmpty()
            return when (error) {
                is CancellationException -> throw error
                is StrataException -> error
                is SerializationException, is IllegalArgumentException ->
                    StrataException(Kind.Decoding, "The server sent a response this app doesn't understand. Is the app up to date?", cause = error)
                is UnknownHostException -> StrataException(Kind.Network, "Can't find the server$at. Check the address and this TV's network.", cause = error)
                is ConnectException, is NoRouteToHostException -> StrataException(
                    Kind.Network, "Can't connect to the server$at. Make sure Strata is running and the address is right.",
                    // OkHttp says a connect timeout as SocketTimeoutException, so this is a refusal.
                    nothingListening = error is ConnectException, cause = error,
                )
                is SSLException -> StrataException(Kind.Network, "Couldn't establish a secure connection to the server$at.", cause = error)
                is InterruptedIOException -> StrataException(Kind.Network, "The server$at took too long to respond.", cause = error)
                else -> StrataException(Kind.Network, "Couldn't reach the server$at.", cause = error)
            }
        }
    }
}
