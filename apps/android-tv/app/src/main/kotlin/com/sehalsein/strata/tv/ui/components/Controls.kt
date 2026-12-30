package com.sehalsein.strata.tv.ui.components

import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.text.BasicSecureTextField
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.KeyboardActionHandler
import androidx.compose.foundation.text.input.TextFieldDecorator
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusDirection
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.tv.material3.ClickableSurfaceDefaults
import androidx.tv.material3.Icon
import androidx.tv.material3.LocalContentColor
import androidx.tv.material3.Surface
import androidx.tv.material3.Text
import com.sehalsein.strata.tv.ui.theme.Colors
import com.sehalsein.strata.tv.ui.theme.Metrics
import com.sehalsein.strata.tv.ui.theme.Type
import kotlinx.coroutines.flow.drop

/**
 * Everything that can be pressed. Focus is the accent: the control fills with ink and its label
 * turns dark, which reads across a room over any artwork.
 */
@Composable
fun Pressable(
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    shape: Shape = Metrics.pill,
    fill: Color = Colors.overArt,
    content: Color = Colors.ink,
    focusScale: Float = 1.05f,
    enabled: Boolean = true,
    onLongClick: (() -> Unit)? = null,
    body: @Composable () -> Unit,
) {
    Surface(
        onClick = onClick,
        onLongClick = onLongClick,
        modifier = modifier,
        enabled = enabled,
        shape = ClickableSurfaceDefaults.shape(shape),
        colors = ClickableSurfaceDefaults.colors(
            containerColor = fill, contentColor = content,
            focusedContainerColor = Colors.accent, focusedContentColor = Colors.onAccent,
            pressedContainerColor = Colors.ink2, pressedContentColor = Colors.onAccent,
            disabledContainerColor = fill.copy(alpha = fill.alpha * 0.5f), disabledContentColor = Colors.ink3,
        ),
        scale = ClickableSurfaceDefaults.scale(focusedScale = focusScale),
    ) { body() }
}

@Composable
fun StrataButton(text: String, onClick: () -> Unit, modifier: Modifier = Modifier, icon: ImageVector? = null, enabled: Boolean = true, trailing: (@Composable RowScope.() -> Unit)? = null) {
    Pressable(onClick, modifier, enabled = enabled) {
        Row(
            Modifier.heightIn(min = 40.dp).padding(horizontal = 18.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically,
        ) {
            if (icon != null) Icon(icon, contentDescription = null, Modifier.size(20.dp))
            Text(text, style = Type.label, maxLines = 1)
            trailing?.invoke(this)
        }
    }
}

@Composable
fun RoundButton(icon: ImageVector, label: String, onClick: () -> Unit, modifier: Modifier = Modifier, size: Dp = 40.dp) {
    Pressable(onClick, modifier.semantics { contentDescription = label }) {
        Box(Modifier.size(size), contentAlignment = Alignment.Center) { Icon(icon, contentDescription = null, Modifier.size(size / 2)) }
    }
}

/** A row of a list or menu. */
@Composable
fun ListRow(
    title: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    detail: String? = null,
    icon: ImageVector? = null,
    isOn: Boolean? = null,
    enabled: Boolean = true,
    trailing: String? = null,
) {
    Pressable(onClick, modifier.fillMaxWidth().semantics { if (isOn != null) selected = isOn }, shape = Metrics.radius, fill = Colors.surface2, focusScale = 1.02f, enabled = enabled) {
        Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(horizontal = 16.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            if (icon != null) Icon(icon, contentDescription = null, Modifier.size(22.dp))
            Column(Modifier.weight(1f)) {
                Text(title, style = Type.label, maxLines = 2, overflow = TextOverflow.Ellipsis)
                if (!detail.isNullOrEmpty()) Text(detail, style = Type.footnote, color = LocalContentColor.current.copy(alpha = 0.7f), maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
            if (trailing != null) Text(trailing, style = Type.footnote, color = LocalContentColor.current.copy(alpha = 0.7f))
            if (isOn == true) Icon(Icons.Check, contentDescription = null, Modifier.size(20.dp))
        }
    }
}

@Composable
fun Chip(text: String, selected: Boolean, onClick: () -> Unit, modifier: Modifier = Modifier) {
    Pressable(onClick, modifier, fill = if (selected) Colors.surface3 else Color.Transparent, content = if (selected) Colors.ink else Colors.ink2) {
        Text(text, Modifier.padding(horizontal = 16.dp, vertical = 9.dp), style = Type.label, maxLines = 1)
    }
}

@Composable
fun Badge(text: String, modifier: Modifier = Modifier, color: Color = LocalContentColor.current) {
    Text(
        text,
        modifier.border(1.dp, color.copy(alpha = 0.45f), Metrics.radiusSmall).padding(horizontal = 6.dp, vertical = 1.dp),
        style = Type.eyebrow, color = color, maxLines = 1,
    )
}

@Composable
fun ProgressBar(fraction: Float, modifier: Modifier = Modifier, height: Dp = 4.dp, track: Color = Color.White.copy(alpha = 0.3f), fill: Color = Colors.accent) {
    Box(modifier.height(height).clip(Metrics.pill).background(track)) {
        Box(Modifier.fillMaxHeight().fillMaxWidth(fraction.coerceIn(0f, 1f)).clip(Metrics.pill).background(fill))
    }
}

@Composable
fun Spinner(modifier: Modifier = Modifier, size: Dp = 32.dp, color: Color = Colors.ink) {
    val turn by rememberInfiniteTransition(label = "spinner").animateFloat(0f, 360f, infiniteRepeatable(tween(900, easing = LinearEasing)), label = "turn")
    Canvas(modifier.size(size).semantics { contentDescription = "Loading" }) {
        val stroke = Stroke(this.size.minDimension / 9, cap = StrokeCap.Round)
        val inset = stroke.width / 2
        val arc = Size(this.size.width - stroke.width, this.size.height - stroke.width)
        drawArc(color.copy(alpha = 0.2f), 0f, 360f, false, Offset(inset, inset), arc, style = stroke)
        drawArc(color, turn, 90f, false, Offset(inset, inset), arc, style = stroke)
    }
}

/** A line of text to type into. The TV's own keyboard comes up as it takes focus. */
@Composable
fun Field(
    value: String,
    onChange: (String) -> Unit,
    label: String,
    modifier: Modifier = Modifier,
    placeholder: String = "",
    isPassword: Boolean = false,
    keyboard: KeyboardType = KeyboardType.Text,
    action: ImeAction = ImeAction.Done,
    onAction: (() -> Unit)? = null,
) {
    var focused by remember { mutableStateOf(false) }
    val focus = LocalFocusManager.current
    // A password is never written into the app's saved state, so it's only remembered.
    val state = if (isPassword) remember { TextFieldState(value) } else rememberTextFieldState(value)
    val change by rememberUpdatedState(onChange)
    LaunchedEffect(state) { snapshotFlow { state.text.toString() }.drop(1).collect { change(it) } }
    val keys = Modifier.fillMaxWidth().onFocusChanged { focused = it.isFocused }.semantics { contentDescription = label }.onPreviewKeyEvent { event ->
        // A text field keeps the arrows for its cursor. On one line, up and down only ever mean
        // leaving it, and so does left from its start.
        val direction = when (event.key) {
            Key.DirectionUp -> FocusDirection.Up
            Key.DirectionDown -> FocusDirection.Down
            Key.DirectionLeft -> if (state.selection == TextRange.Zero) FocusDirection.Left else return@onPreviewKeyEvent false
            else -> return@onPreviewKeyEvent false
        }
        if (event.type == KeyEventType.KeyDown) focus.moveFocus(direction)
        true
    }
    val style = Type.headline.copy(color = Colors.ink)
    val cursor = SolidColor(Colors.ink)
    val options = KeyboardOptions(keyboardType = if (isPassword) KeyboardType.Password else keyboard, imeAction = action, autoCorrectEnabled = false)
    val onKeyboard = KeyboardActionHandler { default -> onAction?.invoke() ?: default() }
    val frame = TextFieldDecorator { content ->
        Box(
            Modifier.background(if (focused) Colors.surface3 else Colors.surface1, Metrics.radius)
                .border(BorderStroke(2.dp, if (focused) Colors.accent else Colors.hairline), Metrics.radius)
                .padding(PaddingValues(horizontal = 14.dp, vertical = 12.dp)),
        ) {
            if (state.text.isEmpty()) Text(placeholder, style = Type.headline, color = Colors.ink3)
            content()
        }
    }
    Column(Modifier.widthIn(max = 420.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(label, style = Type.footnote, color = Colors.ink3)
        if (isPassword) {
            BasicSecureTextField(state, modifier.then(keys), textStyle = style, cursorBrush = cursor, keyboardOptions = options, onKeyboardAction = onKeyboard, decorator = frame)
        } else {
            BasicTextField(state, modifier.then(keys), textStyle = style, cursorBrush = cursor, keyboardOptions = options, onKeyboardAction = onKeyboard, lineLimits = TextFieldLineLimits.SingleLine, decorator = frame)
        }
    }
}

/** A page's own message: what went wrong or isn't there, and what to do about it. */
@Composable
fun Message(title: String, text: String?, modifier: Modifier = Modifier, icon: ImageVector = Icons.Info, action: String? = null, onAction: () -> Unit = {}) {
    Column(
        modifier.fillMaxWidth().padding(vertical = 64.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Icon(icon, contentDescription = null, Modifier.size(36.dp), tint = Colors.ink3)
        Text(title, style = Type.title2)
        if (!text.isNullOrEmpty()) Text(text, Modifier.widthIn(max = 480.dp), style = Type.callout, color = Colors.ink2, textAlign = TextAlign.Center)
        if (action != null) StrataButton(action, onAction, Modifier.padding(top = 8.dp).pageFocus("message", first = true))
    }
}

@Composable
fun ErrorLine(text: String?, modifier: Modifier = Modifier) {
    if (text == null) return
    Row(modifier, horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
        Icon(Icons.Warning, contentDescription = null, Modifier.size(18.dp), tint = Colors.danger)
        Text(text, Modifier.widthIn(max = 480.dp), style = Type.callout, color = Colors.danger)
    }
}

