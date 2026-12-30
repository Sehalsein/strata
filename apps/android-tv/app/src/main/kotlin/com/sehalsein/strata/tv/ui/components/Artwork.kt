package com.sehalsein.strata.tv.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.Text
import coil3.compose.AsyncImage
import com.sehalsein.strata.tv.ui.theme.Colors
import com.sehalsein.strata.tv.ui.theme.Type
import kotlin.math.absoluteValue

/** Makes a picture's address from the server ("/api/images/…") absolute. */
val LocalImageBase = staticCompositionLocalOf<(String) -> String?> { { it } }

/**
 * The same picture at another of the sizes it comes in: TMDB's (`/t/p/w780/x.jpg`) and the
 * server's copies (`/api/images/<id>/w780`). Any other address stays as it is.
 */
internal fun sized(url: String, size: String): String = when {
    "image.tmdb.org/t/p/" in url -> url.replace(Regex("/t/p/[^/]+/"), "/t/p/$size/")
    "/api/images/" in url -> url.replace(Regex("(/api/images/[^/?#]+)/(w\\d+|original)(?=$|[?#])"), "$1/$size")
    else -> url
}

/** A picture that fills its box, over a quiet placeholder with the title until (and unless) it loads. */
@Composable
fun Artwork(url: String?, title: String?, modifier: Modifier = Modifier, size: String? = null, /** Picks the placeholder's colour. */ seed: String = title.orEmpty()) {
    var loaded by remember(url) { mutableStateOf(false) }
    val base = LocalImageBase.current
    Box(modifier.background(placeholder(seed)), contentAlignment = Alignment.Center) {
        if (!loaded && !title.isNullOrEmpty()) {
            Text(title, Modifier.padding(10.dp), style = Type.label, color = Colors.ink2, textAlign = TextAlign.Center, maxLines = 4, overflow = TextOverflow.Ellipsis)
        }
        if (url != null) {
            AsyncImage(
                model = remember(url, size) { base(if (size != null) sized(url, size) else url) },
                contentDescription = null, modifier = Modifier.fillMaxSize(), contentScale = ContentScale.Crop,
                alignment = Alignment.TopCenter, onSuccess = { loaded = true },
            )
        }
    }
}

private fun placeholder(seed: String): Brush {
    val hue = (seed.hashCode().absoluteValue % 360).toFloat()
    return Brush.verticalGradient(listOf(Color.hsl(hue, 0.18f, 0.22f), Color.hsl(hue, 0.2f, 0.12f)))
}

/** A title's logo in at most [maxWidth] by [maxHeight]; its name when it has none or it won't load. */
@Composable
fun TitleLogo(url: String?, title: String, style: TextStyle, maxWidth: Dp, maxHeight: Dp, modifier: Modifier = Modifier) {
    var failed by remember(url) { mutableStateOf(url == null) }
    val base = LocalImageBase.current
    if (failed) {
        Text(title, modifier.widthIn(max = maxWidth * 1.6f), style = style, maxLines = 2, overflow = TextOverflow.Ellipsis)
    } else {
        AsyncImage(
            model = remember(url) { url?.let(base) }, contentDescription = title, onError = { failed = true },
            modifier = modifier.widthIn(max = maxWidth).heightIn(max = maxHeight), contentScale = ContentScale.Fit, alignment = Alignment.BottomStart,
        )
    }
}

/** A profile's picture, or its first letter on a colour that stays the profile's own. */
@Composable
fun Avatar(name: String, seed: String, imageUrl: String?, size: Dp, modifier: Modifier = Modifier) {
    var loaded by remember(imageUrl) { mutableStateOf(false) }
    val fill = Colors.avatars[seed.hashCode().absoluteValue % Colors.avatars.size]
    Box(modifier.size(size).clip(CircleShape).background(fill), contentAlignment = Alignment.Center) {
        if (!loaded) Text(name.take(1).uppercase().ifEmpty { "?" }, style = Type.title1.copy(fontSize = (size.value * 0.42f).sp), color = Colors.onAccent)
        if (imageUrl != null) {
            AsyncImage(imageUrl, contentDescription = null, Modifier.fillMaxSize(), contentScale = ContentScale.Crop, onSuccess = { loaded = true })
        }
    }
}
