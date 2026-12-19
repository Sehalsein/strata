import XCTest
@testable import StrataKit

final class TitleRefTests: XCTestCase {
    private let frierenId = "01938c4e-7f6a-7c3e-9a10-5b2d8f0e4a11"

    func testCatalogueIdKeepsItsType() throws {
        let ref = TitleRef(id: frierenId, type: .show)
        XCTAssertNil(ref.tmdbId)
        XCTAssertEqual(ref.description, "show:\(frierenId)")
        XCTAssertEqual(TitleRef(string: ref.description), ref)
        XCTAssertEqual(TitleRef(string: "movie:\(frierenId)")?.type, .movie)
        for bad in ["", frierenId, "episode:\(frierenId)", "show:", "show:a/b", "show:a b"] {
            XCTAssertNil(TitleRef(string: bad), bad)
        }
    }

    func testOldRefsReadAsTheyCame() throws {
        let ref = try XCTUnwrap(TitleRef(string: "anilist:show:154587"))
        XCTAssertEqual(ref.type, .show)
        XCTAssertEqual(ref.id, "anilist:show:154587")
        XCTAssertNil(ref.tmdbId)
        XCTAssertEqual(ref.description, "anilist:show:154587")
        XCTAssertEqual(TitleRef(string: "tmdb:movie:603"), .tmdb(.movie, 603))
        XCTAssertEqual(TitleRef.tmdb(.show, 1399).tmdbId, 1399)
        XCTAssertEqual(TitleRef(string: "tmdb:movie:2147483647")?.tmdbId, 2_147_483_647)
        for bad in ["tmdb:tv:1", "tmdb:episode:1", "TMDB:movie:1", " tmdb:movie:1"] {
            XCTAssertNil(TitleRef(string: bad), bad)
        }
        // Not an old ref's id: kept as an id, never read as TMDB's.
        XCTAssertNil(TitleRef(string: "tmdb:movie:01")?.tmdbId)
    }

    func testCodableAsOneString() throws {
        let refs = [TitleRef(id: frierenId, type: .movie), TitleRef(id: "anilist:movie:21519", type: .movie)]
        let data = try JSONEncoder().encode(refs)
        XCTAssertEqual(String(decoding: data, as: UTF8.self), #"["movie:\#(frierenId)","anilist:movie:21519"]"#)
        XCTAssertEqual(try JSONDecoder().decode([TitleRef].self, from: data), refs)
        XCTAssertThrowsError(try JSONDecoder().decode([TitleRef].self, from: Data(#"["tmdb:tv:1"]"#.utf8)))
    }

    func testCardByCatalogueId() throws {
        let items = try cards(#"{"items":[{"ref":"\#(frierenId)","type":"show","title":"Frieren","available":[]}]}"#)
        let card = try XCTUnwrap(items.first)
        XCTAssertEqual(card.ref, TitleRef(id: frierenId, type: .show))
        XCTAssertEqual(card.id, "show:\(frierenId)")
    }

    // MARK: - Cards

    private func cards(_ json: String) throws -> [TitleCard] {
        try JSONDecoder().decode(ItemsResponse<TitleCard>.self, from: Data(json.utf8)).items
    }

    func testAShowsCardOpensItsPage() throws {
        let card = try XCTUnwrap(try cards(#"{"items":[{"ref":"\#(frierenId)","type":"show","title":"Frieren","available":[]}]}"#).first)
        XCTAssertNil(card.playbackTarget, "without an episode there's nothing to play yet")
        let movie = try XCTUnwrap(try cards(#"{"items":[{"ref":"\#(TitleRef.bunny.id)","type":"movie","title":"Big Buck Bunny","available":[]}]}"#).first)
        XCTAssertEqual(movie.playbackTarget, .bunny)
    }

    func testContinueCardIdKeepsTheEpisode() throws {
        let json = #"{"items":[{"ref":"\#(frierenId)","type":"show","title":"X","available":[],"episode":{"id":"\#(PlaybackTarget.secondID)","season":1,"episode":3,"name":"Three"}}]}"#
        let card = try XCTUnwrap(try cards(json).first)
        XCTAssertEqual(card.id, "show:\(frierenId)-s1e3")
        XCTAssertEqual(card.playbackTarget, .episode(show: TitleRef(id: frierenId, type: .show), season: 1, episode: 3))
        XCTAssertEqual(card.playbackTarget?.episodeId, PlaybackTarget.secondID)
    }

    /// Broken items are dropped; a title with any id is kept (the server decides what's a title).
    func testListsDropOnlyWhatIsntATitle() throws {
        let json = """
        {"items":[
          {"ref":"imdb:movie:1","type":"movie","title":"Unknown source","available":[]},
          {"ref":"tmdb:tv:1","type":"show","title":"Any id","available":[]},
          {"type":"show","title":"No id at all","available":[]},
          {"title":"Not a card"},
          "nonsense",
          {"ref":"tmdb:movie:603","type":"movie","title":"Kept","available":[]},
          {"ref":"anilist:movie:21519","type":"movie","title":"Also kept","available":[]}
        ]}
        """
        XCTAssertEqual(try cards(json).map(\.title), ["Unknown source", "Any id", "Kept", "Also kept"])

        let shelves = try JSONDecoder().decode(ItemsResponse<Shelf>.self, from: Data("""
        {"items":[{"key":"a","title":"A","kind":"titles","items":[
          {"ref":"imdb:movie:1","type":"movie","title":"Gone","available":[]},
          {"ref":"anilist:show:2","type":"show","title":"Here","available":[]}]}]}
        """.utf8)).items
        XCTAssertEqual(shelves.first?.items.map(\.title), ["Gone", "Here"])
    }

    func testShowPageWithOtherSeasons() throws {
        var show = try JSONSerialization.jsonObject(with: Fixture.data("show")) as! [String: Any]
        show["related"] = [["ref": frierenId, "type": "show", "title": "Season 2", "available": []],
                           ["type": "show", "title": "No id", "available": []]]
        let detail = try JSONDecoder().decode(ShowDetail.self, from: JSONSerialization.data(withJSONObject: show))
        XCTAssertEqual(detail.ref, .testShow)
        XCTAssertEqual(detail.related.map(\.title), ["Season 2"])
        XCTAssertEqual(detail.upNextTarget, .pilot)
        XCTAssertEqual(detail.upNextTarget?.episodeId, PlaybackTarget.pilotID)
        XCTAssertEqual(try Fixture.decode(ShowDetail.self, "show").related, [], "none sent")
        XCTAssertEqual(try Fixture.decode(MovieDetail.self, "movie").target, .bunny)
    }

    // MARK: - Playback targets

    func testTargetKeptBeforeRefsReadsAsTMDBs() throws {
        let old = Data(#"{"mediaType":"episode","tmdbId":1399,"season":1,"episode":2}"#.utf8)
        XCTAssertEqual(try JSONDecoder().decode(PlaybackTarget.self, from: old), .episode(show: .tmdb(.show, 1399), season: 1, episode: 2))
        let movie = Data(#"{"mediaType":"movie","tmdbId":603}"#.utf8)
        XCTAssertEqual(try JSONDecoder().decode(PlaybackTarget.self, from: movie), .movie(.tmdb(.movie, 603)))
    }

    func testTargetRoundTrips() throws {
        for target in [PlaybackTarget.bunny, .second,
                       .episode(show: TitleRef(id: "anilist:show:154587", type: .show), season: 1, episode: 28)] {
            let back = try JSONDecoder().decode(PlaybackTarget.self, from: JSONEncoder().encode(target))
            XCTAssertEqual(back, target)
            XCTAssertEqual(back.episodeId, target.episodeId, "a download kept on this device knows its episode offline")
        }
    }

    /// The same episode is the same target, whether or not its id came with it.
    func testTargetIsTheSameWithOrWithoutItsEpisodesId() {
        let bare = PlaybackTarget.episode(show: .testShow, season: 1, episode: 2)
        XCTAssertEqual(bare, .second)
        XCTAssertEqual(Set([bare, .second]).count, 1)
    }

    func testDownloadKeptBeforeRefsStillMatches() throws {
        // The id and the target as an older app kept them.
        let target = try JSONDecoder().decode(PlaybackTarget.self, from: Data(#"{"mediaType":"movie","tmdbId":42}"#.utf8))
        XCTAssertEqual(DownloadItem.id(signInID: "me", target: target), "me:movie:42::")
        XCTAssertEqual(DownloadItem.id(signInID: "me", target: .movie(.tmdb(.movie, 42))), "me:movie:42::")
        XCTAssertEqual(DownloadItem.id(signInID: "me", target: .episode(show: TitleRef(id: "anilist:show:7", type: .show), season: 1, episode: 2)),
                       "me:episode:anilist:show:7:1:2")
    }

    func testQueueKeptBeforeRefsIsRead() async throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("queue-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: url) }
        let old = #"[{"signInID":"me","target":{"mediaType":"movie","tmdbId":42},"positionMs":1000,"durationMs":9000,"at":0}]"#
        try Data(old.utf8).write(to: url)
        let queue = ProgressQueue(url: url)
        let kept = await queue.isEmpty
        XCTAssertFalse(kept)
        StubProtocol.reset { req in
            req.url?.path == "/api/v2/lookup" ? .json(200, ["ref": TitleRef.bunny.id, "type": "movie", "itemId": TitleRef.bunny.id]) : .fixture("progress")
        }
        await queue.flush(client: StrataClient(baseURL: URL(string: "http://strata.test:8420")!, token: "tok", session: StubProtocol.session(), cacheTTL: 0), signInID: "me")
        XCTAssertEqual(StubProtocol.recorded.map { $0.url!.path + ($0.url!.query.map { "?\($0)" } ?? "") },
                       ["/api/v2/lookup?ref=tmdb:movie:42", "/api/v2/me/progress/\(TitleRef.bunny.id)"])
        let sent = await queue.isEmpty
        XCTAssertTrue(sent)
    }
}

/// Links, Shortcuts and downloads kept by older versions name titles by their source
/// ("tmdb:show:9001"): the server says what they are in its catalogue.
final class LegacyRefClientTests: XCTestCase {
    private let old = TitleRef.tmdb(.show, 9001)
    private func client(ttl: TimeInterval = 0) -> StrataClient {
        StrataClient(baseURL: URL(string: "http://strata.test:8420")!, token: "tok", session: StubProtocol.session(), cacheTTL: ttl)
    }
    private var requests: [String] {
        StubProtocol.recorded.map { "\($0.httpMethod!) \($0.url!.path)" + ($0.url!.query.map { "?\($0)" } ?? "") }
    }

    private func stub() {
        StubProtocol.reset { req in
            let path = req.url!.path
            if path == "/api/v2/lookup" {
                let episode: Any = req.url!.query!.contains("episode=2") ? PlaybackTarget.secondID : NSNull()
                return .json(200, ["ref": TitleRef.testShow.id, "type": "show", "itemId": episode])
            }
            if path.contains("/seasons/") { return .fixture("season") }
            if path.contains("/titles/") { return .fixture("show") }
            if path.contains("/progress/") { return .fixture("progress") }
            return .noContent
        }
    }

    func testAnOldRefIsLookedUpOnce() async throws {
        stub()
        let c = client(ttl: 60)
        let show = try await c.show(old)
        XCTAssertEqual(show.ref, .testShow, "from here on it's known by its catalogue id")
        _ = try await c.season(show: old, 1)
        try await c.setWatchlist(old, true)
        XCTAssertEqual(requests, [
            "GET /api/v2/lookup?ref=tmdb:show:9001",
            "GET /api/v2/titles/\(TitleRef.testShow.id)",
            "GET /api/v2/titles/\(TitleRef.testShow.id)/seasons/1",
            "PUT /api/v2/me/watchlist/\(TitleRef.testShow.id)",
        ])
        // Adding it to My List dropped the page that was kept under its catalogue id.
        _ = try await c.show(.testShow)
        XCTAssertEqual(requests.last, "GET /api/v2/titles/\(TitleRef.testShow.id)")
        XCTAssertEqual(requests.count, 5)
    }

    func testAnEpisodeWithoutItsIdIsLookedUp() async throws {
        stub()
        try await client().reportProgress(.episode(show: old, season: 1, episode: 2), positionMs: 1, durationMs: 2)
        // One from the catalogue, whose episode id wasn't kept with it.
        try await client().setWatched(.episode(show: .testShow, season: 1, episode: 2), true)
        XCTAssertEqual(requests, [
            "GET /api/v2/lookup?ref=tmdb:show:9001&season=1&episode=2",
            "PUT /api/v2/me/progress/\(PlaybackTarget.secondID)",
            "GET /api/v2/lookup?ref=\(TitleRef.testShow.id)&season=1&episode=2",
            "PUT /api/v2/me/watched/\(PlaybackTarget.secondID)",
        ])
    }

    /// Play Next from an old download: the show keeps its old ref, the episode is the server's.
    func testAnEpisodesOwnIdIsKeptWithAnOldRef() async throws {
        stub()
        try await client().reportProgress(.episode(show: old, season: 2, episode: 9, id: PlaybackTarget.secondID), positionMs: 1, durationMs: 2)
        XCTAssertEqual(requests, [
            "GET /api/v2/lookup?ref=tmdb:show:9001",
            "PUT /api/v2/me/progress/\(PlaybackTarget.secondID)",
        ])
    }

    func testAnEpisodeTheCatalogueHasntGot() async throws {
        stub()
        do {
            try await client().setWatched(.episode(show: old, season: 1, episode: 9), true)
            XCTFail("expected 404")
        } catch let e as StrataError { XCTAssertTrue(e.isNotFound) }
        XCTAssertEqual(requests, ["GET /api/v2/lookup?ref=tmdb:show:9001&season=1&episode=9"])
    }
}
