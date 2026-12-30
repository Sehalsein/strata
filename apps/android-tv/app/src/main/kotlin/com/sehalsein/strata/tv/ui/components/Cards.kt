package com.sehalsein.strata.tv.ui.components

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.focusGroup
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.focusRestorer
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.tv.material3.Border
import androidx.tv.material3.ClickableSurfaceDefaults
import androidx.tv.material3.Glow
import androidx.tv.material3.Icon
import androidx.tv.material3.Surface
import androidx.tv.material3.Text
import com.sehalsein.strata.core.model.CastMember
import com.sehalsein.strata.core.model.EpisodeItem
import com.sehalsein.strata.core.model.Formatting
import com.sehalsein.strata.core.model.TitleCard
import com.sehalsein.strata.tv.ui.theme.Colors
import com.sehalsein.strata.tv.ui.theme.Metrics
import com.sehalsein.strata.tv.ui.theme.Type

/** Artwork that can be pressed: focused, it lifts, with a ring of ink a step out from the picture. */
@Composable
fun ArtCard(onClick: () -> Unit, label: String, modifier: Modifier = Modifier, onLongClick: (() -> Unit)? = null, shape: Shape = Metrics.radius, body: @Composable BoxScope.() -> Unit) {
    Surface(
        onClick = onClick,
        onLongClick = onLongClick,
        modifier = modifier.semantics { contentDescription = label },
        shape = ClickableSurfaceDefaults.shape(shape),
        colors = ClickableSurfaceDefaults.colors(containerColor = Colors.surface1, focusedContainerColor = Colors.surface1, pressedContainerColor = Colors.surface1, contentColor = Colors.ink, focusedContentColor = Colors.ink, pressedContentColor = Colors.ink),
        scale = ClickableSurfaceDefaults.scale(focusedScale = Metrics.FOCUS_SCALE),
        border = ClickableSurfaceDefaults.border(focusedBorder = Border(BorderStroke(2.5.dp, Colors.ink), inset = 4.dp, shape = shape)),
        glow = ClickableSurfaceDefaults.glow(focusedGlow = Glow(Color.Black.copy(alpha = 0.6f), 12.dp)),
    ) { body() }
}

@Composable
fun PosterCard(card: TitleCard, onClick: () -> Unit, modifier: Modifier = Modifier, width: Dp = Metrics.posterWidth, /** Its place in a ranked rail. */ rank: Int? = null) {
    // On a person's page, the part they played says more than the year.
    val caption = listOfNotNull(card.role, card.year?.toString()).joinToString(" · ")
    // Room for the ring of a focused poster, which grows over what's below it.
    Column(Modifier.width(width), verticalArrangement = Arrangement.spacedBy(15.dp)) {
        ArtCard(onClick, listOfNotNull(rank?.let { "Number $it" }, card.title, caption.ifEmpty { null }, card.badge).joinToString(", "), modifier.fillMaxWidth().aspectRatio(2f / 3f)) {
            Artwork(card.posterUrl, null, Modifier.fillMaxSize(), size = "w342", seed = card.titleId)
            if (rank != null) {
                Text("$rank", Modifier.padding(start = 8.dp), style = Type.rank)
            }
            card.badge?.let {
                Text(
                    it, Modifier.align(Alignment.BottomStart).padding(8.dp).background(Color.Black.copy(alpha = 0.55f), Metrics.pill).padding(horizontal = 8.dp, vertical = 3.dp),
                    style = Type.footnote.copy(fontWeight = FontWeight.SemiBold), maxLines = 1,
                )
            }
        }
        Column {
            Text(card.title, style = Type.footnote.copy(fontWeight = FontWeight.SemiBold), maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(caption, style = Type.footnote, color = Colors.ink3, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
}

/** What they're part way through: the title's own art and logo, and how much is left. */
@Composable
fun ContinueCard(card: TitleCard, onClick: () -> Unit, onLongClick: () -> Unit, modifier: Modifier = Modifier) {
    val line = listOfNotNull(card.episode?.code, card.remainingText).joinToString(" · ")
    ArtCard(onClick, "Play ${card.title}, $line", modifier.width(Metrics.landscapeWidth).aspectRatio(16f / 9f), onLongClick) {
        val art = card.backdropUrl ?: card.episode?.stillUrl
        Artwork(art ?: card.posterUrl, null, Modifier.fillMaxSize(), size = "w780")
        Box(Modifier.fillMaxSize().background(Brush.verticalGradient(0.3f to Color.Transparent, 1f to Color.Black.copy(alpha = 0.8f))))
        Column(Modifier.fillMaxSize().padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp, Alignment.Bottom)) {
            TitleLogo(card.logoUrl, card.title, Type.headline, Metrics.landscapeWidth * 0.55f, 44.dp)
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Icon(Icons.Play, contentDescription = null, Modifier.size(14.dp))
                card.progressFraction?.let { ProgressBar(it, Modifier.width(36.dp)) }
                Text(line, style = Type.footnote.copy(fontWeight = FontWeight.SemiBold), maxLines = 1)
            }
        }
    }
}

@Composable
fun EpisodeCard(episode: EpisodeItem, onClick: () -> Unit, onLongClick: () -> Unit, modifier: Modifier = Modifier, isBusy: Boolean = false) {
    Column(Modifier.width(220.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        ArtCard(onClick, "Episode ${episode.episode}, ${episode.name}${if (episode.isWatched) ", watched" else ""}", modifier.fillMaxWidth().aspectRatio(16f / 9f), onLongClick) {
            Artwork(episode.stillUrl, null, Modifier.fillMaxSize(), size = "w780")
            if (episode.stillUrl == null) Text("${episode.episode}", Modifier.padding(12.dp), style = Type.title1, color = Colors.ink3)
            Box(Modifier.fillMaxSize().padding(8.dp)) {
                if (episode.isWatched) {
                    Icon(Icons.Check, contentDescription = null, Modifier.align(Alignment.TopEnd).background(Color.Black.copy(alpha = 0.6f), CircleShape).padding(3.dp).size(14.dp))
                }
                if (isBusy) Spinner(Modifier.align(Alignment.Center))
                episode.progressFraction?.let { ProgressBar(it, Modifier.fillMaxWidth().align(Alignment.BottomCenter)) }
            }
        }
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Row(horizontalArrangement = Arrangement.spacedBy(5.dp), verticalAlignment = Alignment.CenterVertically) {
                if (episode.isAvailable) Box(Modifier.size(5.dp).background(Colors.local, CircleShape))
                Text(listOfNotNull("Episode ${episode.episode}", Formatting.runtime(episode.runtimeMinutes)).joinToString(" · "), style = Type.eyebrow, color = Colors.ink3, maxLines = 1)
            }
            Text(episode.name, style = Type.label, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(episode.overview, style = Type.footnote, color = Colors.ink2, maxLines = 3, overflow = TextOverflow.Ellipsis)
        }
    }
}

@Composable
fun PersonCard(person: CastMember, onClick: () -> Unit, modifier: Modifier = Modifier) {
    Column(Modifier.width(92.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
        ArtCard(onClick, listOfNotNull(person.name, person.character).joinToString(", "), modifier.size(84.dp), shape = CircleShape) {
            Artwork(person.profileUrl, person.name.split(' ').mapNotNull { it.firstOrNull()?.toString() }.take(2).joinToString(""), Modifier.fillMaxSize())
        }
        Column(horizontalAlignment = Alignment.CenterHorizontally) {
            Text(person.name, style = Type.footnote.copy(fontWeight = FontWeight.SemiBold), maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(person.character.orEmpty(), style = Type.footnote, color = Colors.ink3, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
}

/** Where a page's content starts from the left: after the sidebar's icons on a tab, at the edge elsewhere. */
val LocalPageStart = compositionLocalOf { Metrics.gutter }

/** A titled row of cards that runs off both edges of the screen. Coming back to it lands on the card it was left at. */
@Composable
fun Rail(title: String, modifier: Modifier = Modifier, items: LazyListScope.() -> Unit) {
    val start = LocalPageStart.current
    Column(modifier) {
        Text(title, Modifier.padding(start = start), style = Type.rail, color = Colors.ink.copy(alpha = 0.85f), maxLines = 1)
        LazyRow(
            state = rememberLazyListState(),
            modifier = Modifier.fillMaxWidth().focusRestorer(),
            horizontalArrangement = Arrangement.spacedBy(Metrics.cardGap),
            // Room for a focused card to lift.
            contentPadding = PaddingValues(start = start, end = Metrics.gutter, top = 14.dp, bottom = 14.dp),
            content = items,
        )
    }
}
