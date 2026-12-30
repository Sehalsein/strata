package com.sehalsein.strata.tv.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.focusGroup
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.nativeKeyCode
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.tv.material3.Icon
import androidx.tv.material3.Text
import com.sehalsein.strata.core.model.HouseholdSummary
import com.sehalsein.strata.core.model.LanguageName
import com.sehalsein.strata.core.net.ServerAddress
import com.sehalsein.strata.core.net.StrataException
import com.sehalsein.strata.core.store.SavedSignIn
import com.sehalsein.strata.tv.BuildConfig
import com.sehalsein.strata.tv.ui.LocalServices
import com.sehalsein.strata.tv.ui.components.ArtCard
import com.sehalsein.strata.tv.ui.components.Avatar
import com.sehalsein.strata.tv.ui.components.ErrorLine
import com.sehalsein.strata.tv.ui.components.Icons
import com.sehalsein.strata.tv.ui.components.ListRow
import com.sehalsein.strata.tv.ui.components.LocalPageFocus
import com.sehalsein.strata.tv.ui.components.LocalPageStart
import com.sehalsein.strata.tv.ui.components.Message
import com.sehalsein.strata.tv.ui.components.RescueFocus
import com.sehalsein.strata.tv.ui.components.RoundButton
import com.sehalsein.strata.tv.ui.components.Spinner
import com.sehalsein.strata.tv.ui.components.StrataButton
import com.sehalsein.strata.tv.ui.components.pageFocus
import com.sehalsein.strata.tv.ui.components.rememberPageFocus
import com.sehalsein.strata.tv.ui.imageOf
import com.sehalsein.strata.tv.ui.theme.Colors
import com.sehalsein.strata.tv.ui.theme.Metrics
import com.sehalsein.strata.tv.ui.theme.Type
import kotlinx.coroutines.launch

/** One person: their picture, their name, and a lock when a PIN is asked for. */
@Composable
fun Face(name: String, seed: String, image: String?, modifier: Modifier = Modifier, detail: String? = null, hasPin: Boolean = false, isBusy: Boolean = false, onLongClick: (() -> Unit)? = null, onClick: () -> Unit) {
    Column(Modifier.width(116.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp)) {
        ArtCard(onClick, listOfNotNull(name, detail, if (hasPin) "PIN" else null).joinToString(", "), modifier.size(104.dp), onLongClick, CircleShape) {
            Avatar(name, seed, image, 104.dp)
            if (isBusy) Box(Modifier.fillMaxSize().background(Colors.bg.copy(alpha = 0.6f)), contentAlignment = Alignment.Center) { Spinner() }
        }
        Column(horizontalAlignment = Alignment.CenterHorizontally) {
            Row(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(name, Modifier.widthIn(max = 96.dp), style = Type.label, maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (hasPin) Icon(Icons.Lock, contentDescription = null, Modifier.size(12.dp), tint = Colors.ink3)
            }
            if (detail != null) Text(detail, style = Type.footnote, color = Colors.ink3, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
}

/** "Who's watching?": everyone signed in on this TV, across servers. */
@Composable
fun WhoIsWatchingScreen(notice: String?, onAdd: () -> Unit) {
    val services = LocalServices.current
    val state by services.store.state.collectAsState()
    val scope = rememberCoroutineScope()
    var pinFor by remember { mutableStateOf<SavedSignIn?>(null) }
    var checking by remember { mutableStateOf<String?>(null) }
    var removing by remember { mutableStateOf<SavedSignIn?>(null) }
    val showsServers = state.servers.size > 1
    CompositionLocalProvider(LocalPageFocus provides rememberPageFocus()) {
        RescueFocus(LocalPageFocus.current, isUp = true)
        Faces("Who's watching?", null, notice, footer = { Text("Press and hold a profile to remove it from this TV.", style = Type.footnote, color = Colors.ink3) }) {
            itemsIndexed(state.signIns, key = { _, s -> s.id }) { i, signIn ->
                Face(
                    signIn.name, signIn.id, services.imageOf(signIn), Modifier.pageFocus(signIn.id, first = i == 0),
                    detail = if (showsServers) state.server(signIn)?.name else if (signIn.isKids) "Kids" else null,
                    hasPin = signIn.hasPin, isBusy = checking == signIn.id, onLongClick = { removing = signIn },
                ) {
                    if (checking != null) return@Face
                    checking = signIn.id
                    scope.launch {
                        // Asked of the server, as the PIN may have been set since on another device.
                        if (services.store.needsPin(signIn.id)) pinFor = signIn else services.store.switchTo(signIn.id)
                        checking = null
                    }
                }
            }
            item(key = "add") {
                Column(Modifier.width(116.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    ArtCard(onAdd, "Add Profile", Modifier.size(104.dp).pageFocus("add"), shape = CircleShape) {
                        Box(Modifier.fillMaxSize().background(Colors.surface2), contentAlignment = Alignment.Center) { Icon(Icons.Add, contentDescription = null, Modifier.size(36.dp)) }
                    }
                    Text("Add Profile", style = Type.label)
                }
            }
        }
    }
    pinFor?.let { signIn -> PinDialog(signIn, onClose = { pinFor = null }) { pinFor = null; services.store.switchTo(signIn.id) } }
    removing?.let { signIn ->
        Menu("Remove ${signIn.name} from this TV?", "The profile and its library stay on the server.", onClose = { removing = null }) {
            option("Keep") { }
            option("Remove") { services.store.remove(signIn.id) }
        }
    }
}

/** Four digits, with the remote's number keys or the pad on screen. The server checks them. */
@Composable
fun PinDialog(signIn: SavedSignIn, onClose: () -> Unit, onRight: () -> Unit) {
    val services = LocalServices.current
    val scope = rememberCoroutineScope()
    var pin by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }
    var isChecking by remember { mutableStateOf(false) }
    fun type(digit: Int) {
        if (isChecking || pin.length >= 4) return
        pin += digit
        error = null
        if (pin.length < 4) return
        isChecking = true
        scope.launch {
            try {
                services.store.verifyPin(signIn.id, pin)
                onRight()
            } catch (e: StrataException) {
                error = e.message
            }
            pin = ""
            isChecking = false
        }
    }
    Dialog(onDismissRequest = onClose, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        CompositionLocalProvider(LocalPageFocus provides rememberPageFocus()) {
            Column(
                Modifier.background(Colors.surface1, Metrics.radius).padding(28.dp).focusGroup().onPreviewKeyEvent { event ->
                    val digit = when (val code = event.key.nativeKeyCode) {
                        in android.view.KeyEvent.KEYCODE_0..android.view.KeyEvent.KEYCODE_9 -> code - android.view.KeyEvent.KEYCODE_0
                        in android.view.KeyEvent.KEYCODE_NUMPAD_0..android.view.KeyEvent.KEYCODE_NUMPAD_9 -> code - android.view.KeyEvent.KEYCODE_NUMPAD_0
                        else -> return@onPreviewKeyEvent false
                    }
                    if (event.type == KeyEventType.KeyDown) type(digit)
                    true
                },
                horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text("${signIn.name}'s PIN", style = Type.title2)
                Row(Modifier.padding(vertical = 6.dp).semantics { contentDescription = "${pin.length} of 4 digits" }, horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                    repeat(4) { Box(Modifier.size(12.dp).background(if (it < pin.length) Colors.ink else Colors.surface3, CircleShape)) }
                }
                Text(error ?: " ", Modifier.widthIn(max = 220.dp), style = Type.footnote, color = Colors.danger, textAlign = TextAlign.Center)
                for (row in listOf(listOf(1, 2, 3), listOf(4, 5, 6), listOf(7, 8, 9))) Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    for (digit in row) Digit(digit, Modifier.pageFocus("$digit", first = digit == 5), ::type)
                }
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    Box(Modifier.size(48.dp))
                    Digit(0, Modifier.pageFocus("0"), ::type)
                    RoundButton(Icons.Backspace, "Delete", { pin = pin.dropLast(1) }, Modifier.pageFocus("delete"), size = 48.dp)
                }
            }
        }
    }
}

@Composable
private fun Digit(digit: Int, modifier: Modifier, onType: (Int) -> Unit) {
    com.sehalsein.strata.tv.ui.components.Pressable({ onType(digit) }, modifier, shape = CircleShape, fill = Colors.surface3) {
        Box(Modifier.size(48.dp), contentAlignment = Alignment.Center) { Text("$digit", style = Type.title2) }
    }
}

/** An account in several households picks the one this TV watches in. */
@Composable
fun HouseholdScreen() {
    val services = LocalServices.current
    var households by remember { mutableStateOf<List<HouseholdSummary>?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var attempt by remember { mutableIntStateOf(0) }
    val act = rememberAction { error = it }
    LaunchedEffect(attempt) {
        try {
            households = services.store.households()
        } catch (e: StrataException) {
            error = e.message
        }
    }
    CompositionLocalProvider(LocalPageFocus provides rememberPageFocus()) {
        val list = households
        RescueFocus(LocalPageFocus.current, isUp = list != null || error != null)
        Column(Modifier.fillMaxSize(), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(14.dp, Alignment.CenterVertically)) {
            Text("Choose a household", style = Type.title1)
            ErrorLine(error)
            if (list == null && error == null) Spinner()
            if (list != null && list.isEmpty()) Text("This account isn't in a household yet. Ask whoever runs the server to invite it.", style = Type.callout, color = Colors.ink2)
            Column(Modifier.width(380.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                list.orEmpty().forEachIndexed { i, h -> ListRow(h.name, { act { services.store.chooseHousehold(h.id) } }, Modifier.pageFocus(h.id, first = i == 0)) }
            }
            if (error != null || list?.isEmpty() == true) StrataButton("Try Again", { error = null; attempt++ }, Modifier.pageFocus("again", first = true))
            StrataButton("Switch Profile", { services.store.deactivate() }, Modifier.pageFocus("switch"))
        }
    }
}

/** Signed in with a password an admin made up: a new one has to be chosen, which a TV is no place for. */
@Composable
fun ChooseNewPasswordScreen(signIn: SavedSignIn) {
    val services = LocalServices.current
    var error by remember { mutableStateOf<String?>(null) }
    val act = rememberAction { error = it }
    CompositionLocalProvider(LocalPageFocus provides rememberPageFocus()) {
        Column(Modifier.fillMaxSize(), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.Center) {
            Message(
                "Choose a new password first",
                "${signIn.name} signed in with a temporary password. Choose a new one in Strata on a phone or in the server's dashboard, then come back here.",
                icon = Icons.Lock, action = "I've Done That", onAction = { act { services.store.connect() } },
            )
            ErrorLine(error)
            StrataButton("Switch Profile", { services.store.deactivate() }, Modifier.pageFocus("switch"))
        }
    }
}

private val SUBTITLE_LANGUAGES = listOf("en", "es", "fr", "de", "it", "pt", "nl", "sv", "no", "da", "fi", "pl", "tr", "ru", "uk", "ar", "he", "hi", "ta", "te", "ml", "bn", "ja", "ko", "zh", "th", "vi", "id")

@Composable
fun SettingsScreen() {
    val services = LocalServices.current
    val preferences by services.preferences.state.collectAsState()
    val state by services.store.state.collectAsState()
    val active = state.active ?: return
    val server = state.server(active)
    var choosesLanguage by remember { mutableStateOf(false) }
    var signsOut by remember { mutableStateOf(false) }
    PageList(isUp = true) {
        item { PageTitle("Settings") }
        item {
            Column(Modifier.padding(start = LocalPageStart.current).width(520.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Section("Playback")
                ListRow(
                    "Play Next Episode Automatically", { services.preferences.update { it.copy(autoplayNext = !it.autoplayNext) } },
                    Modifier.pageFocus("autoplay", first = true), trailing = if (preferences.autoplayNext) "On" else "Off",
                )
                ListRow(
                    "Skip Intros Automatically", { services.preferences.update { it.copy(autoSkipIntro = !it.autoSkipIntro) } },
                    Modifier.pageFocus("skip"), trailing = if (preferences.autoSkipIntro) "On" else "Off",
                )
                ListRow(
                    "Subtitle Language", { choosesLanguage = true }, Modifier.pageFocus("subtitles"),
                    detail = "Turned on whenever a title has it", trailing = LanguageName.display(preferences.subtitleLanguage) ?: "Server's Choice",
                )
                Section("Account")
                ListRow("Switch Profile", { services.store.deactivate() }, Modifier.pageFocus("switch"), detail = active.name)
                ListRow("Sign Out", { signsOut = true }, Modifier.pageFocus("sign-out"), detail = listOfNotNull(active.username, active.household?.name).joinToString(" · "))
                Section("About")
                Text("${server?.name} · ${server?.url?.let(ServerAddress::display)} · Strata server ${server?.version.orEmpty()}", style = Type.callout, color = Colors.ink2)
                Text("Strata for Android TV ${BuildConfig.VERSION_NAME}", style = Type.callout, color = Colors.ink2)
                Text("Movie and show data from TMDB. This product uses the TMDB API but is not endorsed or certified by TMDB.", style = Type.footnote, color = Colors.ink3)
            }
        }
    }
    if (choosesLanguage) LanguageMenu(preferences.subtitleLanguage, onClose = { choosesLanguage = false }) { code -> services.preferences.update { it.copy(subtitleLanguage = code) } }
    if (signsOut) Menu("Sign ${active.name} out of this TV?", null, onClose = { signsOut = false }) {
        option("Stay Signed In") { }
        option("Sign Out") { services.store.remove(active.id) }
    }
}

@Composable
private fun Section(title: String) = Text(title.uppercase(), Modifier.padding(top = 14.dp), style = Type.eyebrow, color = Colors.ink3)

@Composable
private fun LanguageMenu(current: String?, onClose: () -> Unit, onPick: (String?) -> Unit) {
    Menu("Subtitle Language", null, onClose) {
        option("Server's Choice", isOn = current == null) { onPick(null) }
        for (code in SUBTITLE_LANGUAGES) option(LanguageName.display(code) ?: code, isOn = code == current) { onPick(code) }
    }
}
