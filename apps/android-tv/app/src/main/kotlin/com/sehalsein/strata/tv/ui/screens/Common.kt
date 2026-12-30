package com.sehalsein.strata.tv.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.focusGroup
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.itemsIndexed
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.tv.material3.Text
import com.sehalsein.strata.core.model.Shelf
import com.sehalsein.strata.core.model.TitleCard
import com.sehalsein.strata.core.net.StrataException
import com.sehalsein.strata.core.playback.PlaybackMeta
import com.sehalsein.strata.core.playback.WatchRequest
import com.sehalsein.strata.core.titles.PlayChoice
import com.sehalsein.strata.tv.AppServices
import com.sehalsein.strata.tv.ui.LocalNavigator
import com.sehalsein.strata.tv.ui.LocalServices
import com.sehalsein.strata.tv.ui.Route
import com.sehalsein.strata.tv.ui.components.Artwork
import com.sehalsein.strata.tv.ui.components.ContinueCard
import com.sehalsein.strata.tv.ui.components.ListRow
import com.sehalsein.strata.tv.ui.components.LocalPageFocus
import com.sehalsein.strata.tv.ui.components.LocalPageStart
import com.sehalsein.strata.tv.ui.components.PosterCard
import com.sehalsein.strata.tv.ui.components.Pressable
import com.sehalsein.strata.tv.ui.components.Rail
import com.sehalsein.strata.tv.ui.components.RescueFocus
import com.sehalsein.strata.tv.ui.components.Spinner
import com.sehalsein.strata.tv.ui.components.pageFocus
import com.sehalsein.strata.tv.ui.components.rememberPageFocus
import com.sehalsein.strata.tv.ui.theme.Colors
import com.sehalsein.strata.tv.ui.theme.Metrics
import com.sehalsein.strata.tv.ui.theme.Type
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

/** A page's vertical scroll of rails. [isUp]: its content is there, so something should have focus. */
@Composable
fun PageList(isUp: Boolean, top: Dp = 27.dp, content: LazyListScope.() -> Unit) {
    RescueFocus(LocalPageFocus.current, isUp)
    LazyColumn(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(Metrics.railGap - 14.dp), contentPadding = PaddingValues(top = top, bottom = 48.dp), content = content)
}

@Composable
fun PageTitle(text: String, modifier: Modifier = Modifier) {
    Text(text, modifier.padding(start = LocalPageStart.current, end = Metrics.gutter, top = 8.dp, bottom = 4.dp), style = Type.title1)
}

@Composable
fun PageSpinner() = Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { Spinner() }

/** Grey cards where a page's rails will be. */
fun LazyListScope.skeletonRails(count: Int = 3) = items(count) {
    Column(Modifier.padding(start = LocalPageStart.current), verticalArrangement = Arrangement.spacedBy(14.dp)) {
        Box(Modifier.width(150.dp).height(16.dp).clip(Metrics.radiusSmall).background(Colors.surface2))
        Row(horizontalArrangement = Arrangement.spacedBy(Metrics.cardGap)) {
            repeat(8) { Box(Modifier.width(Metrics.posterWidth).height(Metrics.posterWidth * 1.5f).clip(Metrics.radius).background(Colors.surface1)) }
        }
    }
}

/** The server's rails. The first card of the first takes focus when nothing above them does. */
fun LazyListScope.shelves(shelves: List<Shelf>, takesFocus: Boolean, ranked: (Shelf) -> Boolean = { false }) {
    itemsIndexed(shelves, key = { _, shelf -> shelf.key }) { index, shelf -> ShelfRail(shelf, first = takesFocus && index == 0, ranked = ranked(shelf)) }
}

@Composable
fun ShelfRail(shelf: Shelf, first: Boolean = false, /** What's trending: the first ten carry their place. */ ranked: Boolean = false) {
    val navigator = LocalNavigator.current
    val services = LocalServices.current
    var menu by remember { mutableStateOf<TitleCard?>(null) }
    Rail(shelf.title) {
        itemsIndexed(shelf.items, key = { _, card -> card.key }) { index, card ->
            val focus = Modifier.pageFocus("${shelf.key}/${card.key}", first && index == 0)
            if (shelf.kind == Shelf.Kind.Continue) {
                ContinueCard(card, onClick = { services.resume(card) ?: navigator.open(Route.Title(card.ref)) }, onLongClick = { menu = card }, modifier = focus)
            } else {
                PosterCard(card, onClick = { navigator.open(Route.Title(card.ref)) }, modifier = focus, rank = (index + 1).takeIf { ranked && it <= 10 })
            }
        }
        if (shelf.kind == Shelf.Kind.Titles && !shelf.key.startsWith("local:")) {
            item(key = "all") {
                Pressable({ navigator.open(Route.Rail(shelf.key, shelf.title)) }, Modifier.width(Metrics.posterWidth).height(Metrics.posterWidth * 1.5f).pageFocus("${shelf.key}/all"), shape = Metrics.radius, fill = Colors.surface1) {
                    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { Text("See All", style = Type.label) }
                }
            }
        }
    }
    menu?.let { card -> ContinueMenu(card) { menu = null } }
}

/** What a long press on a Continue Watching card offers. */
@Composable
private fun ContinueMenu(card: TitleCard, onClose: () -> Unit) {
    val navigator = LocalNavigator.current
    val services = LocalServices.current
    val act = rememberAction()
    val target = card.playbackTarget
    Menu(card.title, card.episode?.let { listOf(it.code, it.name).filter(String::isNotEmpty).joinToString(" · ") }, onClose) {
        option(if (card.episode != null) "Go to Show" else "Go to Movie") { navigator.open(Route.Title(card.ref)) }
        if (target != null) {
            option("Play from Beginning") { services.resume(card, startMs = 0) }
            option("Mark as Watched") { act { services.setWatched(target, true) } }
        }
        option("Remove from Continue Watching") { act { services.hideFromContinue(card.ref) } }
    }
}

class MenuScope {
    internal val options = mutableListOf<Triple<String, Boolean, () -> Unit>>()
    fun option(label: String, isOn: Boolean = false, action: () -> Unit) {
        options += Triple(label, isOn, action)
    }
}

/** A short list over the page. Back closes it. */
@Composable
fun Menu(title: String, detail: String?, onClose: () -> Unit, build: MenuScope.() -> Unit) {
    val options = MenuScope().apply(build).options
    Dialog(onDismissRequest = onClose, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        val focus = rememberPageFocus()
        CompositionLocalProvider(LocalPageFocus provides focus) {
            Column(
                Modifier.widthIn(max = 380.dp).heightIn(max = 440.dp).background(Colors.surface1, Metrics.radius).padding(horizontal = 20.dp).verticalScroll(rememberScrollState()).padding(vertical = 20.dp).focusGroup(),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(title, style = Type.title2, maxLines = 2, overflow = TextOverflow.Ellipsis)
                if (!detail.isNullOrEmpty()) Text(detail, style = Type.footnote, color = Colors.ink3, maxLines = 2)
                options.forEachIndexed { i, (label, isOn, action) ->
                    ListRow(
                        label, { onClose(); action() }, Modifier.pageFocus("option-$i", first = isOn || (i == 0 && options.none { it.second })), isOn = isOn,
                    )
                }
            }
        }
    }
}

/** A page of posters. */
@Composable
fun PosterGrid(title: String, cards: List<TitleCard>, header: (@Composable () -> Unit)? = null) {
    val navigator = LocalNavigator.current
    RescueFocus(LocalPageFocus.current, isUp = true)
    LazyVerticalGrid(
        GridCells.Adaptive(Metrics.posterWidth),
        Modifier.fillMaxSize(),
        contentPadding = PaddingValues(start = LocalPageStart.current, end = Metrics.gutter, top = 27.dp, bottom = 48.dp),
        horizontalArrangement = Arrangement.spacedBy(Metrics.cardGap), verticalArrangement = Arrangement.spacedBy(24.dp),
    ) {
        item(span = { GridItemSpan(maxLineSpan) }) {
            Column { Text(title, Modifier.padding(vertical = 8.dp), style = Type.title1); header?.invoke() }
        }
        itemsIndexed(cards, key = { _, card -> card.key }) { index, card ->
            PosterCard(card, onClick = { navigator.open(Route.Title(card.ref)) }, modifier = Modifier.pageFocus(card.key, first = index == 0), width = Dp.Unspecified)
        }
    }
}

/** Art behind a page's top, fading into the page. */
@Composable
fun Backdrop(url: String?, height: Dp, modifier: Modifier = Modifier) {
    Box(modifier.fillMaxWidth().height(height)) {
        if (url != null) Artwork(url, null, Modifier.fillMaxHeight().fillMaxWidth(), size = "original")
        Box(Modifier.fillMaxSize().background(Brush.horizontalGradient(0f to Colors.bg.copy(alpha = 0.85f), 0.65f to Color.Transparent)))
        Box(Modifier.fillMaxSize().background(Brush.verticalGradient(0.35f to Color.Transparent, 0.75f to Colors.bg.copy(alpha = 0.75f), 1f to Colors.bg)))
    }
}

/** Runs something the server has to do for a press; a failure is said by the page's own state, not a crash. */
@Composable
fun rememberAction(onError: (String) -> Unit = {}): (suspend () -> Unit) -> Unit {
    val scope: CoroutineScope = LocalServices.current.scope
    val failed by rememberUpdatedState(onError)
    return remember(scope) {
        { work ->
            scope.launch {
                try {
                    work()
                } catch (e: StrataException) {
                    failed(e.message)
                }
            }
        }
    }
}

/** Plays what a Continue Watching card is part way through; null when it isn't one that plays. */
fun AppServices.resume(card: TitleCard, startMs: Long? = null): Unit? {
    val target = card.playbackTarget ?: return null
    val subtitle = card.episode?.let { listOf(it.code, it.name).filter(String::isNotEmpty).joinToString(" · ") } ?: card.year?.toString()
    return watch(WatchRequest(target, PlaybackMeta(card.title, subtitle, card.backdropUrl ?: card.posterUrl, card.logoUrl), startMs = startMs))
}

fun AppServices.play(choice: PlayChoice, title: String, artworkUrl: String?, logoUrl: String?, startMs: Long? = null) =
    watch(WatchRequest(choice.target, PlaybackMeta(title, choice.subtitle, artworkUrl, logoUrl), choice.candidateId, startMs = startMs))
