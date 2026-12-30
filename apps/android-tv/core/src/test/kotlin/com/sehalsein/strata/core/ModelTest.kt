package com.sehalsein.strata.core

import com.sehalsein.strata.core.model.*
import com.sehalsein.strata.core.net.StrataException
import org.junit.Assert.*
import org.junit.Test

class ModelTest {
    @Test fun `server info`() {
        val info = Fixtures.decode(ServerInfo.serializer(), "info")
        assertTrue(info.isStrata)
        val home = Fixtures.decode(ServerInfo.serializer(), "info_home")
        assertEquals(true, home.localJoin)
        assertTrue(home.isCompatible)
        home.requireCompatible()
        val old = home.copy(apis = listOf(1), version = "0.1.11")
        val error = assertThrows(StrataException::class.java) { old.requireCompatible() }
        assertEquals(StrataException.Kind.Incompatible, error.kind)
        assertTrue(error.message, "update the server" in error.message)
        val newer = assertThrows(StrataException::class.java) { home.copy(apis = listOf(3)).requireCompatible() }
        assertTrue(newer.message, "Update this app" in newer.message)
    }

    @Test fun `account and households`() {
        val me = Fixtures.decode(Me.serializer(), "me")
        assertEquals("owner", me.user.name)
        assertEquals("owner's home", me.household?.name)
        assertEquals(false, me.hasPin)
        val join = Fixtures.decode(HomeJoinChoices.serializer(), "join_choices")
        assertEquals(listOf("owner"), join.members.map { it.name })
    }

    @Test fun `device code`() {
        val code = Fixtures.decode(DeviceCode.serializer(), "device_code")
        assertEquals("K9Y9-33UB", code.displayCode)
        assertEquals("http://127.0.0.1:8434/link?user_code=K9Y933UB", code.qrUrl("http://den.local:8420/"))
        assertEquals("http://den.local:8420/link?user_code=K9Y933UB", code.copy(verificationUriComplete = null).qrUrl("http://den.local:8420/"))
    }

    @Test fun `search leaves out what it can't read`() {
        val cards = StrataJson.decodeFromString(TitleCards, """[{"type":"movie","ref":"a","title":"A"},{"type":"podcast","ref":"b","title":"B"},{"type":"show"}]""")
        assertEquals(listOf("A"), cards.map { it.title })
        assertEquals(emptyList<TitleCard>(), StrataJson.decodeFromString(TitleCards, "null"))
    }

    @Test fun `movie page`() {
        val movie = Fixtures.decode(MovieDetail.serializer(), "movie")
        assertEquals("Big Buck Bunny", movie.title)
        assertTrue(movie.isAvailable)
        assertTrue(movie.inWatchlist)
        assertEquals("file:1", movie.sources.single().id)
        assertEquals(Provider.Local, movie.sources.single().provider)
        assertNull("finished", movie.resumeMs)
        val full = Fixtures.decode(MovieDetail.serializer(), "movie_full")
        assertTrue(full.cast.isNotEmpty())
    }

    @Test fun `show page and season`() {
        val show = Fixtures.decode(ShowDetail.serializer(), "show")
        assertEquals(1, show.openingSeason)
        assertNotNull(show.upNextTarget)
        assertTrue(show.upNextTarget!!.isEpisode)
        val full = Fixtures.decode(ShowDetail.serializer(), "show_full")
        assertEquals("2020–2023", full.yearRangeText)
        assertEquals("2020–", full.copy(status = "Returning Series").yearRangeText)
        assertEquals("specials last", listOf(1, 0), full.copy(seasons = listOf(SeasonSummary(0, "Specials"), SeasonSummary(1, "Season 1"))).orderedSeasons.map { it.season })
        val season = Fixtures.decode(SeasonDetail.serializer(), "season")
        assertEquals(2, season.episodes.size)
        assertNotNull(season.episodes.first().episodeId)
    }

    @Test fun `sources in the server's words`() {
        val list = Fixtures.decode(SourceList.serializer(), "sources_discovered")
        assertEquals(listOf(Candidate.Readiness.Ready, Candidate.Readiness.Instant, Candidate.Readiness.Download), list.items.map { it.readiness })
        assertEquals(listOf(Provider.Local, Provider.Linked, Provider.Linked), list.items.map { it.provider })
        assertEquals("45.0 GB · Remux", list.items[1].detail)
        assertEquals(listOf("4K", "Dolby Vision", "HEVC", "Remux"), list.items[1].specLabels)
        val tagged = SourceList(listOf(list.items[0].copy(filterTags = listOf("q:hd", "l:en")), list.items[1].copy(filterTags = listOf("q:4k", "l:en"))))
        assertEquals(1, tagged.matching(mapOf("quality" to "q:4k", "language" to "l:en")).size)
        assertEquals(2, tagged.matching(emptyMap()).size)
    }

    @Test fun `every play mode`() {
        val direct = Fixtures.decode(PlayResponse.serializer(), "play_direct")
        assertEquals(PlayResponse.Mode.Direct, direct.mode)
        assertEquals(5_000L, direct.seekToMs)
        val device = Fixtures.decode(PlayResponse.serializer(), "play_device")
        assertEquals("lossless", device.remux?.audio)
        assertEquals(listOf(2, null, 3), device.subtitleTracks.map { it.fileStreamIndex })
        val remux = Fixtures.decode(PlayResponse.serializer(), "play_remux")
        assertTrue(remux.mode.isHls)
        assertEquals(12_000L, remux.startOffsetMs)
        assertEquals("an embedded track's id says which stream it is", 2, remux.subtitleTracks[0].fileStreamIndex)
        assertEquals("English (Forced) · External", remux.subtitleTracks[1].displayTitle)
        assertTrue(Fixtures.decode(PlayResponse.serializer(), "play_transcode").mode.isHls)
        assertEquals(42L, Fixtures.decode(NeedsProbeResponse.serializer(), "needs_probe").needsProbe.fileId)
        assertEquals("37%", Fixtures.decode(PreparingStatus.serializer(), "preparing").percentText)
        assertEquals(true, Fixtures.decode(WatchProgress.serializer(), "progress").completed)
    }

    @Test fun `segments of a kind this app doesn't know`() {
        val segment = StrataJson.decodeFromString(SkipSegment.serializer(), """{"kind":"sponsor","startMs":1,"endMs":2}""")
        assertEquals(SkipSegment.Kind.Other, segment.kind)
    }

    @Test fun formatting() {
        assertEquals("1h 42m", Formatting.runtime(102))
        assertEquals("2h", Formatting.runtime(120))
        assertNull(Formatting.runtime(0))
        assertEquals("12m left", Formatting.remaining(12 * 60_000L))
        assertEquals("1:02:03", Formatting.timecode(3_723_000))
        assertEquals("4:05", Formatting.timecode(245_999))
        assertEquals("4.2 GB", Formatting.size(4_200_000_000))
        assertEquals("English", LanguageName.display("eng"))
        assertEquals("French", LanguageName.display("fre"))
        assertEquals("en", LanguageName.normalized("en-US"))
        assertNull(LanguageName.display("und"))
        assertEquals("English · 5.1 · Dolby Digital Plus", AudioTrack(1, "eac3", 6, "eng").displayTitle)
        assertEquals("Director's Commentary · English · Stereo · AAC", AudioTrack(2, "aac", 2, "en", "Director's Commentary").displayTitle)
    }
}
