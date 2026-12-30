package com.sehalsein.strata.core

import com.sehalsein.strata.core.model.*
import com.sehalsein.strata.core.model.SkipSegment.Kind
import com.sehalsein.strata.core.playback.*
import com.sehalsein.strata.core.playback.MediaTimeline.Seek
import org.junit.Assert.*
import org.junit.Test

/** The same cases as StrataKit's MediaTimelineTests and SkipPlanTests: the apps must agree. */
class PlaybackMathTest {
    @Test fun `a file is played on its own clock`() {
        val t = MediaTimeline(Fixtures.decode(PlayResponse.serializer(), "play_direct"))
        assertEquals(7_000, t.toMedia(7_000))
        assertEquals(Seek.InPlace(25_000), t.seek(25_000, reachMs = 0))
        assertEquals("clamped", Seek.InPlace(30_000), t.seek(99_000, reachMs = 0))
    }

    @Test fun `the server's stream starts at the resume point`() {
        val t = MediaTimeline(Fixtures.decode(PlayResponse.serializer(), "play_transcode"))
        assertEquals(1_800_000, t.toMedia(0))
        assertEquals(1_842_500, t.toMedia(42_500))
        assertEquals("clamped to the server's length", 5_960_000, t.toMedia(10_000_000))
        val reach = 120_000L
        assertEquals(Seek.InPlace(60_000), t.seek(1_860_000, reach))
        assertEquals("just past the edge", Seek.InPlace(120_000), t.seek(1_921_000, reach))
        assertEquals(Seek.Restart(2_400_000), t.seek(2_400_000, reach))
        assertEquals(Seek.Restart(600_000), t.seek(600_000, reach))
        assertEquals(Seek.InPlace(0), t.seek(1_800_000, reach))
        assertEquals("nothing there yet", Seek.Restart(1_860_000), t.seek(1_860_000, 0))
        assertEquals(Seek.Restart(0), t.seek(-5_000, reach))
    }

    private fun seg(kind: Kind, start: Int, end: Int) = SkipSegment(kind, start * 1000L, end * 1000L)
    private fun plan(duration: Int, vararg segments: SkipSegment, chapters: List<Chapter> = emptyList()) = SkipPlan(segments.toList(), chapters, duration * 1000L)
    private fun SkipPlan.at(seconds: Int) = skipAt(seconds * 1000L)

    @Test fun `intro and recap skip to their end`() {
        val plan = plan(2600, seg(Kind.Recap, 0, 40), seg(Kind.Intro, 60, 150), seg(Kind.Credits, 2500, 2600))
        assertEquals(Kind.Recap, plan.at(10)?.kind)
        assertEquals(40_000L, plan.at(10)?.toMs)
        assertNull(plan.at(50))
        assertEquals(150_000L, plan.at(60)?.toMs)
        assertNull("nothing to gain", plan.at(149))
    }

    @Test fun `credits to the end are Up Next's`() {
        val plan = plan(2602, seg(Kind.Credits, 2500, 2600))
        assertEquals(2_500_000L, plan.outroStartMs)
        assertNull(plan.at(2510))
    }

    @Test fun `a post-credits scene is kept`() {
        val plan = plan(7563, seg(Kind.Credits, 7039, 7512), seg(Kind.Credits, 7546, 7561))
        assertEquals(7_546_000L, plan.outroStartMs)
        assertEquals(7_512_000L, plan.at(7100)?.toMs)
        assertNull(plan.at(7550))
        assertNull("the story goes on", plan(1440, seg(Kind.Credits, 1300, 1390)).outroStartMs)
    }

    @Test fun `an ending and a preview`() {
        assertEquals(1_410_000L, plan(1440, seg(Kind.Intro, 30, 120), seg(Kind.Credits, 1290, 1380), seg(Kind.Preview, 1410, 1440)).outroStartMs)
        assertEquals(1_432_000L, plan(1547, seg(Kind.Credits, 1435, 1525), seg(Kind.Preview, 1432, 1547)).outroStartMs)
        assertEquals(1_290_000L, plan(1442, seg(Kind.Credits, 1290, 1380), seg(Kind.Preview, 1382, 1440)).outroStartMs)
        assertNull("the first half is a misread", plan(1000, seg(Kind.Credits, 100, 1000)).outroStartMs)
    }

    @Test fun `chapter names`() {
        for ((kind, names) in mapOf(
            Kind.Intro to listOf("Opening", "OP", "OP2 - Unravel", "Intro", "Opening Credits"),
            Kind.Recap to listOf("Previously On"),
            Kind.Credits to listOf("End Credits", "Ending", "ED", "Credits"),
            Kind.Preview to listOf("Preview", "Next Episode"),
        )) names.forEach { assertEquals(it, kind, SkipPlan.kindOf(it)) }
        for (story in listOf("Post-Credits Scene", "Mid-Credits Scene", "End Credits Scene", "After Credits", "Stinger", "Introduction", "Ed's Story", "Operation", "Part A", "Chapter 3", "The End")) {
            assertNull(story, SkipPlan.kindOf(story))
        }
    }

    @Test fun `chapters win for the kinds they name`() {
        val chapters = listOf(0 to "Part A", 85 to "Opening", 175 to "Part B", 1300 to "Ending", 1390 to "Post-Credits Scene", 1420 to "Preview").map { Chapter(it.first * 1000L, it.second) }
        val plan = plan(1440, seg(Kind.Intro, 60, 150), seg(Kind.Credits, 1250, 1440), chapters = chapters)
        assertEquals(175_000L, plan.at(90)?.toMs)
        assertNull(plan.at(70))
        assertEquals(1_390_000L, plan.at(1310)?.toMs)
        assertEquals(1_420_000L, plan.outroStartMs)
    }

    @Test fun webvtt() {
        val cues = WebVtt.parse("WEBVTT\r\n\r\nNOTE a note\r\n\r\n1\r\n00:01.000 --> 00:03.500 align:start\r\n<v Ann>Hello &amp; <i>bye</i></v>\r\nagain\r\n\r\n01:00:02.000 --> 01:00:04.000\r\nLater\r\n\r\nbroken --> line\r\nx\r\n")
        assertEquals(listOf(SubtitleCue(1000, 3500, "Hello & bye\nagain"), SubtitleCue(3_602_000, 3_604_000, "Later")), cues)
        val track = CueTrack(listOf(SubtitleCue(0, 10_000, "long"), SubtitleCue(2_000, 3_000, "short"), SubtitleCue(4_000, 5_000, "next")))
        assertEquals("long\nshort", track.textAt(2_500))
        assertEquals("long", track.textAt(3_000))
        assertNull(track.textAt(10_000))
        assertNull(CueTrack(emptyList()).textAt(0))
    }

    @Test fun `the server's streams and the player's tracks`() {
        fun track(id: Int, language: String?) = PlayerTrack("0:$id", null, language)
        val streams = listOf(FileStream(1, "eng"), FileStream(2, "fre"), FileStream(4, "eng"))
        assertEquals("the same lists line up", 2, FileTracks.find(4, streams, listOf(track(9, "en"), track(8, "fr"), track(7, "en"))))
        assertEquals("one left out: by its number", 1, FileTracks.find(4, streams, listOf(track(2, "en"), track(5, "en"))))
        assertEquals("numbers that don't fit: by language", 0, FileTracks.find(2, streams, listOf(track(77, "fr"), track(78, "en"))))
        assertNull("not known: never the wrong one", FileTracks.find(1, streams, listOf(track(77, "en"), track(78, "fr"))))
        assertNull(FileTracks.find(3, streams, emptyList()))
    }

    @Test fun `capabilities in the server's words`() {
        val caps = DeviceProfile(setOf("video/avc", "video/hevc"), setOf("audio/mp4a-latm", "audio/eac3"), 2160, setOf("dv", "hdr10"), setOf(8, 5)).caps()
        assertEquals(listOf("h264", "hevc"), caps.videoCodecs)
        assertEquals(listOf("aac", "eac3", "pcm_s16le", "pcm_s24le"), caps.audioCodecs)
        assertEquals(listOf("hdr10", "dv"), caps.hdr)
        assertEquals(listOf(5, 8), caps.dvProfiles)
        assertTrue(caps.deviceRemux)
        val help = DeviceProfile.transcoded(caps)
        assertFalse(help.deviceRemux)
        assertEquals(1080, help.maxHeight)
        assertTrue(help.videoCodecs.isEmpty())
    }

    @Test fun `a file's details for a server that can't read it`() {
        val info = MediaInfoReader.build(
            "https://cdn.example/dld/Film.mkv?token=x", "video/x-matroska", 60_000,
            listOf(
                ReadStream("1", ReadStream.Kind.Video, "video/dolby-vision", "dvhe.08.06", width = 3840, height = 2160),
                ReadStream("2", ReadStream.Kind.Audio, "audio/true-hd", language = "en", channels = 8, isDefault = true),
                ReadStream("4", ReadStream.Kind.Text, "application/pgs", language = "und"),
                ReadStream("5", ReadStream.Kind.Text, "application/x-subrip", language = "fr", isForced = true),
            ),
        )
        assertEquals("mkv", info.container)
        assertEquals(MediaInfo.Video(0, "hevc", 3840, 2160, bitDepth = 10, hdr = "dv", dvProfile = 8), info.video)
        assertEquals("truehd", info.audio.single().codec)
        assertEquals(listOf(3 to false, 4 to true), info.subtitles.map { it.index to it.isText })
        assertNull(info.subtitles[0].language)
        val ts = MediaInfoReader.build("https://x/a.ts", "video/mp2t", -1, listOf(ReadStream("1/256", ReadStream.Kind.Video, "video/avc"), ReadStream("1/257", ReadStream.Kind.Audio, "audio/ac3")))
        assertEquals(listOf(0, 1), listOf(ts.video!!.index, ts.audio.single().index))
        assertEquals(0, ts.durationMs)
    }
}
