package com.sehalsein.strata.tv.ui.screens

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.focusGroup
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.focusRestorer
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.tv.material3.LocalContentColor
import androidx.tv.material3.Text
import com.sehalsein.strata.core.model.Candidate
import com.sehalsein.strata.core.model.Formatting
import com.sehalsein.strata.core.model.PlaybackTarget
import com.sehalsein.strata.core.model.SourceList
import com.sehalsein.strata.core.net.StrataException
import com.sehalsein.strata.tv.ui.LocalServices
import com.sehalsein.strata.tv.ui.components.Badge
import com.sehalsein.strata.tv.ui.components.ErrorLine
import com.sehalsein.strata.tv.ui.components.FocusWatch
import com.sehalsein.strata.tv.ui.components.ListRow
import com.sehalsein.strata.tv.ui.components.LocalPageFocus
import com.sehalsein.strata.tv.ui.components.Pressable
import com.sehalsein.strata.tv.ui.components.RescueFocus
import com.sehalsein.strata.tv.ui.components.Spinner
import com.sehalsein.strata.tv.ui.components.StrataButton
import com.sehalsein.strata.tv.ui.components.pageFocus
import com.sehalsein.strata.tv.ui.components.rememberPageFocus
import com.sehalsein.strata.tv.ui.theme.Colors
import com.sehalsein.strata.tv.ui.theme.Metrics
import com.sehalsein.strata.tv.ui.theme.Type

/**
 * "Choose Source": what the server lists for a title, in its own words, with its own filters.
 * What the page already has shows at once, while the server looks further.
 */
@Composable
fun SourcePicker(target: PlaybackTarget, title: String, known: List<Candidate>, onClose: () -> Unit, current: String? = null, onChoose: (Candidate) -> Unit) {
    Dialog(onDismissRequest = onClose, properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
        val focus = rememberPageFocus()
        CompositionLocalProvider(LocalPageFocus provides focus) {
            BackHandler(onBack = onClose)
            FocusWatch(Modifier.fillMaxSize()) { Picker(target, title, known, current) { onClose(); onChoose(it) } }
        }
    }
}

@Composable
private fun Picker(target: PlaybackTarget, title: String, known: List<Candidate>, current: String?, onChoose: (Candidate) -> Unit) {
    val services = LocalServices.current
    var list by remember { mutableStateOf(SourceList(known)) }
    var isLooking by remember { mutableStateOf(true) }
    var error by remember { mutableStateOf<String?>(null) }
    var attempt by remember { mutableIntStateOf(0) }
    val picked = remember { mutableStateMapOf<String, String>() }
    var filter by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(attempt) {
        isLooking = true
        error = null
        try {
            val found = services.store.request { it.sources(target, discover = true, refresh = attempt > 0) }
            if (found.items.isNotEmpty() || attempt > 0) {
                list = found
                // A choice that's no longer offered would hide copies with no way to undo it.
                picked.entries.removeAll { (group, option) -> found.filters.none { f -> f.id == group && f.options.any { it.id == option } } }
            }
        } catch (e: StrataException) {
            error = e.message
        }
        isLooking = false
    }
    val shown = list.matching(picked).sortedByDescending { it.id == current }
    RescueFocus(LocalPageFocus.current, isUp = !isLooking)

    Row(Modifier.fillMaxSize().background(Colors.bg).padding(horizontal = Metrics.gutter), horizontalArrangement = Arrangement.spacedBy(36.dp)) {
        Column(Modifier.width(270.dp).padding(top = 40.dp).focusGroup(), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text("Choose Source", style = Type.title1)
            Text(title, style = Type.headline, color = Colors.ink2, maxLines = 3, overflow = TextOverflow.Ellipsis)
            for (group in list.filters) {
                val on = group.options.firstOrNull { it.id == picked[group.id] }
                ListRow(group.title, { filter = group.id }, Modifier.pageFocus("filter/${group.id}"), trailing = on?.label ?: "All")
            }
            StrataButton("Search Again", { attempt++ }, Modifier.pageFocus("refresh"), enabled = !isLooking)
            if (shown.isNotEmpty()) Text("${shown.size} ${if (shown.size == 1) "copy" else "copies"}", style = Type.footnote, color = Colors.ink3)
        }
        LazyColumn(
            Modifier.weight(1f).focusRestorer(),
            contentPadding = PaddingValues(vertical = 40.dp, horizontal = 8.dp), verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            if (isLooking) item {
                Row(Modifier.padding(8.dp), horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
                    Spinner(size = 20.dp)
                    Text(if (shown.isEmpty()) "Looking for sources…" else "Looking for more sources…", style = Type.callout, color = Colors.ink2)
                }
            }
            if (error != null) item { ErrorLine(error) }
            if (!isLooking && shown.isEmpty() && error == null) item { Text(if (picked.isEmpty()) "The server found nothing to play this from." else "No source matches those filters.", style = Type.callout, color = Colors.ink2) }
            itemsIndexed(shown, key = { _, c -> c.id }) { i, candidate -> SourceRow(candidate, candidate.id == current, current == null, Modifier.pageFocus(candidate.id, first = i == 0)) { onChoose(candidate) } }
        }
    }
    list.filters.firstOrNull { it.id == filter }?.let { group ->
        Menu(group.title, null, onClose = { filter = null }) {
            option("All", isOn = picked[group.id] == null) { picked.remove(group.id) }
            for (o in group.options) option("${o.label} (${o.count})", isOn = picked[group.id] == o.id) { picked[group.id] = o.id }
        }
    }
}

@Composable
private fun SourceRow(candidate: Candidate, isCurrent: Boolean, marksLast: Boolean, modifier: Modifier, onClick: () -> Unit) {
    Pressable(onClick, modifier.fillMaxWidth(), shape = Metrics.radius, fill = Colors.surface1, focusScale = 1.02f) {
        val quiet = LocalContentColor.current.copy(alpha = 0.7f)
        Row(Modifier.fillMaxWidth().padding(16.dp), horizontalArrangement = Arrangement.spacedBy(16.dp)) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(7.dp)) {
                Text(candidate.displayName, style = Type.label, maxLines = 2, overflow = TextOverflow.Ellipsis)
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) { candidate.specLabels.forEach { Badge(it, color = quiet) } }
                (candidate.detail ?: Formatting.size(candidate.size))?.let { Text(it, style = Type.footnote, color = quiet, maxLines = 2) }
                if (isCurrent) Text("Playing now", style = Type.footnote)
                else if (marksLast && candidate.picked == true) Text("Your last pick", style = Type.footnote)
            }
            Column(horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(4.dp)) {
                (candidate.originLabel ?: if (candidate.readiness == Candidate.Readiness.Ready) "Library" else null)?.let { Text(it, style = Type.footnote, maxLines = 1) }
                when (candidate.readiness) {
                    Candidate.Readiness.Ready -> Unit
                    Candidate.Readiness.Instant -> Text("Plays instantly", style = Type.footnote, color = quiet)
                    Candidate.Readiness.Download -> Text("Downloads first", style = Type.footnote, color = quiet)
                }
            }
        }
    }
}
