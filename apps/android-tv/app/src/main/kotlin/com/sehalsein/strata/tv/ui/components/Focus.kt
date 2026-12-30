package com.sehalsein.strata.tv.ui.components

import androidx.compose.foundation.focusGroup
import androidx.compose.foundation.layout.Box
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Modifier
import androidx.compose.ui.composed
import androidx.compose.ui.focus.FocusDirection
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusProperties
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.toRect
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.node.ModifierNodeElement
import androidx.compose.ui.node.requireLayoutCoordinates
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.relocation.BringIntoViewModifierNode
import androidx.compose.ui.relocation.bringIntoView
import androidx.compose.ui.unit.toSize
import kotlinx.coroutines.delay

/**
 * Where focus is on a page, kept with it: coming back lands on the card it was left at, and a
 * page opened for the first time lands on the element marked `first`. A remote has nothing to
 * press while nothing has focus, so every page has one of these.
 */
class PageFocus(last: String? = null) {
    var last by mutableStateOf(last)
        internal set
    /** Nothing on the page has taken focus yet. */
    var isWaiting by mutableStateOf(true)
        internal set

    /** The element at [last], for coming back into the page from beside it. */
    internal var element: FocusRequester? = null

    /** Puts focus on the `first` element again, as if just opened. */
    fun reset() {
        last = null
        element = null
        isWaiting = true
    }

    companion object {
        val Saver = Saver<PageFocus, String>(save = { it.last ?: "" }, restore = { PageFocus(it.ifEmpty { null }) })
    }
}

val LocalPageFocus = compositionLocalOf { PageFocus() }

@Composable
fun rememberPageFocus(): PageFocus = rememberSaveable(saver = PageFocus.Saver) { PageFocus() }

/** An element that focus can come back to. [first] takes it on a page just opened. */
fun Modifier.pageFocus(key: String, first: Boolean = false): Modifier = composed {
    val page = LocalPageFocus.current
    val requester = remember { FocusRequester() }
    LaunchedEffect(page, key, first, page.isWaiting) {
        if (!page.isWaiting || !(page.last == key || (page.last == null && first))) return@LaunchedEffect
        // Attached a frame after it's composed.
        withFrameNanos { }
        if (runCatching { requester.requestFocus() }.getOrDefault(false)) page.isWaiting = false
    }
    focusRequester(requester).onFocusChanged {
        if (it.hasFocus) {
            page.last = key
            page.element = requester
            page.isWaiting = false
        }
    }
}

/** Around a page beside something else: focus coming back in lands on what had it. */
fun Modifier.returnsFocus(page: PageFocus): Modifier = focusProperties {
    onEnter = { page.element?.let { element -> runCatching { element.requestFocus() } } }
}.focusGroup()

/** Whether anything in this window has focus. */
val LocalHasFocus = compositionLocalOf<State<Boolean>> { mutableStateOf(true) }

/** Around a window's content: tells [RescueFocus] when nothing in it has focus. */
@Composable
fun FocusWatch(modifier: Modifier = Modifier, content: @Composable () -> Unit) {
    val hasFocus = remember { mutableStateOf(false) }
    CompositionLocalProvider(LocalHasFocus provides hasFocus) {
        Box(modifier.onFocusChanged { hasFocus.value = it.hasFocus }) { content() }
    }
}

/**
 * What had focus can be gone (a finished film leaves Continue Watching, a filter its rows): once
 * the page is up and nothing has focus, the `first` element takes it, or failing that anything.
 */
@Composable
fun RescueFocus(page: PageFocus, isUp: Boolean) {
    val focus = LocalFocusManager.current
    val hasFocus by LocalHasFocus.current
    LaunchedEffect(page, isUp, hasFocus) {
        if (!isUp || hasFocus) return@LaunchedEffect
        delay(400)
        page.reset()
        delay(200)
        if (!focus.moveFocus(FocusDirection.Enter)) focus.moveFocus(FocusDirection.Next)
    }
}

/**
 * Focus on anything inside scrolls to show all of this, not just that: with Play focused, the
 * title above it stays on screen.
 */
fun Modifier.shownWhole(): Modifier = this then ShownWholeElement

private data object ShownWholeElement : ModifierNodeElement<ShownWholeNode>() {
    override fun create() = ShownWholeNode()
    override fun update(node: ShownWholeNode) = Unit
}

private class ShownWholeNode : Modifier.Node(), BringIntoViewModifierNode {
    override suspend fun bringIntoView(childCoordinates: LayoutCoordinates, boundsProvider: () -> Rect?) {
        bringIntoView { requireLayoutCoordinates().size.toSize().toRect() }
    }
}
