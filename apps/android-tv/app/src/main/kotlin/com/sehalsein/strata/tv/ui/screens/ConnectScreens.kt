package com.sehalsein.strata.tv.ui.screens

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.focusGroup
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.focusRestorer
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.tv.material3.Text
import com.google.zxing.BarcodeFormat
import com.google.zxing.EncodeHintType
import com.google.zxing.qrcode.QRCodeWriter
import com.google.zxing.qrcode.decoder.ErrorCorrectionLevel
import com.sehalsein.strata.core.model.DeviceCode
import com.sehalsein.strata.core.model.DeviceTokenPoll
import com.sehalsein.strata.core.model.HomeJoinChoices
import com.sehalsein.strata.core.net.ServerAddress
import com.sehalsein.strata.core.net.StrataException
import com.sehalsein.strata.core.store.FoundServer
import com.sehalsein.strata.core.store.SavedSignIn
import com.sehalsein.strata.tv.R
import com.sehalsein.strata.tv.data.DiscoveredServer
import com.sehalsein.strata.tv.ui.LocalServices
import com.sehalsein.strata.tv.ui.components.ErrorLine
import com.sehalsein.strata.tv.ui.components.Field
import com.sehalsein.strata.tv.ui.components.Icons
import com.sehalsein.strata.tv.ui.components.ListRow
import com.sehalsein.strata.tv.ui.components.LocalPageFocus
import com.sehalsein.strata.tv.ui.components.RescueFocus
import com.sehalsein.strata.tv.ui.components.Spinner
import com.sehalsein.strata.tv.ui.components.StrataButton
import com.sehalsein.strata.tv.ui.components.pageFocus
import com.sehalsein.strata.tv.ui.components.rememberPageFocus
import com.sehalsein.strata.tv.ui.theme.Colors
import com.sehalsein.strata.tv.ui.theme.Metrics
import com.sehalsein.strata.tv.ui.theme.Type
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** The steps to a sign-in: a server, then who. */
private sealed interface Step {
    data object Servers : Step
    data object Address : Step
    data class Join(val server: FoundServer, val choices: HomeJoinChoices) : Step
    data class Code(val server: FoundServer) : Step
    data class Password(val server: FoundServer) : Step
}

/** Connecting to a server and signing in: on a TV with no one signed in yet, or to add a profile. */
@Composable
fun ConnectFlow(notice: String?, canCancel: Boolean, onDone: () -> Unit) {
    val services = LocalServices.current
    val steps = remember { mutableStateListOf<Step>(Step.Servers) }
    val scope = rememberCoroutineScope()
    var error by remember { mutableStateOf(notice) }
    var isProbing by remember { mutableStateOf<String?>(null) }
    /** Joined, but the profile has a PIN to enter first. */
    var pinFor by remember { mutableStateOf<SavedSignIn?>(null) }
    BackHandler(enabled = steps.size > 1) { steps.removeAt(steps.lastIndex); error = null }
    BackHandler(enabled = steps.size == 1 && canCancel, onBack = onDone)

    fun connect(address: String) {
        if (isProbing != null) return
        isProbing = address
        error = null
        scope.launch {
            try {
                val found = services.store.probe(address)
                // On the server's home network, picking a face is all it takes.
                val choices = if (found.info.localJoin == true) try {
                    services.store.homeJoinChoices(found.url)
                } catch (_: StrataException) {
                    null
                } else null
                steps += if (choices != null && choices.members.isNotEmpty()) Step.Join(found, choices) else Step.Code(found)
            } catch (e: StrataException) {
                error = e.message
            }
            isProbing = null
        }
    }

    key(steps.size, steps.last()::class) {
        CompositionLocalProvider(LocalPageFocus provides rememberPageFocus()) {
            RescueFocus(LocalPageFocus.current, isUp = true)
            when (val step = steps.last()) {
                Step.Servers -> ServersStep(canCancel, error, isProbing, onPick = ::connect, onType = { error = null; steps += Step.Address })
                Step.Address -> AddressStep(error, isProbing != null, ::connect)
                is Step.Join -> JoinStep(step, onJoined = { if (it.hasPin) pinFor = it else onDone() }, onSignIn = { steps += Step.Code(step.server) })
                is Step.Code -> CodeStep(step.server, onDone, onPassword = { steps += Step.Password(step.server) })
                is Step.Password -> PasswordStep(step.server, onDone)
            }
        }
    }
    pinFor?.let { signIn -> PinDialog(signIn, onClose = { pinFor = null; onDone() }) { services.store.switchTo(signIn.id); onDone() } }
}

/** What this is on the left, what to do about it on the right. */
@Composable
private fun TwoSides(title: String, text: String, mark: Boolean = false, right: @Composable () -> Unit) {
    Row(Modifier.fillMaxSize().imePadding().padding(horizontal = 64.dp, vertical = 40.dp), horizontalArrangement = Arrangement.spacedBy(56.dp), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            if (mark) Image(painterResource(R.drawable.strata_mark), contentDescription = null, Modifier.padding(bottom = 16.dp).height(64.dp))
            Text(title, style = Type.title1)
            Text(text, style = Type.body, color = Colors.ink2)
        }
        Column(Modifier.width(420.dp).verticalScroll(rememberScrollState()).padding(horizontal = 10.dp, vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) { right() }
    }
}

@Composable
private fun ServersStep(isAdding: Boolean, error: String?, probing: String?, onPick: (String) -> Unit, onType: () -> Unit) {
    val services = LocalServices.current
    val found by remember { services.discover() }.collectAsState(emptyList())
    val saved by services.store.state.collectAsState()
    TwoSides(if (isAdding) "Add a profile" else "Connect to Strata", if (isAdding) "Choose the server the profile is on." else "Choose your server. It has to be running, and on the same network as this TV to show up here.", mark = true) {
        ErrorLine(error)
        // One the TV knows already is listed even when it isn't on this network.
        val known = saved.servers.filter { s -> found.none { it.id == s.id } }.map { DiscoveredServer(it.id, it.name, it.url, listOf(2)) }
        val rows = known + found
        // Servers turn up a moment after the screen does: the first takes focus from "Enter Address".
        val focus = LocalPageFocus.current
        LaunchedEffect(rows.firstOrNull()?.id) { if (rows.isNotEmpty() && focus.last == "address") focus.reset() }
        rows.forEachIndexed { i, server ->
            val address = server.url.toString()
            ListRow(
                server.name, { onPick(address) }, Modifier.pageFocus("server/${server.id}", first = i == 0),
                detail = ServerAddress.display(server.url), icon = Icons.Server,
                trailing = if (probing == address) "Connecting…" else if (!server.isCompatible) "Update needed" else null,
            )
        }
        if (found.isEmpty()) {
            Row(Modifier.padding(12.dp), horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
                Spinner(size = 20.dp)
                Text("Looking for servers on this network…", style = Type.callout, color = Colors.ink2)
            }
        }
        ListRow("Enter Address", onType, Modifier.pageFocus("address", first = rows.isEmpty()), detail = "Like 192.168.1.20, or strata.example.com", icon = Icons.Add)
    }
}

@Composable
private fun AddressStep(error: String?, isBusy: Boolean, onConnect: (String) -> Unit) {
    var address by remember { mutableStateOf("") }
    TwoSides("Enter the server's address", "It's in the server's dashboard. Port ${ServerAddress.DEFAULT_PORT} is added for you.") {
        Field(address, { address = it }, "Address", Modifier.pageFocus("address", first = true), "192.168.1.20", keyboard = KeyboardType.Uri, action = ImeAction.Go, onAction = { onConnect(address) })
        ErrorLine(error)
        StrataButton(if (isBusy) "Connecting…" else "Connect", { onConnect(address) }, Modifier.pageFocus("connect"), enabled = address.isNotBlank() && !isBusy)
    }
}

/** The household's members, on a home server's own network: no password. */
@Composable
private fun JoinStep(step: Step.Join, onJoined: (SavedSignIn) -> Unit, onSignIn: () -> Unit) {
    val services = LocalServices.current
    val scope = rememberCoroutineScope()
    var joining by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    Faces("Who's watching?", step.choices.household.name, error, footer = { StrataButton("Sign In Another Way", onSignIn, Modifier.pageFocus("other")) }) {
        itemsIndexed(step.choices.members, key = { _, m -> m.id }) { i, member ->
            Face(
                member.name, "${step.server.info.id}|${member.id}", member.image?.let { step.server.url.resolve(it)?.toString() },
                Modifier.pageFocus(member.id, first = i == 0), detail = if (member.isKids) "Kids" else null, isBusy = joining == member.id,
            ) {
                if (joining != null) return@Face
                joining = member.id
                error = null
                scope.launch {
                    try {
                        onJoined(services.store.join(step.server, member.id))
                    } catch (e: StrataException) {
                        error = e.message
                    }
                    joining = null
                }
            }
        }
    }
}

/** A code a signed-in phone approves: nothing to type with the remote. A code that runs out or is declined gives way to a new one. */
@Composable
private fun CodeStep(server: FoundServer, onDone: () -> Unit, onPassword: () -> Unit) {
    val services = LocalServices.current
    var code by remember { mutableStateOf<DeviceCode?>(null) }
    var message by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(server) {
        val client = services.store.anonymous(server.url)
        while (true) {
            try {
                val fresh = client.startDeviceCode()
                code = fresh
                var wait = fresh.interval.coerceAtLeast(1)
                var left = fresh.expiresIn
                while (left > 0) {
                    delay(wait * 1000L)
                    left -= wait
                    val poll = try {
                        client.pollDeviceCode(fresh.deviceCode)
                    } catch (e: StrataException) {
                        if (e.isConnectivity) continue else throw e // a dropped poll: again next time
                    }
                    when (poll) {
                        DeviceTokenPoll.Pending -> Unit
                        DeviceTokenPoll.SlowDown -> wait += 5
                        is DeviceTokenPoll.Approved -> {
                            services.store.signIn(server, poll.token)
                            onDone()
                            return@LaunchedEffect
                        }
                        DeviceTokenPoll.Expired -> break
                        DeviceTokenPoll.Denied -> {
                            message = "That sign-in was declined. Here's a new code."
                            break
                        }
                    }
                }
            } catch (e: StrataException) {
                message = e.message
                delay(5_000)
            }
        }
    }
    Row(Modifier.fillMaxSize().padding(horizontal = 64.dp), horizontalArrangement = Arrangement.spacedBy(56.dp), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(18.dp)) {
            Text("Sign in to ${server.info.serverName}", style = Type.title1)
            Text("Scan the code with your phone, then approve this TV. It can watch as you, but not change your account.", style = Type.body, color = Colors.ink2)
            code?.let {
                Text("Or type this code in Strata on your phone: Settings › Sign In on a TV", style = Type.callout, color = Colors.ink3)
                CodeTiles(it.displayCode)
            }
            message?.let { Text(it, style = Type.callout, color = Colors.warning) }
            StrataButton("Use Password Instead", onPassword, Modifier.pageFocus("password", first = true))
        }
        val shown = code
        Box(Modifier.size(240.dp).background(Color.White, Metrics.radius), contentAlignment = Alignment.Center) {
            if (shown == null) Spinner(color = Colors.bg) else QrCode(shown.qrUrl(server.url.toString()), 208.dp)
        }
    }
}

@Composable
private fun CodeTiles(code: String) {
    Row(Modifier.semantics { contentDescription = "Code ${code.toList().joinToString(" ")}" }, horizontalArrangement = Arrangement.spacedBy(16.dp)) {
        for (half in code.split('-')) Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            for (character in half) {
                Box(Modifier.size(40.dp, 50.dp).background(Colors.surface2, Metrics.radius).border(1.dp, Colors.hairline, Metrics.radius), contentAlignment = Alignment.Center) {
                    Text("$character", style = Type.title1.copy(fontFamily = FontFamily.Monospace))
                }
            }
        }
    }
}

@Composable
private fun QrCode(text: String, size: Dp) {
    val matrix = remember(text) {
        QRCodeWriter().encode(text, BarcodeFormat.QR_CODE, 0, 0, mapOf(EncodeHintType.ERROR_CORRECTION to ErrorCorrectionLevel.M, EncodeHintType.MARGIN to 0))
    }
    Canvas(Modifier.size(size).semantics { contentDescription = "QR code to sign in" }) {
        val module = this.size.width / matrix.width
        for (y in 0 until matrix.height) for (x in 0 until matrix.width) {
            // A hair over, so no line shows between modules.
            if (matrix[x, y]) drawRect(Color.Black, Offset(x * module, y * module), Size(module + 0.6f, module + 0.6f))
        }
    }
}

@Composable
private fun PasswordStep(server: FoundServer, onDone: () -> Unit) {
    val services = LocalServices.current
    val scope = rememberCoroutineScope()
    var login by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }
    var isBusy by remember { mutableStateOf(false) }
    fun signIn() {
        if (isBusy || login.isBlank() || password.isEmpty()) return
        isBusy = true
        error = null
        scope.launch {
            try {
                services.store.signIn(server, login, password)
                onDone()
            } catch (e: StrataException) {
                error = e.message
            }
            isBusy = false
        }
    }
    TwoSides("Sign in to ${server.info.serverName}", ServerAddress.display(server.url)) {
        Field(login, { login = it }, "Username or email", Modifier.pageFocus("login", first = true), action = ImeAction.Next)
        Field(password, { password = it }, "Password", Modifier.pageFocus("password"), isPassword = true, action = ImeAction.Go, onAction = ::signIn)
        ErrorLine(error)
        StrataButton(if (isBusy) "Signing In…" else "Sign In", ::signIn, Modifier.pageFocus("sign-in"), enabled = login.isNotBlank() && password.isNotEmpty() && !isBusy)
    }
}

/** A row of people to pick from. */
@Composable
fun Faces(title: String, detail: String?, error: String?, footer: @Composable () -> Unit, faces: androidx.compose.foundation.lazy.LazyListScope.() -> Unit) {
    Column(Modifier.fillMaxSize(), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(20.dp, Alignment.CenterVertically)) {
        Text(title, style = Type.title1)
        if (!detail.isNullOrEmpty()) Text(detail, style = Type.callout, color = Colors.ink3)
        ErrorLine(error, Modifier.widthIn(max = 560.dp))
        LazyRow(
            Modifier.focusRestorer(), horizontalArrangement = Arrangement.spacedBy(24.dp),
            contentPadding = PaddingValues(horizontal = Metrics.gutter, vertical = 12.dp), content = faces,
        )
        Row(Modifier.focusGroup(), horizontalArrangement = Arrangement.spacedBy(12.dp)) { footer() }
    }
}
