import SwiftUI
import XCTest
import StrataKit
@testable import StrataPlayerUI

/// The player's info card: which badges a file earns, in the TV app's order.
final class MediaBadgeTests: XCTestCase {
    /// A play response for one file, with just what the badges read.
    private func session(name: String, resolution: Int, hdr: String? = nil, release: String = "bluray", videoCodec: String = "hevc",
                         codec: String, channels: Int,
                         audioTitle: String? = nil, describedAudio: Bool = false, subtitleTitles: [String?] = [],
                         stripDolbyVision: Bool? = nil) throws -> PlayResponse {
        var json: [String: Any] = [
            "sessionId": "s", "mode": stripDolbyVision == nil ? "direct" : "device", "url": "/api/stream/s/file",
            "startOffsetMs": 0, "seekToMs": 0, "durationMs": 7_200_000,
            "candidate": [
                "id": "file:1", "fileId": 1, "provider": "local", "name": name, "size": 60_000_000_000,
                "resolution": resolution, "source": release, "videoCodec": videoCodec, "hdr": hdr as Any? ?? NSNull(),
                "audio": [["codec": codec, "channels": channels]], "durationMs": 7_200_000,
                "probed": true, "availability": "ready",
            ],
            "audioTracks": [["index": 1, "codec": codec, "channels": channels, "title": audioTitle as Any? ?? NSNull(), "selected": true]],
            "subtitleTracks": subtitleTitles.enumerated().map { i, title in
                ["id": "s\(i + 2)", "codec": "subrip", "language": "eng", "title": title as Any? ?? NSNull(),
                 "forced": false, "isDefault": false, "external": false, "url": "/api/stream/s/subtitles/s\(i + 2).vtt"] as [String: Any]
            },
            "chapters": [], "reasons": [],
        ]
        if describedAudio {
            json["audioTracks"] = (json["audioTracks"] as! [[String: Any]])
                + [["index": 2, "codec": codec, "channels": channels, "title": "English Audio Description", "selected": false]]
        }
        if let stripDolbyVision {
            json["remux"] = ["audio": "copy", "stripDolbyVision": stripDolbyVision]
        }
        return try JSONDecoder().decode(PlayResponse.self, from: JSONSerialization.data(withJSONObject: json))
    }

    private func texts(_ badges: [MediaBadge]) -> [String] {
        badges.map { $0.style == .dolby ? "Dolby \($0.text)" : $0.text }
    }

    func testFourKDolbyVisionAtmos() throws {
        let s = try session(name: "Dune.Part.Two.2024.2160p.UHD.BluRay.REMUX.DV.HDR10.TrueHD.Atmos.7.1.mkv",
                            resolution: 2160, hdr: "dv", codec: "truehd", channels: 8,
                            subtitleTitles: ["English", "English SDH"])
        let badges = MediaBadge.badges(certification: "PG-13", session: s)
        XCTAssertEqual(texts(badges), ["PG-13", "4K", "Dolby Vision", "Dolby Atmos", "CC", "SDH"])
        XCTAssertEqual(badges.map(\.style), [.outline, .plate, .dolby, .dolby, .outline, .outline])
        // Atmos says the channels already.
        XCTAssertFalse(texts(badges).contains("7.1"))
    }

    func testDolbyVisionStrippedForThisDeviceShowsHDR() throws {
        let s = try session(name: "Film.2160p.DV.mkv", resolution: 2160, hdr: "dv", codec: "eac3", channels: 6, stripDolbyVision: true)
        let badges = MediaBadge.badges(certification: nil, session: s)
        XCTAssertEqual(texts(badges), ["4K", "HDR", "Dolby Digital Plus", "5.1"])
        // Only Vision and Atmos take Dolby's two-line mark: the other names are too long for it.
        XCTAssertEqual(badges.map(\.style), [.plate, .plate, .outline, .outline])
    }

    func testHDR10WithDTSHD() throws {
        let s = try session(name: "Film.2160p.HDR10.DTS-HD.MA.7.1.mkv", resolution: 2160, hdr: "hdr10", codec: "dts", channels: 8,
                            audioTitle: "DTS-HD MA 7.1")
        XCTAssertEqual(texts(MediaBadge.badges(certification: "R", session: s)), ["R", "4K", "HDR10", "DTS-HD", "7.1"])
    }

    func testAudioDescriptionAndStereo() throws {
        let s = try session(name: "Show.S01E01.1080p.WEB-DL.mkv", resolution: 1080, codec: "aac", channels: 2, describedAudio: true)
        XCTAssertEqual(texts(MediaBadge.badges(certification: "TV-PG", session: s)), ["TV-PG", "1080p", "AD"])
    }

    /// Choose Source: a copy's picture and sound, then its release and codec.
    func testSourceListBadges() throws {
        let remux = try session(name: "Dune.Part.Two.2024.2160p.UHD.BluRay.REMUX.DV.HDR10.TrueHD.Atmos.7.1.mkv",
                                resolution: 2160, hdr: "dv", codec: "truehd", channels: 8).candidate
        XCTAssertEqual(texts(MediaBadge.badges(for: remux)), ["4K", "Dolby Vision", "Dolby Atmos", "Blu-ray", "HEVC"])
        let web = try session(name: "The.Simpsons.S01E05.1080p.WEB-DL.DD+5.1.H.264.mkv", resolution: 1080,
                              release: "web", videoCodec: "h264", codec: "eac3", channels: 6).candidate
        XCTAssertEqual(texts(MediaBadge.badges(for: web)), ["1080p", "Dolby Digital Plus", "5.1", "WEB", "H.264"])
    }

    /// A title page's: the rating, then the picture and sound of the copy Play picks; no
    /// release or codec, and nothing of the stream (subtitles, audio description).
    func testTitlePageBadges() throws {
        let remux = try session(name: "Dune.Part.Two.2024.2160p.UHD.BluRay.REMUX.DV.HDR10.TrueHD.Atmos.7.1.mkv",
                                resolution: 2160, hdr: "dv", codec: "truehd", channels: 8,
                                subtitleTitles: ["English", "English SDH"]).candidate
        XCTAssertEqual(texts(MediaBadge.titleBadges(certification: "PG-13", file: remux)), ["PG-13", "4K", "Dolby Vision", "Dolby Atmos"])
        let web = try session(name: "The.Simpsons.S01E05.1080p.WEB-DL.DD+5.1.H.264.mkv", resolution: 1080,
                              release: "web", videoCodec: "h264", codec: "eac3", channels: 6).candidate
        XCTAssertEqual(texts(MediaBadge.titleBadges(certification: nil, file: web)), ["1080p", "Dolby Digital Plus", "5.1"])
        // Nothing plays yet: the rating alone, or nothing.
        XCTAssertEqual(texts(MediaBadge.titleBadges(certification: "TV-MA", file: nil)), ["TV-MA"])
        XCTAssertTrue(MediaBadge.titleBadges(certification: nil, file: nil).isEmpty)
    }

    func testOnlyTheRatingBeforeTheStreamLoads() {
        XCTAssertEqual(texts(MediaBadge.badges(certification: "TV-14", session: nil)), ["TV-14"])
        XCTAssertTrue(MediaBadge.badges(certification: "  ", session: nil).isEmpty)
    }

    /// "Atmos" is a word in a file's name, not any part of one: a film called Atmosphere in
    /// plain Dolby Digital Plus 5.1 is just that.
    func testFormatWordsAreWholeWords() throws {
        let film = try session(name: "Atmosphere.2026.1080p.WEB-DL.mkv", resolution: 1080, codec: "eac3", channels: 6).candidate
        XCTAssertEqual(texts(MediaBadge.titleBadges(certification: nil, file: film)), ["1080p", "Dolby Digital Plus", "5.1"])
        let glued = try session(name: "Film.2024.2160p.WEB-DL.DDP5.1Atmos.mkv", resolution: 2160, codec: "eac3", channels: 6).candidate
        XCTAssertEqual(texts(MediaBadge.titleBadges(certification: nil, file: glued)), ["4K", "Dolby Atmos"])
        XCTAssertTrue(MediaBadge.mentions(["English [SDH]"], any: ["sdh"]))
        XCTAssertTrue(MediaBadge.mentions(["DTS-HD.MA.7.1"], any: ["dts-hd"]))
        XCTAssertFalse(MediaBadge.mentions(["Subtitles (Swedish)"], any: ["sdh"]))
    }

    /// The Audio menu's choice, not the session's first pick, names the sound.
    func testBadgesFollowTheAudioPlaying() throws {
        let s = try session(name: "Film.2160p.TrueHD.Atmos.7.1.mkv", resolution: 2160, codec: "truehd", channels: 8)
        let stereo = try JSONDecoder().decode(AudioTrack.self, from: Data(#"{"index": 9, "codec": "aac", "channels": 2, "title": "Commentary", "selected": false}"#.utf8))
        XCTAssertEqual(texts(MediaBadge.badges(certification: nil, session: s)), ["4K", "Dolby Atmos"])
        XCTAssertEqual(texts(MediaBadge.badges(certification: nil, session: s, audio: stereo)), ["4K"])
        // A dub in Dolby Digital Plus: the Atmos in the file's name is the first track's.
        let dub = try JSONDecoder().decode(AudioTrack.self, from: Data(#"{"index": 3, "codec": "eac3", "channels": 6, "title": "Deutsch", "selected": false}"#.utf8))
        XCTAssertEqual(texts(MediaBadge.badges(certification: nil, session: s, audio: dub)), ["4K", "Dolby Digital Plus", "5.1"])
    }

#if canImport(UIKit)
    /// The TV app's row ("2024 · 45min", 18+, 4K, Dolby Vision, Dolby Atmos, CC, SDH, AD) set
    /// with our badges, without Dolby's symbol and with it, to set beside a screenshot of the TV app's.
    @MainActor
    func testRenderDolbyComparison() throws {
        guard let dir = ProcessInfo.processInfo.environment["STRATA_SHOTS"] else { throw XCTSkip("no STRATA_SHOTS") }
        XCTAssertNotNil(UIFont(name: "AvenirNext-Medium", size: 12), "the Dolby mark's face should be on this system")
        let badges = [
            MediaBadge(text: "18+", style: .outline, spoken: "18+"), MediaBadge(text: "4K", style: .plate, spoken: "4K"),
            MediaBadge(text: "Vision", style: .dolby, spoken: "Dolby Vision"), MediaBadge(text: "Atmos", style: .dolby, spoken: "Dolby Atmos"),
            MediaBadge(text: "CC", style: .outline, spoken: "CC"), MediaBadge(text: "SDH", style: .outline, spoken: "SDH"),
            MediaBadge(text: "AD", style: .outline, spoken: "AD"),
        ]
        let view = VStack(alignment: .leading, spacing: 14) {
            ForEach([false, true], id: \.self) { symbol in
                HStack(spacing: 10) {
                    Text(verbatim: "2024 · 45min").font(.system(size: 21)).padding(.trailing, 2)
                    ForEach(badges) { MediaBadgeView(badge: $0, height: 19, dolbySymbol: symbol) }
                }
            }
        }
        .padding(.horizontal, 31).padding(.vertical, 12)
        .foregroundStyle(Color(white: 0.85))
        .background(Color(red: 0.2, green: 0.17, blue: 0.12))
        .fixedSize()
        let renderer = ImageRenderer(content: view)
        renderer.scale = 2
        let image = try XCTUnwrap(renderer.uiImage?.pngData())
        try image.write(to: URL(fileURLWithPath: dir).appendingPathComponent("dolby-comparison.png"))
    }

    /// TEST_RUNNER_STRATA_SHOTS=<dir> writes the badges as a picture there, for a look.
    @MainActor
    func testRenderForReview() throws {
        guard let dir = ProcessInfo.processInfo.environment["STRATA_SHOTS"] else { throw XCTSkip("no STRATA_SHOTS") }
        let rows = try [
            MediaBadge.badges(certification: "PG-13", session: session(
                name: "Film.2160p.REMUX.DV.TrueHD.Atmos.mkv", resolution: 2160, hdr: "dv", codec: "truehd", channels: 8,
                subtitleTitles: ["English", "English SDH"])),
            MediaBadge.badges(certification: "R", session: session(
                name: "Film.2160p.HDR10+.DTS-X.mkv", resolution: 2160, hdr: "hdr10+", codec: "dts", channels: 8, audioTitle: "DTS:X")),
            MediaBadge.badges(certification: "TV-14", session: session(
                name: "Show.S01E05.1080p.WEB-DL.DDP5.1.mkv", resolution: 1080, codec: "eac3", channels: 6, subtitleTitles: ["English"])),
            MediaBadge.badges(certification: nil, session: session(
                name: "Old.Film.720p.HDTV.AC3.mkv", resolution: 720, hdr: "hlg", codec: "ac3", channels: 6)),
        ]
        let sources = try [
            MediaBadge.badges(for: session(name: "Film.2160p.UHD.BluRay.REMUX.DV.TrueHD.Atmos.mkv", resolution: 2160, hdr: "dv",
                                           codec: "truehd", channels: 8).candidate),
            MediaBadge.badges(for: session(name: "Show.S01E05.1080p.WEB-DL.DDP5.1.H.264.mkv", resolution: 1080,
                                           release: "web", videoCodec: "h264", codec: "eac3", channels: 6).candidate),
        ]
        // The player's card (light on dark), then Choose Source's rows (ink on a light row).
        let view = VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 24) {
                ForEach(rows.indices, id: \.self) { i in
                    HStack(spacing: 12) { ForEach(rows[i]) { MediaBadgeView(badge: $0) } }
                }
            }
            .padding(32)
            .frame(maxWidth: .infinity, alignment: .leading)
            .foregroundStyle(.white)
            .background(Color(white: 0.16))
            VStack(alignment: .leading, spacing: 24) {
                ForEach(sources.indices, id: \.self) { i in
                    HStack(spacing: 12) { ForEach(sources[i]) { MediaBadgeView(badge: $0) } }
                }
            }
            .padding(32)
            .frame(maxWidth: .infinity, alignment: .leading)
            .foregroundStyle(Color(white: 0.3))
            .background(Color(white: 0.94))
        }
        .fixedSize()
        let renderer = ImageRenderer(content: view)
        renderer.scale = 2
        let image = try XCTUnwrap(renderer.uiImage?.pngData())
        try image.write(to: URL(fileURLWithPath: dir).appendingPathComponent("media-badges.png"))
    }
#endif
}
