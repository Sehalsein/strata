import AVFoundation
import XCTest
import StrataKit
@testable import StrataPlayerUI

/// A downloaded MKV plays from disk through the device engine, with no server: from where
/// it was left, with its embedded subtitles, and progress kept for later.
@MainActor
final class OfflinePlayTests: XCTestCase {
    private var fixture: URL {
        URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("Fixtures/hevc_eac3_srt.mkv")
    }

    private func clip(positionMs: Int, durationMs: Int = 20_000) throws -> DownloadItem {
        let json: [String: Any] = [
            "fileId": 1, "url": "https://cdn.torbox.test/1", "mode": "device",
            "remux": ["audio": "copy", "audioStreamIndex": 1, "videoStreamIndex": 0, "stripDolbyVision": false],
            "durationMs": durationMs,
            "candidate": ["id": "file:1", "fileId": 1, "provider": "torbox", "name": "Clip.mkv", "size": 1_000_000, "probed": true],
            "audioTracks": [["index": 1, "codec": "eac3", "channels": 6, "selected": true]],
            "subtitleTracks": [["id": "s2", "codec": "subrip", "language": "eng", "forced": false, "isDefault": false, "external": false,
                                "url": NSNull(), "embedded": true, "streamIndex": 2]],
            "chapters": [],
        ]
        let response = try JSONDecoder().decode(DownloadResponse.self, from: JSONSerialization.data(withJSONObject: json))
        var item = DownloadItem(signInID: "me", target: .movie(.tmdb(.movie, 1)), title: "Clip", subtitle: nil, artworkURL: nil, response: response)
        item.positionMs = positionMs
        return item
    }

    /// A copy that dies mid-play leaves the engine's clock at 0. The position it got to must
    /// survive that: it's what's saved, and where the next copy starts.
    func testKeepsThePositionWhenTheEngineStops() async throws {
        let item = try clip(positionMs: 6_000)
        let engine = PlayerEngine()
        engine.toggleMute()
        var kept: [Int] = []
        engine.onProgress = { _, ms, _ in kept.append(ms) }
        await engine.load(offline: item.playResponse(fileURL: fixture, resumeMs: item.positionMs), target: item.target, meta: PlaybackMeta(title: "Clip"))
        XCTAssertEqual(engine.status, .playing, "\(engine.status)")

        engine.aether.stop()
        try await Task.sleep(for: .milliseconds(300)) // the clock's reset arrives on a later turn
        XCTAssertEqual(engine.aether.clock.currentTime, 0)
        XCTAssertGreaterThanOrEqual(engine.position, 5.4)
        XCTAssertGreaterThanOrEqual(try XCTUnwrap(engine.resumeMs), 5_400, "the next copy starts here")
        await engine.unload()
        XCTAssertGreaterThanOrEqual(try XCTUnwrap(kept.last), 5_400, "and this is what's saved")
    }

    /// An add-on's "Opened on a different connection" clip, in place of a 98-minute film:
    /// it fails like any copy that won't play, and nothing is saved over the film's position.
    func testAMessageInTheFilmsPlaceIsNotPlayedOrSaved() async throws {
        let item = try clip(positionMs: 3_000_000, durationMs: 5_888_000)
        let engine = PlayerEngine()
        engine.toggleMute()
        var kept: [Int] = []
        engine.onProgress = { _, ms, _ in kept.append(ms) }
        await engine.load(offline: item.playResponse(fileURL: fixture, resumeMs: item.positionMs), target: item.target, meta: PlaybackMeta(title: "Clip"))
        guard case .failed = engine.status else { return XCTFail("\(engine.status)") }
        XCTAssertEqual(engine.resumeMs, 3_000_000, "the next copy starts where the film was left")
        await engine.unload()
        XCTAssertEqual(kept, [])
    }

    func testOnlyAFarShorterVideoIsAStandIn() {
        XCTAssertTrue(PlayerEngine.isStandIn(length: 20, for: 5_888))
        XCTAssertFalse(PlayerEngine.isStandIn(length: 5_700, for: 5_888), "another cut")
        XCTAssertFalse(PlayerEngine.isStandIn(length: 0, for: 5_888), "length not known")
        XCTAssertFalse(PlayerEngine.isStandIn(length: 1_300, for: 1_400), "an episode")
    }

    func testPlaysADownloadedFileWithoutAServer() async throws {
        let item = try clip(positionMs: 6_000)
        let engine = PlayerEngine() // no client: nothing goes to a server
        engine.toggleMute()
        var kept: [Int] = []
        engine.onProgress = { _, ms, _ in kept.append(ms) }
        let undelivered = Counter()
        engine.onUndeliveredProgress = { _, _, _ in undelivered.add() }

        await engine.load(offline: item.playResponse(fileURL: fixture, resumeMs: item.positionMs), target: item.target, meta: PlaybackMeta(title: "Clip"))
        XCTAssertEqual(engine.status, .playing, "\(engine.status)")
        XCTAssertEqual(engine.session?.isOffline, true)
        XCTAssertEqual(engine.position, 6, accuracy: 0.6, "resumes where it was left")
        XCTAssertEqual(engine.subtitleTracks.first?.isEmbedded, true)

        // Plays on. Waits for it rather than a fixed time: on a busy CI runner the decoder
        // can take a couple of seconds to get going (it sat at 6.0 after 2s on one run).
        let deadline = ContinuousClock.now + .seconds(10)
        while engine.position <= 6.5, ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(100))
        }
        XCTAssertGreaterThan(engine.position, 6.5, "plays on")
        await engine.seek(to: 15)
        XCTAssertEqual(engine.position, 15, accuracy: 0.6)
        engine.pause()
        XCTAssertFalse(kept.isEmpty, "positions are kept for the download")
        XCTAssertGreaterThan(undelivered.value, 0, "and queued for the server")
        await engine.unload()
    }
}

private final class Counter: @unchecked Sendable {
    private let lock = NSLock()
    private var count = 0
    var value: Int { lock.withLock { count } }
    func add() { lock.withLock { count += 1 } }
}
