package com.sehalsein.strata.tv.ui.screens

import androidx.compose.foundation.focusGroup
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.focusRestorer
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import com.sehalsein.strata.core.model.BrowseType
import com.sehalsein.strata.core.model.Genre
import com.sehalsein.strata.core.model.Shelf
import com.sehalsein.strata.core.model.TitleCard
import com.sehalsein.strata.core.model.TitleType
import com.sehalsein.strata.core.net.CachePolicy
import com.sehalsein.strata.core.net.StrataException
import com.sehalsein.strata.tv.ui.Loaded
import com.sehalsein.strata.tv.ui.LocalNavigator
import com.sehalsein.strata.tv.ui.LocalServices
import com.sehalsein.strata.tv.ui.Route
import com.sehalsein.strata.tv.ui.components.Chip
import com.sehalsein.strata.tv.ui.components.Field
import com.sehalsein.strata.tv.ui.components.Icons
import com.sehalsein.strata.tv.ui.components.LocalPageStart
import com.sehalsein.strata.tv.ui.components.Message
import com.sehalsein.strata.tv.ui.components.pageFocus
import com.sehalsein.strata.tv.ui.rememberLoaded
import com.sehalsein.strata.tv.ui.theme.Metrics
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.ui.Alignment
import com.sehalsein.strata.tv.ui.components.Spinner
import kotlinx.coroutines.delay

/** Movies, Shows or Anime: its genres, then its rails. */
@Composable
fun BrowseScreen(type: BrowseType) {
    val navigator = LocalNavigator.current
    val rails = rememberLoaded("rails") { client, policy -> client.rails(type, policy) }
    val genres = rememberLoaded<List<Genre>>("genres") { client, policy -> if (policy == CachePolicy.CachedOnly) null else client.genres(type) }
    RailsPage(type.label, rails) {
        val all = genres.value.orEmpty()
        if (all.isNotEmpty()) {
            LazyRow(
                Modifier.fillMaxWidth().focusRestorer(), horizontalArrangement = Arrangement.spacedBy(6.dp),
                // The first label lines up with the page's text, past its own padding.
                contentPadding = PaddingValues(start = LocalPageStart.current - 16.dp, end = Metrics.gutter, top = 4.dp, bottom = 4.dp),
            ) {
                items(all, key = { it.id }) { genre ->
                    Chip(genre.name, selected = false, { navigator.open(Route.Genre(type, genre.id, genre.name)) }, Modifier.pageFocus("genre/${genre.id}"))
                }
            }
        }
    }
}

@Composable
fun GenreScreen(route: Route.Genre) {
    val rails = rememberLoaded("rails") { client, policy -> client.genreRails(route.type, route.id, policy) }
    RailsPage(route.name, rails)
}

@Composable
private fun RailsPage(title: String, rails: Loaded<List<Shelf>>, header: @Composable () -> Unit = {}) {
    val shelves = rails.value?.filter { it.items.isNotEmpty() }
    PageList(isUp = rails.isUp) {
        item(key = "title") { PageTitle(title) }
        item(key = "header") { header() }
        when {
            shelves != null && shelves.isEmpty() -> item { Message("Nothing here yet", "The server has no titles for this.") }
            shelves != null -> shelves(shelves, takesFocus = true)
            rails.error != null -> item { Message("Couldn't load $title", rails.error, icon = Icons.Warning, action = "Try Again", onAction = rails::retry) }
            else -> skeletonRails()
        }
    }
}

/** A rail in full. */
@Composable
fun RailScreen(route: Route.Rail) {
    val rail = rememberLoaded("rail") { client, policy -> client.rail(route.key, policy) }
    CardsPage(route.title, rail, rail.value?.items, "Nothing here yet", null)
}

@Composable
fun MyListScreen() {
    val list = rememberLoaded<List<TitleCard>>("list") { client, policy -> if (policy == CachePolicy.CachedOnly) null else client.watchlist() }
    CardsPage("My List", list, list.value, "Your list is empty", "Add movies and shows from their pages to find them here.")
}

@Composable
private fun CardsPage(title: String, loaded: Loaded<*>, cards: List<TitleCard>?, empty: String, emptyText: String?) {
    when {
        cards != null && cards.isNotEmpty() -> PosterGrid(title, cards)
        cards != null -> PageList(isUp = true) {
            item { PageTitle(title) }
            item { Message(empty, emptyText, icon = Icons.Bookmark) }
        }
        loaded.error != null -> PageList(isUp = true) {
            item { PageTitle(title) }
            item { Message("Couldn't load $title", loaded.error, icon = Icons.Warning, action = "Try Again", onAction = loaded::retry) }
        }
        else -> PageSpinner()
    }
}

/** Searches as you type, once you've stopped for a moment. */
@Composable
fun SearchScreen() {
    val services = LocalServices.current
    var query by rememberSaveable { mutableStateOf("") }
    var results by remember { mutableStateOf<List<TitleCard>?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var isSearching by remember { mutableStateOf(false) }
    LaunchedEffect(query) {
        error = null
        if (query.isBlank()) {
            results = null
            isSearching = false
            return@LaunchedEffect
        }
        if (results != null) delay(350)
        isSearching = true
        try {
            results = services.store.request { it.search(query) }
        } catch (e: StrataException) {
            results = null
            error = e.message
        }
        isSearching = false
    }
    PageList(isUp = true) {
        item(key = "field") {
            Box(Modifier.padding(start = LocalPageStart.current, end = Metrics.gutter)) {
                Field(query, { query = it }, "Search", Modifier.pageFocus("query", first = true), placeholder = "Movies, shows and anime", action = ImeAction.Search)
            }
        }
        val found = results
        when {
            error != null -> item { Message("Search didn't work", error, icon = Icons.Warning) }
            found == null && isSearching -> item { Box(Modifier.fillMaxSize().padding(64.dp), contentAlignment = Alignment.Center) { Spinner() } }
            found != null && found.isEmpty() -> item { Message("No results for “${query.trim()}”", "Check the spelling, or try another title.", icon = Icons.Search) }
            found != null -> shelves(
                listOf(TitleType.Movie to "Movies", TitleType.Show to "Shows")
                    .map { (type, title) -> Shelf("local:$type", title, items = found.filter { it.type == type }) }
                    // What matches best leads.
                    .filter { it.items.isNotEmpty() }.sortedBy { it.items.first().type != found.first().type },
                takesFocus = false,
            )
        }
    }
}

@Composable
fun PersonScreen(id: String) {
    val person = rememberLoaded("person") { client, policy -> if (policy == CachePolicy.CachedOnly) null else client.person(id) }
    val value = person.value
    PageList(isUp = person.isUp) {
        when {
            value != null -> {
                item { PersonHeader(value) }
                shelves(
                    listOf(Shelf("local:movies", "Movies", items = value.movies), Shelf("local:shows", "Shows", items = value.shows)).filter { it.items.isNotEmpty() },
                    takesFocus = true,
                )
            }
            person.error != null -> item { Message("Couldn't load this page", person.error, icon = Icons.Warning, action = "Try Again", onAction = person::retry) }
            else -> skeletonRails()
        }
    }
}
