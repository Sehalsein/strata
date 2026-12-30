package com.sehalsein.strata.tv.ui.screens

import androidx.compose.animation.Crossfade
import androidx.compose.animation.core.tween
import androidx.compose.foundation.focusGroup
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.focusRestorer
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import androidx.tv.material3.Text
import com.sehalsein.strata.core.model.Formatting
import com.sehalsein.strata.core.model.Shelf
import com.sehalsein.strata.core.model.TitleCard
import com.sehalsein.strata.core.net.CachePolicy
import com.sehalsein.strata.core.net.StrataException
import com.sehalsein.strata.core.titles.PlayChoice
import com.sehalsein.strata.tv.ui.LocalKept
import com.sehalsein.strata.tv.ui.LocalNavigator
import com.sehalsein.strata.tv.ui.LocalServices
import com.sehalsein.strata.tv.ui.Route
import com.sehalsein.strata.tv.ui.components.Icons
import com.sehalsein.strata.tv.ui.components.LocalPageStart
import com.sehalsein.strata.tv.ui.components.Message
import com.sehalsein.strata.tv.ui.components.RoundButton
import com.sehalsein.strata.tv.ui.components.StrataButton
import com.sehalsein.strata.tv.ui.components.TitleLogo
import com.sehalsein.strata.tv.ui.components.pageFocus
import com.sehalsein.strata.tv.ui.components.shownWhole
import com.sehalsein.strata.tv.ui.rememberLoaded
import com.sehalsein.strata.tv.ui.theme.Colors
import com.sehalsein.strata.tv.ui.theme.Type
import kotlinx.coroutines.delay

/** Home as the server lays it out: what's featured, this person's own rails, then everyone's. */
@Composable
fun HomeScreen() {
    val services = LocalServices.current
    val kept = LocalKept.current
    val home = rememberLoaded("home") { client, policy ->
        val rails = client.home(policy)
        // This person's own rails change as they watch, so they're asked for as they are now.
        if (policy == CachePolicy.CachedOnly || rails == null) return@rememberLoaded rails
        try {
            withMine(rails, services.store.request { it.myRails() }.also { kept["mine"] = it })
        } catch (e: StrataException) {
            // The catalogue still shows without them, with their own rails as last seen.
            if (e.status in listOf(401, 403) || e.needsHousehold) throw e
            @Suppress("UNCHECKED_CAST")
            (kept["mine"] as? List<Shelf>)?.let { withMine(rails, it) } ?: rails
        }
    }
    val shelves = home.value
    PageList(isUp = home.isUp, top = 0.dp) {
        when {
            shelves != null -> {
                val featured = shelves.firstOrNull { it.isHero && it.items.isNotEmpty() }
                val rails = homeRails(shelves)
                if (featured != null) {
                    val listed = shelves.firstOrNull { it.key == Shelf.WATCHLIST }?.items.orEmpty().map { it.titleId }.toSet()
                    item(key = "hero") { Hero(featured.items, listed) }
                } else {
                    item(key = "top") { Box(Modifier.height(27.dp)) }
                }
                if (rails.isEmpty() && featured == null) {
                    item { Message("Nothing here yet", "Add media folders in your server's dashboard.", action = "Try Again", onAction = home::retry) }
                }
                shelves(rails, takesFocus = featured == null) { it.key.endsWith(":trending") }
            }
            home.error != null -> item { Message("Couldn't load Home", home.error, icon = Icons.Warning, action = "Try Again", onAction = home::retry) }
            else -> {
                item { Box(Modifier.height(HERO_HEIGHT)) }
                skeletonRails(1)
            }
        }
    }
}

/** This person's rails as they are now, in place of the ones that came with Home. */
internal fun withMine(home: List<Shelf>, mine: List<Shelf>): List<Shelf> {
    val others = home.filterNot { it.isPersonal }
    return others.filter { it.isHero } + mine + others.filterNot { it.isHero }
}

/** The rails under the hero. Continue Watching and Up Next are one: what they're part way through, then what's next. */
internal fun homeRails(home: List<Shelf>): List<Shelf> {
    val resume = home.filter { it.key == Shelf.CONTINUE_WATCHING || it.key == Shelf.UP_NEXT }
    val rails = home.filterNot { it.isHero || it.items.isEmpty() }
    val at = rails.indexOfFirst { it in resume }
    if (at < 0) return rails
    val merged = Shelf(Shelf.CONTINUE_WATCHING, "Continue Watching", Shelf.Kind.Continue, items = resume.flatMap { it.items }.distinctBy { it.key })
    return (rails - resume.toSet()).toMutableList().apply { add(at, merged) }
}

private val HERO_HEIGHT = 380.dp
private const val HERO_SECONDS = 9L

/** Featured titles, one at a time. They move on by themselves; the buttons, and focus, stay put. */
@Composable
private fun Hero(cards: List<TitleCard>, listed: Set<String>) {
    val navigator = LocalNavigator.current
    val services = LocalServices.current
    val act = rememberAction()
    var at by rememberSaveable { mutableIntStateOf(0) }
    val card = cards[at % cards.size]
    val plays = remember { mutableStateMapOf<String, PlayChoice>() }
    val changed = remember { mutableStateMapOf<String, Boolean>() }
    val isListed = changed[card.titleId] ?: (card.titleId in listed)
    val revision by services.revision.collectAsState()

    val lifecycle = LocalLifecycleOwner.current
    LaunchedEffect(at, cards.size) {
        if (cards.size < 2) return@LaunchedEffect
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            delay(HERO_SECONDS * 1000)
            at = (at + 1) % cards.size
        }
    }
    // A film in the library plays at once; the rest are asked about, once they've stayed a moment.
    LaunchedEffect(card.key, revision) {
        if (!card.isAvailable) delay(600)
        services.plays.of(card)?.let { plays[card.key] = it } ?: plays.remove(card.key)
    }

    Box(Modifier.height(HERO_HEIGHT).shownWhole()) {
        Crossfade(card.backdropUrl ?: card.posterUrl, animationSpec = tween(700), label = "hero") { Backdrop(it, HERO_HEIGHT) }
        Column(
            Modifier.align(Alignment.BottomStart).padding(start = LocalPageStart.current, bottom = 18.dp).focusRestorer().focusGroup(),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            card.eyebrow?.let { Text(it.uppercase(), style = Type.eyebrow, color = Colors.ink2) }
            TitleLogo(card.logoUrl, card.title, Type.display, 310.dp, 105.dp)
            Text(listOfNotNull(card.type.label, card.year?.toString(), Formatting.rating(card.rating)?.let { "★ $it" }).joinToString(" · "), style = Type.callout, color = Colors.ink2)
            card.overview?.takeIf { it.isNotEmpty() }?.let { Text(it, Modifier.widthIn(max = 420.dp), style = Type.callout, color = Colors.ink.copy(alpha = 0.85f), maxLines = 3, overflow = TextOverflow.Ellipsis) }
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
                val choice = plays[card.key]
                // One button whose label changes, so focus stays on it as titles come and go.
                StrataButton(
                    choice?.label ?: "Go to ${card.type.label}",
                    onClick = {
                        if (choice != null) services.play(choice, card.title, card.backdropUrl, card.logoUrl) else navigator.open(Route.Title(card.ref))
                    },
                    Modifier.pageFocus("hero/play", first = true),
                    icon = if (choice != null) Icons.Play else Icons.Info,
                )
                if (choice != null) RoundButton(Icons.Info, "About ${card.title}", { navigator.open(Route.Title(card.ref)) }, Modifier.pageFocus("hero/info"))
                RoundButton(
                    if (isListed) Icons.Check else Icons.Add, if (isListed) "In My List" else "Add to My List",
                    {
                        changed[card.titleId] = !isListed
                        act {
                            try {
                                services.setOnList(card.ref, !isListed)
                            } catch (e: StrataException) {
                                // The server didn't take it: the button says what's true again.
                                changed[card.titleId] = isListed
                                throw e
                            }
                        }
                    },
                    Modifier.pageFocus("hero/list"),
                )
                if (cards.size > 1) {
                    RoundButton(Icons.Forward, "Next title", { at = (at + 1) % cards.size }, Modifier.pageFocus("hero/next"))
                    Text("${at % cards.size + 1} / ${cards.size}", style = Type.footnote, color = Colors.ink3)
                }
            }
        }
    }
}
