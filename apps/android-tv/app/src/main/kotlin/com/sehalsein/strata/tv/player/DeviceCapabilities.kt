package com.sehalsein.strata.tv.player

import android.content.Context
import android.hardware.display.DisplayManager
import android.media.MediaCodecInfo
import android.media.MediaCodecInfo.CodecProfileLevel
import android.media.MediaCodecList
import android.os.Build
import android.view.Display
import androidx.annotation.OptIn
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.audio.AudioCapabilities
import com.sehalsein.strata.core.playback.DeviceProfile

/**
 * What this device plays: its decoders, the sound its HDMI output takes as it is, and the
 * dynamic range its display shows. Read afresh for each play, since a receiver or another TV
 * can be plugged in meanwhile.
 */
@OptIn(UnstableApi::class)
object DeviceCapabilities {
    private class Decoder(val mimes: List<String>, val info: MediaCodecInfo)

    /** The decoders don't change while the app runs. */
    private val decoders: List<Decoder> by lazy {
        MediaCodecList(MediaCodecList.REGULAR_CODECS).codecInfos.filterNot { it.isEncoder }
            .map { info -> Decoder(info.supportedTypes.map { it.lowercase() }, info) }
    }

    fun read(context: Context): DeviceProfile {
        // Video in software drops frames on a TV's processor, so it doesn't count. With no
        // video hardware at all (an emulator), software is what there is.
        val video = decoders.filter { d -> d.mimes.any { it.startsWith("video/") } }
        val usable = video.filter { isHardware(it.info) }.ifEmpty { video }
        val hdr = displayHdr(context)
        return DeviceProfile(
            videoMimes = usable.flatMap { it.mimes }.toSet(),
            audioMimes = decoders.flatMap { it.mimes }.filter { it.startsWith("audio/") }.toSet() + passthrough(context),
            maxHeight = maxHeight(usable),
            hdr = hdr,
            // Without a Dolby Vision display, profile 5 comes out in the wrong colours.
            dolbyVisionProfiles = if ("dv" in hdr) dolbyVisionProfiles(usable) else emptySet(),
        )
    }

    private fun isHardware(info: MediaCodecInfo): Boolean =
        if (Build.VERSION.SDK_INT >= 29) info.isHardwareAccelerated
        else !info.name.startsWith("OMX.google.", ignoreCase = true) && !info.name.startsWith("c2.android.", ignoreCase = true)

    /** Sound a receiver, soundbar or TV decodes itself. */
    private fun passthrough(context: Context): Set<String> {
        val output = AudioCapabilities.getCapabilities(context, AUDIO_ATTRIBUTES, null)
        return buildSet {
            if (output.supportsEncoding(C.ENCODING_AC3)) add("audio/ac3")
            if (output.supportsEncoding(C.ENCODING_E_AC3)) add("audio/eac3")
            if (output.supportsEncoding(C.ENCODING_DTS) || output.supportsEncoding(C.ENCODING_DTS_HD)) add("audio/vnd.dts")
            if (output.supportsEncoding(C.ENCODING_DOLBY_TRUEHD)) add("audio/true-hd")
        }
    }

    private fun maxHeight(video: List<Decoder>): Int {
        fun fits(width: Int, height: Int) = video.any { decoder ->
            decoder.mimes.any { mime ->
                mime in TALL && runCatching { decoder.info.getCapabilitiesForType(mime).videoCapabilities?.isSizeSupported(width, height) }.getOrNull() == true
            }
        }
        return when {
            fits(3840, 2160) -> 2160
            fits(1920, 1080) -> 1080
            else -> 720
        }
    }

    private val TALL = setOf("video/hevc", "video/avc", "video/av01", "video/x-vnd.on2.vp9")

    @Suppress("DEPRECATION") // The replacement needs Android 14.
    private fun displayHdr(context: Context): Set<String> {
        val display = context.getSystemService(DisplayManager::class.java)?.getDisplay(Display.DEFAULT_DISPLAY) ?: return emptySet()
        val types = display.hdrCapabilities?.supportedHdrTypes ?: return emptySet()
        return buildSet {
            if (Display.HdrCapabilities.HDR_TYPE_HDR10 in types) add("hdr10")
            if (Display.HdrCapabilities.HDR_TYPE_HLG in types) add("hlg")
            if (Display.HdrCapabilities.HDR_TYPE_DOLBY_VISION in types) add("dv")
        }
    }

    private fun dolbyVisionProfiles(video: List<Decoder>): Set<Int> = video.filter { "video/dolby-vision" in it.mimes }
        .flatMap { decoder -> decoder.info.getCapabilitiesForType("video/dolby-vision").profileLevels.mapNotNull { PROFILES[it.profile] } }
        .toSet()

    /** Android's flags for the profiles, as Dolby numbers them. */
    private val PROFILES = mapOf(
        CodecProfileLevel.DolbyVisionProfileDvheStn to 5,
        CodecProfileLevel.DolbyVisionProfileDvheSt to 8,
        CodecProfileLevel.DolbyVisionProfileDvavSe to 9,
        0x400 to 10, // DolbyVisionProfileDvav110, from Android 11
    )

    val AUDIO_ATTRIBUTES: AudioAttributes = AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MOVIE).build()
}
