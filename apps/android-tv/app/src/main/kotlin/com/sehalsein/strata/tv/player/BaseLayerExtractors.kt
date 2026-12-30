package com.sehalsein.strata.tv.player

import androidx.annotation.OptIn
import androidx.media3.common.Format
import androidx.media3.common.MimeTypes
import androidx.media3.common.util.UnstableApi
import androidx.media3.extractor.Extractor
import androidx.media3.extractor.ExtractorOutput
import androidx.media3.extractor.ExtractorsFactory
import androidx.media3.extractor.ForwardingExtractor
import androidx.media3.extractor.ForwardingExtractorOutput
import androidx.media3.extractor.ForwardingExtractorsFactory
import androidx.media3.extractor.ForwardingTrackOutput
import androidx.media3.extractor.TrackOutput
import androidx.media3.extractor.text.SubtitleParser

/**
 * Presents Dolby Vision profile 7 (UHD Blu-ray) as the plain HEVC its base layer is. Hardly any
 * decoder takes the profile's second layer, and ExoPlayer only falls back by itself for other
 * profiles; the base layer alone is a complete HDR10 picture, which is what the server plans for.
 */
@OptIn(UnstableApi::class)
class BaseLayerExtractors(private val factory: ExtractorsFactory) : ForwardingExtractorsFactory(factory) {
    override fun createExtractors(): Array<Extractor> = wrap(factory.createExtractors())
    override fun createExtractors(uri: android.net.Uri, responseHeaders: Map<String, List<String>>): Array<Extractor> =
        wrap(factory.createExtractors(uri, responseHeaders))

    // The forwarding ones return the factory inside, which would undo this.
    override fun setSubtitleParserFactory(subtitleParserFactory: SubtitleParser.Factory): ExtractorsFactory {
        factory.setSubtitleParserFactory(subtitleParserFactory)
        return this
    }

    private fun wrap(extractors: Array<Extractor>): Array<Extractor> = Array(extractors.size) { BaseLayer(extractors[it]) }

    private class BaseLayer(extractor: Extractor) : ForwardingExtractor(extractor) {
        override fun init(output: ExtractorOutput) = super.init(object : ForwardingExtractorOutput(output) {
            private val tracks = mutableMapOf<Int, TrackOutput>()
            override fun track(id: Int, type: Int): TrackOutput = tracks.getOrPut(id) {
                object : ForwardingTrackOutput(super.track(id, type)) {
                    override fun format(format: Format) = super.format(baseLayer(format))
                }
            }
        })
    }

    companion object {
        private val PROFILE_7 = Regex("^dvh[e1]\\.0?7\\b")

        internal fun baseLayer(format: Format): Format =
            if (format.sampleMimeType != MimeTypes.VIDEO_DOLBY_VISION || format.codecs?.let(PROFILE_7::containsMatchIn) != true) format
            else format.buildUpon().setSampleMimeType(MimeTypes.VIDEO_H265).setCodecs(null).build()
    }
}
