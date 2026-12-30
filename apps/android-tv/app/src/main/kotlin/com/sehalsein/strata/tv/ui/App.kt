package com.sehalsein.strata.tv.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.focusGroup
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.SaveableStateHolder
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusProperties
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.tv.material3.DrawerValue
import androidx.tv.material3.Icon
import androidx.tv.material3.ModalNavigationDrawer
import androidx.tv.material3.NavigationDrawerItem
import androidx.tv.material3.NavigationDrawerItemDefaults
import androidx.tv.material3.NavigationDrawerScope
import androidx.tv.material3.Text
import androidx.tv.material3.rememberDrawerState
import com.sehalsein.strata.core.model.BrowseType
import com.sehalsein.strata.core.model.TitleType
import com.sehalsein.strata.core.net.StrataException
import com.sehalsein.strata.core.store.SavedSignIn
import com.sehalsein.strata.tv.AppServices
import com.sehalsein.strata.tv.ui.components.Avatar
import com.sehalsein.strata.tv.ui.components.FocusWatch
import com.sehalsein.strata.tv.ui.components.LocalImageBase
import com.sehalsein.strata.tv.ui.components.LocalPageFocus
import com.sehalsein.strata.tv.ui.components.LocalPageStart
import com.sehalsein.strata.tv.ui.components.rememberPageFocus
import com.sehalsein.strata.tv.ui.components.returnsFocus
import com.sehalsein.strata.tv.ui.screens.BrowseScreen
import com.sehalsein.strata.tv.ui.screens.ChooseNewPasswordScreen
import com.sehalsein.strata.tv.ui.screens.ConnectFlow
import com.sehalsein.strata.tv.ui.screens.GenreScreen
import com.sehalsein.strata.tv.ui.screens.HomeScreen
import com.sehalsein.strata.tv.ui.screens.HouseholdScreen
import com.sehalsein.strata.tv.ui.screens.MovieScreen
import com.sehalsein.strata.tv.ui.screens.MyListScreen
import com.sehalsein.strata.tv.ui.screens.PersonScreen
import com.sehalsein.strata.tv.ui.screens.RailScreen
import com.sehalsein.strata.tv.ui.screens.SearchScreen
import com.sehalsein.strata.tv.ui.screens.SettingsScreen
import com.sehalsein.strata.tv.ui.screens.ShowScreen
import com.sehalsein.strata.tv.ui.screens.WhoIsWatchingScreen
import com.sehalsein.strata.tv.ui.theme.Colors
import com.sehalsein.strata.tv.ui.theme.Metrics
import com.sehalsein.strata.tv.ui.theme.StrataTheme
import com.sehalsein.strata.tv.ui.theme.Type
import com.sehalsein.strata.tv.ui.watch.WatchScreen

/** The whole app: connecting, choosing who's watching, or the library, and the player over any of it. */
@Composable
fun StrataApp(services: AppServices) {
    val state by services.store.state.collectAsState()
    val watching by services.watching.collectAsState()
    var notice by remember { mutableStateOf<String?>(null) }
    /** Until the way in is finished: a profile that joined can still have its PIN to enter. */
    var isAdding by remember { mutableStateOf(state.signIns.isEmpty()) }
    LaunchedEffect(state.signIns.isEmpty()) { if (state.signIns.isEmpty()) isAdding = true }

    // At launch and on every switch: find the server, check the session, bring the account up to date.
    LaunchedEffect(state.activeId) {
        if (state.activeId == null) return@LaunchedEffect
        notice = null
        try {
            services.store.connect()
        } catch (e: StrataException) {
            notice = e.message
        }
    }

    StrataTheme {
        CompositionLocalProvider(LocalServices provides services, LocalImageBase provides { url -> services.store.client?.resolve(url) ?: url.takeIf { it.startsWith("http") } }) {
            FocusWatch(Modifier.fillMaxSize().background(Colors.bg)) {
                val active = state.active
                // Kept while the player is up, so what was open is still there after. Another account
                // or household starts afresh: nothing carries over.
                val owner = "${active?.id}/${active?.household?.id}"
                val navigator = remember(owner) { Navigator() }
                val saved = key(owner) { rememberSaveableStateHolder() }
                when {
                    watching != null -> WatchScreen(watching!!, onClose = services::closePlayer)
                    isAdding -> ConnectFlow(
                        notice = notice, canCancel = state.signIns.isNotEmpty(),
                        onDone = { isAdding = false },
                    )
                    active == null -> WhoIsWatchingScreen(notice, onAdd = { isAdding = true })
                    active.mustChangePassword -> ChooseNewPasswordScreen(active)
                    active.household == null -> HouseholdScreen()
                    else -> Library(active, navigator, saved)
                }
            }
        }
    }
}

@Composable
private fun Library(active: SavedSignIn, navigator: Navigator, saved: SaveableStateHolder) {
    CompositionLocalProvider(LocalNavigator provides navigator) {
        val page = navigator.pages.lastOrNull()
        if (page == null) {
            Tabs(navigator, active) { tab, entry ->
                saved.SaveableStateProvider(navigator.key(tab)) { TabPage(navigator, tab, entry) }
            }
        } else {
            BackHandler { navigator.back()?.let(saved::removeState) }
            val id = navigator.key(page)
            saved.SaveableStateProvider(id) {
                CompositionLocalProvider(LocalKept provides navigator.kept(id), LocalPageFocus provides rememberPageFocus()) { RoutePage(page.route) }
            }
        }
    }
}

@Composable
private fun TabPage(navigator: Navigator, tab: Tab, entry: FocusRequester) {
    val focus = rememberPageFocus()
    val visit = navigator.tabVisit
    var seen by remember { mutableStateOf(visit) }
    LaunchedEffect(visit) {
        if (seen != visit) focus.reset()
        seen = visit
    }
    CompositionLocalProvider(LocalKept provides navigator.kept(navigator.key(tab)), LocalPageFocus provides focus, LocalPageStart provides Metrics.sidebar + 16.dp) {
        // Coming back from the sidebar lands where the page was left.
        Box(Modifier.fillMaxSize().focusRequester(entry).returnsFocus(focus)) {
            when (tab) {
                Tab.Search -> SearchScreen()
                Tab.Home -> HomeScreen()
                Tab.Movies -> BrowseScreen(BrowseType.Movie)
                Tab.Shows -> BrowseScreen(BrowseType.Show)
                Tab.Anime -> BrowseScreen(BrowseType.Anime)
                Tab.MyList -> MyListScreen()
                Tab.Settings -> SettingsScreen()
            }
        }
    }
}

@Composable
private fun RoutePage(route: Route) {
    when (route) {
        is Route.Title -> if (route.ref.type == TitleType.Movie) MovieScreen(route.ref) else ShowScreen(route.ref)
        is Route.Rail -> RailScreen(route)
        is Route.Genre -> GenreScreen(route)
        is Route.Person -> PersonScreen(route.id)
    }
}

/**
 * A tab's page with Android TV's own navigation drawer beside it: icons until focus is in it,
 * then names over the page, like the Apple TV app's sidebar. Back goes to the drawer, then to
 * Home, then out of the app, so it never leaves by surprise.
 */
@Composable
private fun Tabs(navigator: Navigator, active: SavedSignIn, content: @Composable (Tab, FocusRequester) -> Unit) {
    val services = LocalServices.current
    val drawer = rememberDrawerState(DrawerValue.Closed)
    val isOpen = drawer.currentValue == DrawerValue.Open
    val current = remember { FocusRequester() }
    val page = remember { FocusRequester() }
    BackHandler(enabled = !isOpen) { current.requestFocus() }
    BackHandler(enabled = isOpen && navigator.tab != Tab.Home) { navigator.select(Tab.Home) }

    ModalNavigationDrawer(
        drawerState = drawer,
        scrimBrush = Brush.horizontalGradient(0.22f to Colors.bg, 0.45f to Colors.bg.copy(alpha = 0.8f), 1f to Colors.bg.copy(alpha = 0.3f)),
        drawerContent = {
            Column(
                Modifier.fillMaxHeight().background(if (isOpen) Color.Transparent else Colors.bg.copy(alpha = 0.55f))
                    // Into the drawer means the tab that's open, whichever icon is nearest.
                    .focusProperties { onEnter = { current.requestFocus() } }
                    .focusGroup()
                    .padding(horizontal = (Metrics.sidebar - NavigationDrawerItemDefaults.CollapsedDrawerItemWidth) / 2, vertical = 27.dp),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                // Said outright: the page runs under the drawer to the screen's edge, so it isn't to
                // the right of anything, and a search in that direction doesn't find it.
                val leave = Modifier.focusProperties { right = page }
                DrawerItem(active.name, selected = false, { services.store.deactivate() }, leave, "${active.name}. Switch profile") {
                    Avatar(active.name, active.id, services.imageOf(active), NavigationDrawerItemDefaults.IconSize)
                }
                Spacer(Modifier.height(6.dp))
                for (tab in Tab.entries) {
                    if (tab == Tab.Settings) Spacer(Modifier.weight(1f))
                    val selected = tab == navigator.tab
                    DrawerItem(tab.label, selected, { navigator.select(tab) }, if (selected) leave.focusRequester(current) else leave) { Icon(tab.icon, contentDescription = null) }
                }
            }
        },
    ) {
        key(navigator.tab) { content(navigator.tab, page) }
    }
}

@Composable
private fun NavigationDrawerScope.DrawerItem(text: String, selected: Boolean, onClick: () -> Unit, modifier: Modifier, label: String = text, icon: @Composable () -> Unit) {
    NavigationDrawerItem(
        selected, onClick, icon, modifier.semantics { contentDescription = label },
        shape = NavigationDrawerItemDefaults.shape(Metrics.radius),
        colors = NavigationDrawerItemDefaults.colors(
            contentColor = Colors.ink2, inactiveContentColor = Colors.ink2,
            selectedContainerColor = Colors.overArt, selectedContentColor = Colors.ink,
            focusedContainerColor = Colors.accent, focusedContentColor = Colors.onAccent,
            focusedSelectedContainerColor = Colors.accent, focusedSelectedContentColor = Colors.onAccent,
            pressedContainerColor = Colors.ink2, pressedContentColor = Colors.onAccent,
        ),
    ) { Text(text, style = Type.label, maxLines = 1, overflow = TextOverflow.Ellipsis) }
}

/** A profile's picture at its server's address. */
fun AppServices.imageOf(signIn: SavedSignIn): String? =
    signIn.image?.let { path -> store.state.value.server(signIn)?.url?.resolve(path)?.toString() }
