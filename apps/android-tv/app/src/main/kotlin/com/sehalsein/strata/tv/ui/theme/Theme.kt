package com.sehalsein.strata.tv.ui.theme

import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shadow
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.LocalContentColor
import androidx.tv.material3.LocalTextStyle
import androidx.tv.material3.MaterialTheme
import androidx.tv.material3.darkColorScheme

/** Strata's colours, as the Apple apps' `Theme` has them for the TV: always dark, and neutral, so the artwork leads. */
object Colors {
    val bg = Color(0xFF0B0C0F)
    val surface1 = Color(0xFF14161A)
    val surface2 = Color(0xFF1D2025)
    val surface3 = Color(0xFF292D33)
    val hairline = Color(0x1FFFFFFF)
    val ink = Color(0xFFF5F3EF)
    val ink2 = Color(0xFFB4B7BE)
    val ink3 = Color(0xFF8A8E97)
    /** The accent is the ink itself: Play, progress and focus. Labels on it are `onAccent`. */
    val accent = ink
    val onAccent = bg
    val warning = Color(0xFFF7C873)
    val danger = Color(0xFFFF6B6B)
    val success = Color(0xFF4CD08A)
    val local = Color(0xFF7DB7FF)
    /** Controls resting over artwork: where the Apple apps have glass, a plain translucent fill. */
    val overArt = Color(0x26FFFFFF)
    val panel = Color(0xF014161A)
    /** Avatar fills, picked stably for each profile. */
    val avatars = listOf(Color(0xFFF7C873), Color(0xFF4CD08A), Color(0xFF7DB7FF), Color(0xFFB9A4FF))
}

/** The Apple TV's measures at half size: its 1080p screen is 1920 points across, Android's 960 dp. */
object Metrics {
    /** Beyond Android TV's 48 dp of overscan. */
    val gutter = 48.dp
    /** Room for the sidebar's icons beside a tab's page. */
    val sidebar = 64.dp
    val posterWidth = 124.dp
    val landscapeWidth = 260.dp
    val cardGap = 20.dp
    val railGap = 28.dp
    val radius = RoundedCornerShape(11.dp)
    val radiusSmall = RoundedCornerShape(7.dp)
    val pill = RoundedCornerShape(50)
    const val FOCUS_SCALE = 1.07f
}

object Type {
    private fun style(size: Int, weight: FontWeight, line: Float = 1.3f, spacing: Double = 0.0) =
        TextStyle(fontFamily = FontFamily.Default, fontSize = size.sp, fontWeight = weight, lineHeight = (size * line).sp, letterSpacing = spacing.sp)

    val display = style(38, FontWeight.Bold, 1.1f, -0.4)
    /** A trending poster's place, over its art. */
    val rank = style(42, FontWeight.Black, 1.15f).copy(shadow = Shadow(Color.Black.copy(alpha = 0.55f), Offset(0f, 3f), 12f))
    val title1 = style(28, FontWeight.Bold, 1.2f, -0.3)
    val title2 = style(20, FontWeight.SemiBold)
    val rail = style(17, FontWeight.SemiBold)
    val headline = style(16, FontWeight.SemiBold)
    val body = style(15, FontWeight.Normal, 1.4f)
    val callout = style(14, FontWeight.Normal, 1.4f)
    val label = style(14, FontWeight.SemiBold)
    val footnote = style(12, FontWeight.Normal)
    val eyebrow = style(11, FontWeight.SemiBold, spacing = 0.8)
    val timecode = style(13, FontWeight.Medium).copy(fontFamily = FontFamily.Monospace)
}

@Composable
fun StrataTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = darkColorScheme(
            primary = Colors.accent, onPrimary = Colors.onAccent, background = Colors.bg, onBackground = Colors.ink,
            surface = Colors.surface1, onSurface = Colors.ink, surfaceVariant = Colors.surface2, onSurfaceVariant = Colors.ink2,
            border = Colors.hairline, error = Colors.danger,
        ),
    ) {
        CompositionLocalProvider(LocalContentColor provides Colors.ink, LocalTextStyle provides Type.body, content = content)
    }
}
