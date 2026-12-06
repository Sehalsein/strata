import Foundation
import StrataKit
import XCTest
@testable import StrataPlayerUI

/// Up Next keeps the subtitles picked for the episode before: the same language and kind in
/// the next one, whatever its track ids.
final class SubtitleCarryTests: XCTestCase {
    private func track(_ id: String, _ language: String?, title: String? = nil, forced: Bool = false, external: Bool = false, label: String? = nil) throws -> SubtitleTrack {
        var json: [String: Any] = ["id": id, "codec": "subrip", "forced": forced, "isDefault": false, "external": external, "url": "/api/subtitles/\(id).vtt"]
        if let language { json["language"] = language }
        if let title { json["title"] = title }
        if let label { json["label"] = label }
        return try JSONDecoder().decode(SubtitleTrack.self, from: JSONSerialization.data(withJSONObject: json))
    }

    func testTheSameLanguageIsPickedWhateverItsId() throws {
        let wanted = try track("s3", "eng")
        let next = [try track("s2", "spa"), try track("s4", "en")]
        XCTAssertEqual(PlayerEngine.matchingSubtitle(wanted, in: next)?.id, "s4")
    }

    func testForcedOnlyMatchesForced() throws {
        let full = try track("s3", "eng")
        let next = [try track("s2", "eng", forced: true), try track("s5", "eng")]
        XCTAssertEqual(PlayerEngine.matchingSubtitle(full, in: next)?.id, "s5")
        XCTAssertEqual(PlayerEngine.matchingSubtitle(try track("s9", "eng", forced: true), in: next)?.id, "s2")
    }

    func testTheSameNameWinsAmongOneLanguage() throws {
        let wanted = try track("s4", "eng", title: "SDH")
        let next = [try track("s3", "eng", title: "Full"), try track("s4", "eng", title: "SDH")]
        XCTAssertEqual(PlayerEngine.matchingSubtitle(wanted, in: next)?.id, "s4")
        // An added track stays an added one, when the next episode has both.
        let added = try track("x1", "fre", external: true, label: "French · OpenSubtitles")
        let more = [try track("s2", "fre"), try track("x0", "fre", external: true, label: "French · OpenSubtitles")]
        XCTAssertEqual(PlayerEngine.matchingSubtitle(added, in: more)?.id, "x0")
    }

    func testNothingWhenTheLanguageIsMissing() throws {
        XCTAssertNil(PlayerEngine.matchingSubtitle(try track("s3", "eng"), in: [try track("s2", "spa")]))
        // No language: only a track of the same name.
        XCTAssertNil(PlayerEngine.matchingSubtitle(try track("s3", nil, title: "Commentary"), in: [try track("s2", nil, title: "Other")]))
        XCTAssertEqual(PlayerEngine.matchingSubtitle(try track("s3", nil, title: "Commentary"), in: [try track("s7", nil, title: "Commentary")])?.id, "s7")
    }
}
