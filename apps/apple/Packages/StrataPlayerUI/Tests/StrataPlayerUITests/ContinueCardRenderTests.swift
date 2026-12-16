#if os(iOS)
import SwiftUI
import XCTest
import StrataDesign

/// Home's Continue Watching cards as a picture, for a look: one with the title's art and logo,
/// one with a long name and no logo or art, and a film, at the width Home gives them on this
/// device. TEST_RUNNER_STRATA_SHOTS=<dir> writes `continue-cards-<phone|pad>.png` there; the
/// art comes from TMDB, so it needs the network.
final class ContinueCardRenderTests: XCTestCase {
    @MainActor
    func testRenderForReview() async throws {
        guard let dir = ProcessInfo.processInfo.environment["STRATA_SHOTS"] else { throw XCTSkip("no STRATA_SHOTS") }
        let backdrop = try XCTUnwrap(URL(string: "https://image.tmdb.org/t/p/w1280/hrfP9BQ4mOMZOa8nHbFJLSDHBLz.jpg"))
        let logo = try XCTUnwrap(URL(string: "https://image.tmdb.org/t/p/w500/4aH1M0GMxnRQW9zWwKqHMZtgTI2.png"))
        // The sizes the card asks for, so it finds them loaded.
        RemoteImage<EmptyView>.prefetch(backdrop, maxPixel: 960)
        RemoteImage<EmptyView>.prefetch(logo, maxPixel: 600)
        try await Task.sleep(for: .seconds(6))

        let more = Image(systemName: "ellipsis").font(.footnote.weight(.bold)).foregroundStyle(.white).frame(width: 44, height: 44)
        let width = Metrics.landscapeWidth
        let view = VStack(alignment: .leading, spacing: 12) {
            Text(verbatim: "Continue Watching").font(.title2.weight(.semibold)).foregroundStyle(.white)
            HStack(alignment: .top, spacing: 12) {
                ContinueCard(id: "a", title: "Law & Order", episodeTitle: "Prescription for Death", line: "S1 · E1 · 21m left",
                             imageURL: backdrop, logoURL: logo, progress: 0.18, width: width) {} actions: { more }
                ContinueCard(id: "b", title: "Magic Repo Man: Dumped by My Party, I'll Cash in with a Cute Support Fairy to Become the Strongest!",
                             episodeTitle: "Kicked Out", line: "S1 · E1 · 21m left", imageURL: nil, logoURL: nil, progress: 0.05, width: width) {} actions: { more }
                ContinueCard(id: "c", title: "A Film Without a Logo", line: "1h 12m left", imageURL: nil, logoURL: nil, progress: 0.4, width: width) {} actions: { more }
            }
        }
        .padding(20)
        .background(Color(red: 0.04, green: 0.05, blue: 0.07))
        .environment(\.colorScheme, .dark)
        .fixedSize()
        let renderer = ImageRenderer(content: view)
        renderer.scale = 3
        let png = try XCTUnwrap(renderer.uiImage?.pngData())
        let device = UIDevice.current.userInterfaceIdiom == .pad ? "pad" : "phone"
        try png.write(to: URL(fileURLWithPath: dir).appendingPathComponent("continue-cards-\(device).png"))
    }
}
#endif
