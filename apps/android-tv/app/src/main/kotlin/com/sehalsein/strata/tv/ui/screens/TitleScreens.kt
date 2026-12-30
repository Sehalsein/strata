package com.sehalsein.strata.tv.ui.screens

import androidx.compose.foundation.focusGroup
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.focusRestorer
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.tv.material3.Text
import com.sehalsein.strata.core.model.CastMember
import com.sehalsein.strata.core.model.EpisodeItem
import com.sehalsein.strata.core.model.ExternalRatings
import com.sehalsein.strata.core.model.Formatting
import com.sehalsein.strata.core.model.PersonDetail
import com.sehalsein.strata.core.model.PlaybackTarget
import com.sehalsein.strata.core.model.Shelf
import com.sehalsein.strata.core.model.ShowDetail
import com.sehalsein.strata.core.model.TitleCard
import com.sehalsein.strata.core.model.TitleRef
import com.sehalsein.strata.core.model.WatchProgress
import com.sehalsein.strata.core.playback.PlaybackMeta
import com.sehalsein.strata.core.playback.WatchRequest
import com.sehalsein.strata.core.titles.PlayOptions
import com.sehalsein.strata.core.titles.Plays
import com.sehalsein.strata.tv.ui.LocalNavigator
import com.sehalsein.strata.tv.ui.LocalServices
import com.sehalsein.strata.tv.ui.Route
import com.sehalsein.strata.tv.ui.components.Artwork
import com.sehalsein.strata.tv.ui.components.Badge
import com.sehalsein.strata.tv.ui.components.Chip
import com.sehalsein.strata.tv.ui.components.EpisodeCard
import com.sehalsein.strata.tv.ui.components.ErrorLine
import com.sehalsein.strata.tv.ui.components.Icons
import com.sehalsein.strata.tv.ui.components.LocalPageStart
import com.sehalsein.strata.tv.ui.components.Message
import com.sehalsein.strata.tv.ui.components.PersonCard
import com.sehalsein.strata.tv.ui.components.ProgressBar
import com.sehalsein.strata.tv.ui.components.Rail
import com.sehalsein.strata.tv.ui.components.RoundButton
import com.sehalsein.strata.tv.ui.components.Spinner
import com.sehalsein.strata.tv.ui.components.StrataButton
import com.sehalsein.strata.tv.ui.components.TitleLogo
import com.sehalsein.strata.tv.ui.components.pageFocus
import com.sehalsein.strata.tv.ui.components.shownWhole
import com.sehalsein.strata.tv.ui.rememberLoaded
import com.sehalsein.strata.tv.ui.theme.Colors
import com.sehalsein.strata.tv.ui.theme.Metrics
import com.sehalsein.strata.tv.ui.theme.Type
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch

@Composable
fun MovieScreen(ref: TitleRef) {
    val services = LocalServices.current
    val page = rememberLoaded("title") { client, policy -> client.movie(ref, policy) }
    val movie = page.value
    // From the library at once; the server is asked what else there is.
    var options by remember { mutableStateOf<PlayOptions?>(null) }
    LaunchedEffect(movie) { if (movie != null) options = services.plays.of(movie) }
    var showSources by remember { mutableStateOf(false) }

    PageList(isUp = page.isUp, top = 0.dp) {
        if (movie == null) return@PageList pageState(page.error, page::retry)
        val play = options ?: Plays.fromLibrary(movie)
        item(key = "hero") {
            TitleHero(
                movie.backdropUrl ?: movie.posterUrl, movie.logoUrl, movie.title, movie.tagline, movie.overview,
                listOfNotNull(movie.genres.take(2).joinToString(", ").ifEmpty { null }, movie.year?.toString(), Formatting.runtime(movie.runtimeMinutes)),
                movie.certification, movie.ratings, movie.rating, play,
                credits = listOfNotNull(
                    movie.cast.take(3).joinToString(", ") { it.name }.ifEmpty { null }?.let { "Starring" to it },
                    movie.directors.joinToString(", ").ifEmpty { null }?.let { "Director" to it },
                ),
            ) {
                PlayButton(play, movie.progress?.takeIf { it.isResumable }) { startMs -> play.choice?.let { services.play(it, movie.title, movie.backdropUrl, movie.logoUrl, startMs) } }
                ListButton(ref, movie.inWatchlist)
                WatchedButton(movie.target, movie.progress?.completed == true)
                if (play.sources.isNotEmpty() || play.asked) SourcesButton(play) { showSources = true }
            }
        }
        castRail(movie.cast)
        shelves(listOf(related(movie.related), more(movie.recommendations)).filter { it.items.isNotEmpty() }, takesFocus = false)
    }
    if (showSources && movie != null) {
        SourcePicker(movie.target, movie.title, options?.sources.orEmpty(), onClose = { showSources = false }) { candidate ->
            services.watch(WatchRequest(movie.target, PlaybackMeta(movie.title, movie.year?.toString(), movie.backdropUrl, movie.logoUrl), candidate.id, picked = true))
        }
    }
}

@Composable
fun ShowScreen(ref: TitleRef) {
    val services = LocalServices.current
    val act = rememberAction()
    val page = rememberLoaded("title") { client, policy -> client.show(ref, policy) }
    val show = page.value
    var options by remember { mutableStateOf<PlayOptions?>(null) }
    LaunchedEffect(show) { if (show != null) options = services.plays.of(show) }
    var sourcesFor by remember { mutableStateOf<Pair<PlaybackTarget, String>?>(null) }
    var picked by rememberSaveable { mutableIntStateOf(-1) }
    val season = if (picked >= 0) picked else show?.openingSeason
    var busy by remember { mutableStateOf<String?>(null) }
    var problem by remember { mutableStateOf<String?>(null) }
    var menu by remember { mutableStateOf<EpisodeItem?>(null) }

    fun request(target: PlaybackTarget, subtitle: String, show: ShowDetail, art: String?) =
        WatchRequest(target, PlaybackMeta(show.title, subtitle, art ?: show.backdropUrl, show.logoUrl))

    // The page's own, one at a time: leaving it, or picking another, mustn't start this one later.
    val scope = rememberCoroutineScope()
    val asking = remember { mutableStateOf<Job?>(null) }
    fun play(episode: EpisodeItem, show: ShowDetail) {
        asking.value?.cancel()
        asking.value = scope.launch {
            busy = episode.code
            problem = null
            val choice = services.plays.of(episode, show.ref)
            busy = null
            if (choice == null) problem = "There's nothing to play ${episode.code} from yet."
            else services.watch(request(choice.target, choice.subtitle.orEmpty(), show, episode.stillUrl).copy(candidateId = choice.candidateId))
        }
    }

    PageList(isUp = page.isUp, top = 0.dp) {
        if (show == null) return@PageList pageState(page.error, page::retry)
        val play = options ?: Plays.fromLibrary(show)
        item(key = "hero") {
            val seasons = show.seasons.count { !it.isSpecials }
            TitleHero(
                show.backdropUrl ?: show.posterUrl, show.logoUrl, show.title, show.tagline, show.overview,
                listOfNotNull(show.genres.take(2).joinToString(", ").ifEmpty { null }, show.yearRangeText, if (seasons > 0) "$seasons ${if (seasons == 1) "Season" else "Seasons"}" else null),
                show.certification, show.ratings, show.rating, play,
                credits = listOfNotNull(show.cast.take(3).joinToString(", ") { it.name }.ifEmpty { null }?.let { "Starring" to it }),
            ) {
                PlayButton(play, null) { startMs -> play.choice?.let { services.play(it, show.title, show.backdropUrl, show.logoUrl, startMs) } }
                ListButton(ref, show.inWatchlist)
                val next = show.upNextTarget
                if (next != null && (play.sources.isNotEmpty() || play.asked)) SourcesButton(play) { sourcesFor = next to show.upNext!!.code }
            }
        }
        if (show.seasons.isNotEmpty() && season != null) {
            item(key = "seasons") {
                Column {
                    if (show.seasons.size > 1) {
                        LazyRow(
                            Modifier.fillMaxWidth().focusRestorer(), horizontalArrangement = Arrangement.spacedBy(6.dp),
                            contentPadding = PaddingValues(start = LocalPageStart.current - 16.dp, end = Metrics.gutter),
                        ) {
                            items(show.orderedSeasons, key = { it.season }) { s ->
                                Chip(s.name, selected = s.season == season, { picked = s.season }, Modifier.pageFocus("season/${s.season}"))
                            }
                        }
                    }
                    ErrorLine(problem, Modifier.padding(start = LocalPageStart.current, top = 8.dp))
                    Episodes(show, season, busy, onPlay = { play(it, show) }, onMenu = { menu = it })
                }
            }
        }
        castRail(show.cast)
        shelves(listOf(related(show.related), more(show.recommendations)).filter { it.items.isNotEmpty() }, takesFocus = false)
    }

    val episode = menu
    if (episode != null && show != null) {
        Menu("${episode.code} · ${episode.name}", null, onClose = { menu = null }) {
            option("Play") { play(episode, show) }
            option(if (episode.isWatched) "Mark as Unwatched" else "Mark as Watched") { act { services.setWatched(episode.target(ref), !episode.isWatched) } }
            option("Choose Source") { sourcesFor = episode.target(ref) to "${episode.code} · ${episode.name}" }
        }
    }
    sourcesFor?.let { (target, name) ->
        if (show == null) return@let
        SourcePicker(target, "${show.title} · $name", if (target.isSame(show.upNextTarget)) options?.sources.orEmpty() else emptyList(), onClose = { sourcesFor = null }) { candidate ->
            services.watch(request(target, name, show, null).copy(candidateId = candidate.id, picked = true))
        }
    }
}

private fun LazyListScope.pageState(error: String?, retry: () -> Unit) {
    if (error != null) item { Message("Couldn't load this title", error, Modifier.padding(top = 80.dp), icon = Icons.Warning, action = "Try Again", onAction = retry) }
    else item { Box(Modifier.fillParentMaxSize(), contentAlignment = Alignment.Center) { Spinner() } }
}

private fun related(cards: List<TitleCard>) = Shelf("local:related", "Related", items = cards)
private fun more(cards: List<TitleCard>) = Shelf("local:more", "More Like This", items = cards)

/** Opens on the episode that's next, and comes back to the one played. */
@Composable
private fun Episodes(show: ShowDetail, season: Int, busy: String?, onPlay: (EpisodeItem) -> Unit, onMenu: (EpisodeItem) -> Unit) {
    val detail = rememberLoaded("season-$season") { client, policy -> client.season(show.ref, season, policy) }
    val episodes = detail.value?.episodes
    if (episodes == null) {
        if (detail.error != null) Message("Couldn't load the episodes", detail.error, icon = Icons.Warning)
        else Box(Modifier.fillMaxWidth().height(230.dp), contentAlignment = Alignment.Center) { Spinner() }
        return
    }
    val next = show.upNext?.takeIf { it.season == season }?.let { n -> episodes.indexOfFirst { it.episode == n.episode } }?.coerceAtLeast(0) ?: 0
    // The first time down to them lands on the next one to watch.
    val nextCard = remember { FocusRequester() }
    LazyRow(
        Modifier.fillMaxWidth().focusRestorer(nextCard),
        state = rememberSaveable(season, saver = androidx.compose.foundation.lazy.LazyListState.Saver) { androidx.compose.foundation.lazy.LazyListState(next) },
        horizontalArrangement = Arrangement.spacedBy(Metrics.cardGap),
        contentPadding = PaddingValues(start = LocalPageStart.current, end = Metrics.gutter, top = 14.dp, bottom = 14.dp),
    ) {
        itemsIndexed(episodes, key = { _, e -> e.episode }) { i, episode ->
            EpisodeCard(episode, { onPlay(episode) }, { onMenu(episode) }, (if (i == next) Modifier.focusRequester(nextCard) else Modifier).pageFocus("episode/${episode.code}"), isBusy = busy == episode.code)
        }
    }
}

private fun LazyListScope.castRail(cast: List<CastMember>) {
    if (cast.isEmpty()) return
    item(key = "cast") {
        val navigator = LocalNavigator.current
        Rail("Cast") {
            itemsIndexed(cast) { i, person ->
                PersonCard(person, { person.personId?.let { navigator.open(Route.Person(it)) } }, Modifier.pageFocus("cast/$i"))
            }
        }
    }
}

@Composable
private fun TitleHero(
    art: String?, logo: String?, title: String, tagline: String?, overview: String, facts: List<String>, certification: String?,
    ratings: ExternalRatings?, rating: Double?, play: PlayOptions, credits: List<Pair<String, String>>, buttons: @Composable RowScope.() -> Unit,
) {
    Box(Modifier.fillMaxWidth().height(430.dp).shownWhole()) {
        Backdrop(art, 430.dp)
        Column(Modifier.align(Alignment.BottomStart).fillMaxWidth().padding(start = Metrics.gutter, end = Metrics.gutter, bottom = 16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
          Row(verticalAlignment = Alignment.Bottom) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                TitleLogo(logo, title, Type.display, 310.dp, 105.dp)
                Text(facts.joinToString(" · "), style = Type.callout, color = Colors.ink2)
                Text(overview.ifEmpty { tagline.orEmpty() }, Modifier.widthIn(max = 480.dp), style = Type.callout, color = Colors.ink.copy(alpha = 0.85f), maxLines = 4, overflow = TextOverflow.Ellipsis)
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
                    certification?.takeIf { it.isNotEmpty() }?.let { Badge(it, color = Colors.ink2) }
                    val file = play.sources.firstOrNull { it.picked == true } ?: play.sources.firstOrNull()
                    file?.let { listOfNotNull(Formatting.resolution(it.resolution), it.hdrLabel) }.orEmpty().forEach { Badge(it, color = Colors.ink2) }
                    ratings?.imdb?.let { Text("IMDb ${Formatting.rating(it)}", style = Type.footnote, color = Colors.ink2) }
                    ratings?.rottenTomatoes?.let { Text("Rotten Tomatoes $it%", style = Type.footnote, color = Colors.ink2) }
                    if (ratings?.imdb == null) Formatting.rating(rating)?.let { Text("★ $it", style = Type.footnote, color = Colors.ink2) }
                }
                if (play.asked && play.choice == null) Text("Nothing to play this from yet.", style = Type.callout, color = Colors.warning)
            }
            Column(Modifier.width(230.dp).padding(bottom = 6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                for ((label, names) in credits) Text("$label $names", style = Type.footnote, color = Colors.ink2, maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
          }
          Row(Modifier.focusRestorer().focusGroup(), horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically, content = buttons)
        }
    }
}

/** Play or Resume, with how much is left; from the beginning is beside it once there's something to resume. */
@Composable
private fun PlayButton(play: PlayOptions, resume: WatchProgress?, onPlay: (Long?) -> Unit) {
    val choice = play.choice ?: return
    StrataButton(choice.label, { onPlay(null) }, Modifier.pageFocus("play", first = true), icon = Icons.Play) {
        if (resume != null) {
            ProgressBar(resume.fraction, Modifier.width(44.dp), track = androidx.tv.material3.LocalContentColor.current.copy(alpha = 0.3f), fill = androidx.tv.material3.LocalContentColor.current)
            Text(Formatting.remaining(resume.durationMs - resume.positionMs).orEmpty(), style = Type.footnote)
        }
    }
    if (resume != null) StrataButton("From Beginning", { onPlay(0) }, Modifier.pageFocus("restart"), icon = Icons.Restart)
}

@Composable
private fun ListButton(ref: TitleRef, inList: Boolean) {
    val services = LocalServices.current
    var on by remember(inList) { mutableStateOf(inList) }
    val act = rememberAction { on = inList }
    RoundButton(if (on) Icons.Check else Icons.Add, if (on) "In My List" else "Add to My List", {
        on = !on
        val wanted = on
        act { services.setOnList(ref, wanted) }
    }, Modifier.pageFocus("list"))
}

@Composable
private fun WatchedButton(target: PlaybackTarget, isWatched: Boolean) {
    val services = LocalServices.current
    val act = rememberAction()
    RoundButton(if (isWatched) Icons.Watched else Icons.Watch, if (isWatched) "Mark as Unwatched" else "Mark as Watched", { act { services.setWatched(target, !isWatched) } }, Modifier.pageFocus("watched"))
}

@Composable
private fun SourcesButton(play: PlayOptions, onClick: () -> Unit) {
    StrataButton(if (play.sources.size > 1) "Sources (${play.sources.size})" else "Sources", onClick, Modifier.pageFocus("sources"), icon = Icons.Sources)
}

@Composable
fun PersonHeader(person: PersonDetail) {
    Row(Modifier.padding(start = Metrics.gutter, end = Metrics.gutter, top = 16.dp), horizontalArrangement = Arrangement.spacedBy(24.dp)) {
        Artwork(person.profileUrl, person.name.take(1), Modifier.size(120.dp).clip(CircleShape))
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(person.name, style = Type.title1)
            listOfNotNull(person.knownFor, person.placeOfBirth).joinToString(" · ").ifEmpty { null }?.let { Text(it, style = Type.footnote, color = Colors.ink3) }
            person.biography?.let { Text(it, Modifier.widthIn(max = 620.dp), style = Type.callout, color = Colors.ink2, maxLines = 5, overflow = TextOverflow.Ellipsis) }
        }
    }
}
