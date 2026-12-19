import XCTest
@testable import StrataKit

/// Decodes JSON captured from the real server (`apps/server`, fake TMDB + ffmpeg fixtures)
/// plus a few hand-written payloads for paths that need TMDB.
final class ModelDecodingTests: XCTestCase {
    func testNeedsProbe() throws {
        let probe = try Fixture.decode(NeedsProbeResponse.self, "needs_probe").needsProbe
        XCTAssertEqual(probe.fileId, 42)
        XCTAssertEqual(probe.url.absoluteString, "https://store-031.weur.tb-cdn.st/dld/4a1b6c?token=abc&file=Big.Buck.Bunny.2008.2160p.mkv")
    }

    func testServerInfo() throws {
        let info = try Fixture.decode(ServerInfo.self, "info")
        XCTAssertEqual(info.name, "strata")
        XCTAssertEqual(info.serverName, "Strata")
        XCTAssertEqual(info.apis, [1, 2])
        XCTAssertTrue(info.setupRequired)
        XCTAssertTrue(info.isStrata)
        XCTAssertTrue(info.isCompatible)
        XCTAssertFalse(info.id.isEmpty)
    }

    func testHomeServerInfo() throws {
        let info = try Fixture.decode(ServerInfo.self, "info_home")
        XCTAssertEqual(info.mode, "home")
        XCTAssertEqual(info.localJoin, true)
        XCTAssertEqual(info.setupCodeRequired, false)
        XCTAssertFalse(info.setupRequired)
    }

    func testAccountAndHousehold() throws {
        XCTAssertFalse(try Fixture.decode(TokenResponse.self, "setup").token.isEmpty)
        XCTAssertEqual(try Fixture.decode(SignInResponse.self, "sign_in").token?.isEmpty, false)
        let me = try Fixture.decode(Me.self, "me")
        XCTAssertEqual(me.user.username, "owner")
        XCTAssertEqual(me.user.name, "owner")
        XCTAssertTrue(me.user.isServerAdmin)
        XCTAssertFalse(me.viewerOnly)
        let household = try XCTUnwrap(me.household)
        XCTAssertEqual(household.name, "owner's home")
        XCTAssertTrue(household.isOwner)
        XCTAssertTrue(household.isAdmin)
        XCTAssertEqual(household.roleLabel, "Owner")
        XCTAssertFalse(household.isKids)
        XCTAssertEqual(household.contentLimit, "none")

        // No household chosen yet, and an account without a username.
        let bare = try JSONDecoder().decode(Me.self, from: Data(#"{"user":{"id":"u1","username":null,"name":"Ann","email":"ann@example.com","isServerAdmin":false},"viewerOnly":true,"household":null}"#.utf8))
        XCTAssertNil(bare.household)
        XCTAssertNil(bare.user.username)
        XCTAssertTrue(bare.viewerOnly)
        XCTAssertEqual(Household(id: "h", name: "H", role: "member,admin").roleLabel, "Admin")
        XCTAssertFalse(Household(id: "h", name: "H", role: "member").isAdmin)

        let households = try Fixture.decode([HouseholdSummary].self, "households")
        XCTAssertEqual(households.map(\.name), ["owner's home"])
        XCTAssertEqual(households.first?.id, household.id)
    }

    func testHomeJoinChoices() throws {
        let choices = try Fixture.decode(HomeJoinChoices.self, "join_choices")
        XCTAssertEqual(choices.household.name, "owner's home")
        XCTAssertEqual(choices.members.map(\.name), ["owner"])
        XCTAssertEqual(choices.members.first?.isKids, false)
        XCTAssertEqual(choices.members.first?.initial, "O")
    }

    func testDeviceCode() throws {
        let code = try Fixture.decode(DeviceCode.self, "device_code")
        XCTAssertEqual(code.userCode.count, 8)
        XCTAssertEqual(code.interval, 2)
        XCTAssertEqual(code.expiresIn, 600)
        XCTAssertFalse(code.deviceCode.isEmpty)
        XCTAssertEqual(code.verificationURIComplete, "http://127.0.0.1:8434/link?user_code=\(code.userCode)")
        let status = try Fixture.decode(DeviceCodeStatus.self, "device_status")
        XCTAssertEqual(status.userCode, code.userCode)
        XCTAssertTrue(status.isPending)
        XCTAssertEqual(status.clientId, "strata-apple-tv")
    }

    func testDeviceCodeFormatting() throws {
        XCTAssertEqual(DeviceCode.normalize(" k7qf-2mxd "), "K7QF2MXD")
        XCTAssertEqual(DeviceCode.normalize("K7QF 2MXD"), "K7QF2MXD")
        XCTAssertEqual(DeviceCode.display("k7qf2mxd"), "K7QF-2MXD")
        XCTAssertEqual(DeviceCode.display("ABC"), "ABC")
        var code = DeviceCode(deviceCode: "secret", userCode: "K7QF2MXD", verificationURI: "/link",
                              verificationURIComplete: "https://strata.example.com/link?user_code=K7QF2MXD", expiresIn: 600, interval: 2)
        XCTAssertEqual(code.displayCode, "K7QF-2MXD")
        let server = URL(string: "http://192.168.1.20:8420")!
        XCTAssertEqual(code.qrURL(server: server)?.absoluteString, "https://strata.example.com/link?user_code=K7QF2MXD")
        // A relative or missing link is built from the address the TV reached the server at.
        code.verificationURIComplete = "/link?user_code=K7QF2MXD"
        XCTAssertEqual(code.qrURL(server: server)?.absoluteString, "http://192.168.1.20:8420/link?user_code=K7QF2MXD")
        // The device code (the polling secret) is never in the link.
        XCTAssertFalse(code.qrURL(server: server)!.absoluteString.contains("secret"))
    }

    func testHome() throws {
        let home = try Fixture.decode(ItemsResponse<Shelf>.self, "home").items
        XCTAssertEqual(home.first?.id, Shelf.Key.continueWatching)
        XCTAssertEqual(home.first?.kind, .continue)
        let card = try XCTUnwrap(home.first?.items.first)
        XCTAssertEqual(card.type, .show)
        XCTAssertEqual(card.episode?.name, "Pilot")
        XCTAssertEqual(card.episode?.code, "S1 · E1")
        XCTAssertEqual(card.positionMs, 120_000)
        XCTAssertEqual(card.progressFraction ?? 0, 0.08, accuracy: 0.0001)
        XCTAssertEqual(card.playbackTarget, .pilot)
        XCTAssertEqual(card.playbackTarget?.episodeId, PlaybackTarget.pilotID)
        XCTAssertEqual(card.id, "show:\(TitleRef.testShow.id)-s1e1")
        let titles = try XCTUnwrap(home.first { $0.id == Shelf.Key.watchlist })
        XCTAssertEqual(titles.kind, .titles)
        let movie = try XCTUnwrap(titles.items.first)
        XCTAssertEqual(movie.id, "movie:\(TitleRef.bunny.id)")
        XCTAssertEqual(movie.posterUrl?.absoluteString, "https://image.tmdb.org/t/p/w342/bbb.jpg")
        XCTAssertNil(movie.backdropUrl)
        XCTAssertNil(movie.progressFraction)
        XCTAssertTrue(movie.isAvailable)
        XCTAssertEqual(movie.availabilityLabel, "Library")
        XCTAssertEqual(movie.playbackTarget, .bunny)
        XCTAssertEqual(Set(home.map(\.id)), ["me:continueWatching", "me:watchlist", "movie:new", "show:latestEpisodes", "movie:trending", "show:trending"])
    }

    func testShelfStylesAndBadges() throws {
        let json = Data(#"""
        [{"key":"a","title":"Trending","kind":"titles","style":"hero","items":[{"ref":"s1","type":"show","title":"X","year":null,"posterUrl":null,"backdropUrl":null,"available":[],"badge":"Episode 4"}]},
         {"key":"b","title":"Later","kind":"titles","style":"carousel3d","items":[]},
         {"key":"c","title":"Plain","kind":"titles","items":[]}]
        """#.utf8)
        let shelves = try JSONDecoder().decode([Shelf].self, from: json)
        XCTAssertEqual(shelves.map(\.style), [.hero, nil, nil]) // an unknown style is a rail
        XCTAssertEqual(shelves[0].items[0].badge, "Episode 4")
    }

    func testCalendarEntries() throws {
        let json = Data(#"""
        {"items":[{"id":"a","kind":"episode","ref":"s1","title":"Frieren","posterUrl":null,"backdropUrl":null,"label":"Episode 32","date":"2026-11-07","airsAt":"2026-11-07T15:00:00.000Z","ready":false,"play":null,"alert":null},
                  {"id":"b","kind":"movie","ref":"m1","title":"The Drama","posterUrl":null,"backdropUrl":null,"label":"In cinemas","date":"2026-11-03","airsAt":null,"ready":true,"play":null,"alert":null}]}
        """#.utf8)
        let items = try JSONDecoder().decode(ItemsResponse<CalendarEntry>.self, from: json).items
        XCTAssertEqual(items.map(\.ref), [TitleRef(id: "s1", type: .show), TitleRef(id: "m1", type: .movie)])
        XCTAssertEqual(items.map(\.label), ["Episode 32", "In cinemas"])
        XCTAssertEqual(items.map(\.ready), [false, true])
    }

    /// Which servers this app can use: those with `/api/v2`.
    func testServerCompatibility() throws {
        func info(_ extra: String, version: String) throws -> ServerInfo {
            try JSONDecoder().decode(ServerInfo.self, from: Data(#"{"name":"strata","serverName":"Den","id":"x","version":"\#(version)","apiVersion":1,"setupRequired":false\#(extra)}"#.utf8))
        }
        XCTAssertTrue(try info(#","apis":[1,2]"#, version: "0.2.0").isCompatible)
        XCTAssertTrue(try info(#","apis":[2,3]"#, version: "1.0.0").isCompatible, "v1 can go without this app minding")
        let old = try info("", version: "0.1.11")
        XCTAssertFalse(old.isCompatible)
        XCTAssertThrowsError(try old.requireCompatible()) { error in
            let message = (error as? StrataError)?.message ?? ""
            XCTAssertTrue(message.contains("Den") && message.contains("0.1.11") && message.contains("0.2.0"), message)
        }
        XCTAssertThrowsError(try info(#","apis":[3]"#, version: "2.0.0").requireCompatible()) { error in
            XCTAssertEqual((error as? StrataError)?.kind, .incompatible)
        }
    }

    func testBrowseAndSearch() throws {
        let browse = try Fixture.decode(ItemsResponse<TitleCard>.self, "browse").items
        XCTAssertEqual(browse.first?.yearText, "2008")
        let search = try Fixture.decode(ItemsResponse<TitleCard>.self, "search").items
        XCTAssertEqual(search.count, 2)
        // Any storage other than the server's own disks decodes as `.linked`; both are "Library".
        XCTAssertEqual(search[0].available, [.local, .linked])
        XCTAssertEqual(search[0].availabilityLabel, "Library")
        XCTAssertEqual(search[0].ratingText, "6.4")
        XCTAssertNil(search[1].year)
        XCTAssertNil(search[1].ratingText)
        XCTAssertFalse(search[1].isAvailable)
        XCTAssertNil(search[1].playbackTarget)
        XCTAssertNotEqual(search[0].id, search[1].id, "a film and a show of the same name stay distinct")
    }

    func testMovie() throws {
        let m = try Fixture.decode(MovieDetail.self, "movie")
        XCTAssertEqual(m.title, "Big Buck Bunny")
        XCTAssertEqual(m.imdbId, "tt1254207")
        XCTAssertEqual(m.runtimeText, "10m")
        XCTAssertEqual(m.genres, ["Animation"])
        XCTAssertEqual(m.sources.first?.provider, .local)
        XCTAssertEqual(m.progress?.completed, true)
        XCTAssertNil(m.resumeMs)
        XCTAssertTrue(m.inWatchlist)
        XCTAssertNil(m.myRating)
        XCTAssertEqual(m.target, .bunny)
        XCTAssertEqual(m.crew?.first?.character, "Director")
        XCTAssertEqual(m.originalLanguage, "en")
        XCTAssertEqual(m.spokenLanguages, ["en", "fr"])
        XCTAssertEqual(m.regions, ["US"])

        let full = try Fixture.decode(MovieDetail.self, "movie_full")
        // Crew, languages and regions may be missing.
        XCTAssertNil(full.crew)
        XCTAssertNil(full.originalLanguage)
        XCTAssertEqual(full.cast.count, 2)
        XCTAssertNil(full.cast[1].character)
        XCTAssertEqual(full.trailer?.youtubeURL?.absoluteString, "https://www.youtube.com/watch?v=aqz-KE-bpKQ")
        XCTAssertEqual(full.collection?.name, "Blender Open Movies")
        XCTAssertEqual(full.recommendations.first?.title, "Sintel")
        XCTAssertEqual(full.resumeMs, 600_000)
        XCTAssertEqual(full.certification, "PG")
        XCTAssertNotNil(full.releaseDateValue)
    }

    func testShow() throws {
        let s = try Fixture.decode(ShowDetail.self, "show")
        XCTAssertEqual(s.seasons.first?.availableEpisodes, 2)
        XCTAssertEqual(s.upNext, UpNext(id: PlaybackTarget.pilotID, season: 1, episode: 1, positionMs: 120_000))
        XCTAssertEqual(s.upNext?.isResume, true)
        XCTAssertEqual(s.upNextTarget, .pilot)
        XCTAssertEqual(s.yearRangeText, "2020")

        let full = try Fixture.decode(ShowDetail.self, "show_full")
        XCTAssertNil(full.upNext)
        XCTAssertEqual(full.orderedSeasons.map(\.season), [1, 0])
        XCTAssertEqual(full.yearRangeText, "2020–2023")
        XCTAssertEqual(s.openingSeason, 1, "where it's up to")
        XCTAssertEqual(full.openingSeason, 1, "the first season, not the specials")
    }

    func testSeason() throws {
        let season = try Fixture.decode(SeasonDetail.self, "season")
        XCTAssertEqual(season.episodes.count, 2)
        let e1 = season.episodes[0]
        XCTAssertEqual(e1.code, "S1 · E1")
        XCTAssertEqual(e1.available, [.local])
        XCTAssertFalse(e1.isWatched)
        XCTAssertEqual(e1.progressFraction ?? 0, 0.08, accuracy: 0.0001)
        XCTAssertNil(season.episodes[1].progress)
        XCTAssertFalse(season.episodes[1].isUpcoming)
        XCTAssertEqual(e1.target(show: .testShow), .pilot)
        XCTAssertEqual(e1.target(show: .testShow).episodeId, PlaybackTarget.pilotID)
    }

    func testCandidates() throws {
        let library = try Fixture.decode(ItemsResponse<Candidate>.self, "sources").items
        XCTAssertEqual(library.first?.id, "file:1")
        XCTAssertEqual(library.first?.specLabels.prefix(3), ["1080p", "H.264", "Blu-ray"])
        // Without labels the file name stands in, and it reads as ready.
        XCTAssertEqual(library.first?.readiness, .ready)

        // The server's labels are shown as they are.
        let all = try Fixture.decode(ItemsResponse<Candidate>.self, "sources_discovered").items
        XCTAssertEqual(all.map(\.readiness), [.ready, .instant, .download])
        XCTAssertEqual(all.map(\.originLabel), ["Library", "Cloud", "Cloud"])
        XCTAssertEqual(all[1].displayName, "Big.Buck.Bunny.2008.2160p.UHD.BluRay.REMUX.DV.HEVC-GRP")
        XCTAssertEqual(all[1].detail, "45.0 GB · Remux")
        XCTAssertEqual(all[1].provider, .linked)
        XCTAssertEqual(all[1].hdrLabel, "Dolby Vision")
        XCTAssertNil(all[2].detail)
    }

    func testPlayDirect() throws {
        let p = try Fixture.decode(PlayResponse.self, "play_direct")
        XCTAssertEqual(p.mode, .direct)
        XCTAssertFalse(p.mode.isHLS)
        XCTAssertEqual(p.url.relativeString, "/api/stream/0cc026ea414e93ae34913ef5c3049cfd/file")
        XCTAssertEqual(p.seekToMs, 5000)
        XCTAssertEqual(p.startOffsetMs, 0)
        XCTAssertEqual(p.candidate.audio?.first?.channelLayout, "Mono")
        XCTAssertEqual(p.nextEpisode?.name, "Second")
        XCTAssertEqual(p.nextEpisode?.available, true)
        let next = PlaybackTarget.pilot.with(try XCTUnwrap(p.nextEpisode))
        XCTAssertEqual(next, .second)
        XCTAssertEqual(next.episodeId, PlaybackTarget.secondID)
        XCTAssertEqual(p.selectedAudio?.index, 1)
        // A kind this app doesn't know decodes, and is never offered.
        XCTAssertEqual(p.segments?.map(\.kind), [.intro, .credits, .other])
        XCTAssertNil(try Fixture.decode(PlayResponse.self, "play_remux").segments)
    }

    func testPlayRemuxSubtitles() throws {
        let p = try Fixture.decode(PlayResponse.self, "play_remux")
        XCTAssertEqual(p.mode, .remux)
        XCTAssertEqual(p.startOffsetMs, 12_000)
        XCTAssertEqual(p.subtitleTracks.map(\.id), ["s2", "x0"])
        XCTAssertEqual(p.subtitleTracks[1].forced, true)
        XCTAssertTrue(p.subtitleTracks[1].external)
        XCTAssertTrue(p.subtitleTracks[0].isTextBased)
        XCTAssertNil(p.subtitleTracks[0].title)
        XCTAssertNil(p.nextEpisode)
        XCTAssertEqual(p.reasons, ["container mkv → HLS"])
    }

    /// The server names every track and picks the one to turn on; the app shows and does what it says.
    func testPlayServerLabelsAndSubtitleChoice() throws {
        var json = try XCTUnwrap(JSONSerialization.jsonObject(with: Fixture.data("play_remux")) as? [String: Any])
        var tracks = try XCTUnwrap(json["subtitleTracks"] as? [[String: Any]])
        tracks[0]["label"] = "English"
        tracks.append(["id": "a0", "codec": "webvtt", "language": "fr", "forced": false, "isDefault": false, "external": true,
                       "url": "/api/subtitles/abc.def.vtt", "detail": "OpenSubtitles v3", "label": "French · OpenSubtitles v3"])
        json["subtitleTracks"] = tracks
        json["selectedSubtitleId"] = "a0"
        let p = try JSONDecoder().decode(PlayResponse.self, from: JSONSerialization.data(withJSONObject: json))
        XCTAssertEqual(p.selectedSubtitleId, "a0")
        XCTAssertEqual(p.subtitleTracks.map(\.displayTitle).first, "English")
        XCTAssertEqual(p.subtitleTracks.last?.displayTitle, "French · OpenSubtitles v3")
        XCTAssertTrue(p.subtitleTracks.last?.isShowable == true)
    }

    /// The server's filters: the app only matches tags.
    func testSourceListFilters() throws {
        let json = """
        {"items":[
          {"id":"hash:a","fileId":0,"provider":"torbox","name":"A","size":1,"probed":false,"availability":"cached","filterTags":["quality:2160","ready:now"]},
          {"id":"link:b","fileId":0,"provider":"link","name":"B","size":1,"probed":false,"availability":"uncached","filterTags":["quality:1080"]}
        ],
        "filters":[{"id":"quality","title":"Quality","options":[{"id":"quality:2160","label":"4K","count":1},{"id":"quality:1080","label":"1080p","count":1}]}]}
        """
        let list = try JSONDecoder().decode(SourceList.self, from: Data(json.utf8))
        XCTAssertEqual(list.filters.first?.options.map(\.label), ["4K", "1080p"])
        XCTAssertEqual(list.matching([:]).map(\.id), ["hash:a", "link:b"])
        XCTAssertEqual(list.matching(["quality": "quality:1080"]).map(\.id), ["link:b"])
        XCTAssertEqual(list.matching(["quality": "quality:2160", "ready": "ready:now"]).map(\.id), ["hash:a"])
        XCTAssertEqual(list.items[1].provider, .linked)
    }

    func testPlayDevice() throws {
        let p = try Fixture.decode(PlayResponse.self, "play_device")
        XCTAssertEqual(p.mode, .device)
        XCTAssertFalse(p.mode.isHLS, "the device plays the whole file: no offset, seeks in place")
        XCTAssertEqual(p.url.host(), "store-031.weur.tb-cdn.st")
        XCTAssertEqual(p.remux?.audio, "lossless")
        XCTAssertEqual(p.remux?.audioStreamIndex, 1)
        XCTAssertEqual(p.seekToMs, 12_000)
        let text = p.subtitleTracks[0]
        XCTAssertNil(text.url)
        XCTAssertTrue(text.isEmbedded)
        XCTAssertTrue(text.isTextBased)
        XCTAssertEqual(text.streamIndex, 2)
        let pgs = p.subtitleTracks[2]
        XCTAssertFalse(pgs.isEmbedded)
        XCTAssertFalse(pgs.isTextBased)
        XCTAssertTrue(pgs.isPicture, "read from the file and drawn on the device")
        XCTAssertTrue(pgs.isShowable)
        XCTAssertFalse(text.isPicture)
        // Older answers have no plan.
        XCTAssertNil(try Fixture.decode(PlayResponse.self, "play_remux").remux)
    }

    func testCapsAskForDeviceRemux() throws {
        let caps = try JSONSerialization.jsonObject(with: JSONEncoder().encode(ClientCaps.current)) as? [String: Any]
        XCTAssertEqual(caps?["deviceRemux"] as? Bool, true)
    }

    func testPlayTranscodeTracksAndChapters() throws {
        let p = try Fixture.decode(PlayResponse.self, "play_transcode")
        XCTAssertEqual(p.mode, .transcode)
        XCTAssertEqual(p.audioTracks.count, 3)
        XCTAssertEqual(p.selectedAudio?.index, 2)
        XCTAssertTrue(p.audioTracks[0].displayTitle.hasPrefix("TrueHD Atmos 7.1"))
        XCTAssertTrue(p.audioTracks[1].displayTitle.contains("5.1"))
        let pgs = try XCTUnwrap(p.subtitleTracks.last)
        XCTAssertNil(pgs.url)
        XCTAssertFalse(pgs.isTextBased)
        XCTAssertFalse(pgs.isShowable, "only the device reads pictures from the file")
        XCTAssertEqual(p.chapters.map(\.start), [0, 600, 1800])
        XCTAssertNil(p.chapters[1].title)
        XCTAssertEqual(p.nextEpisode?.available, false)
    }

    func testProgress() throws {
        let progress = try Fixture.decode(WatchProgress.self, "progress")
        XCTAssertEqual(progress.positionMs, 13_000)
        XCTAssertTrue(progress.completed)
    }

    func testTargetEncodingOmitsNil() throws {
        let data = try JSONEncoder().encode(PlaybackTarget.bunny)
        let obj = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual(obj["mediaType"] as? String, "movie")
        XCTAssertNil(obj["season"])
    }

    func testFormatting() {
        XCTAssertEqual(Formatting.runtime(minutes: 102), "1h 42m")
        XCTAssertEqual(Formatting.runtime(minutes: 120), "2h")
        XCTAssertNil(Formatting.runtime(minutes: 0))
        XCTAssertEqual(Formatting.runtime(ms: 2_700_000), "45m")
        XCTAssertEqual(LanguageName.normalized("eng"), "en")
        XCTAssertEqual(LanguageName.normalized("en-US"), "en")
        XCTAssertNil(LanguageName.display("und"))
    }

    func testRatingHistoryAndStats() throws {
        var json = try XCTUnwrap(String(data: Fixture.data("movie"), encoding: .utf8))
        json = json.replacingOccurrences(of: "\"myRating\": null", with: "\"myRating\": \"love\"")
        XCTAssertEqual(try JSONDecoder().decode(MovieDetail.self, from: Data(json.utf8)).myRating, .love)

        let history = try Fixture.decode(HistoryPage.self, "history")
        XCTAssertEqual(history.items.count, 1)
        XCTAssertEqual(history.items[0].card.ref, .bunny)
        XCTAssertTrue(history.items[0].completed)
        XCTAssertNotNil(history.items[0].watchedAt)
        XCTAssertNil(history.next)

        let stats = try Fixture.decode(WatchStats.self, "stats")
        XCTAssertEqual(stats.allTime.minutes, 92)
        XCTAssertEqual(stats.thisYear.year, 2026)
        XCTAssertEqual(stats.topGenres.first?.name, "Animation")

        XCTAssertEqual(try Fixture.decode(Me.self, "me").hasPin, false)
    }
}
