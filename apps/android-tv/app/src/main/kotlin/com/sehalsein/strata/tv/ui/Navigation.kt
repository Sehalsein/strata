package com.sehalsein.strata.tv.ui

import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.vector.ImageVector
import com.sehalsein.strata.core.model.BrowseType
import com.sehalsein.strata.core.model.TitleRef
import com.sehalsein.strata.tv.ui.components.Icons

enum class Tab(val label: String, val icon: ImageVector) {
    Search("Search", Icons.Search),
    Home("Home", Icons.Home),
    Movies("Movies", Icons.Movie),
    Shows("Shows", Icons.Tv),
    Anime("Anime", Icons.StrawHat),
    MyList("My List", Icons.Bookmark),
    Settings("Settings", Icons.Settings),
}

/** A page opened over the tabs. */
sealed interface Route {
    data class Title(val ref: TitleRef) : Route
    data class Rail(val key: String, val title: String) : Route
    data class Genre(val type: BrowseType, val id: String, val name: String) : Route
    data class Person(val id: String) : Route
}

/** The tab and the pages open over it. Each page keeps what it loaded until it's closed. */
@Stable
class Navigator {
    class Page(val id: Int, val route: Route)

    var tab by mutableStateOf(Tab.Home)
        private set
    /** Goes up when a tab is picked, so picking the one that's open puts focus back in it. */
    var tabVisit by mutableIntStateOf(0)
        private set
    val pages = mutableStateListOf<Page>()
    private var nextId = 0
    private val kept = mutableMapOf<String, MutableMap<String, Any>>()

    fun open(route: Route) {
        // A second press while the page is opening doesn't open it twice.
        if (pages.lastOrNull()?.route != route) pages += Page(nextId++, route)
    }

    /** Closes the page on top; its key, for what else was kept under it. */
    fun back(): String? {
        val key = key(pages.removeLastOrNull() ?: return null)
        kept.remove(key)
        return key
    }

    fun select(tab: Tab) {
        this.tab = tab
        tabVisit++
    }

    fun key(page: Page) = "page-${page.id}"
    fun key(tab: Tab) = "tab-$tab"
    fun kept(page: String): MutableMap<String, Any> = kept.getOrPut(page) { mutableMapOf() }
}

val LocalNavigator = staticCompositionLocalOf { Navigator() }
