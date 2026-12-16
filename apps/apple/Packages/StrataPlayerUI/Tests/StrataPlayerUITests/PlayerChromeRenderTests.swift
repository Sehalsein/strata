#if os(iOS)
import SwiftUI
import UIKit
import XCTest
import StrataDesign
@testable import StrataPlayerUI

/// The iPhone and iPad player controls as pictures, for a look: landscape (and on iPad
/// portrait, and a narrow Split View window; the player is landscape on iPhone), in a
/// window, over a plain backdrop with a made-up title.
/// TEST_RUNNER_STRATA_SHOTS=<dir> writes `player-<phone|pad>-<landscape|portrait>.png` there.
final class PlayerChromeRenderTests: XCTestCase {
    @MainActor
    func testRenderForReview() async throws {
        guard let dir = ProcessInfo.processInfo.environment["STRATA_SHOTS"] else { throw XCTSkip("no STRATA_SHOTS") }
        let engine = PlayerEngine()
        engine.meta = PlaybackMeta(title: "The Lighthouse Keepers", subtitle: "S1 · E2 · Low Tide")
        engine.duration = 2663
        engine.position = 55

        let pad = UIDevice.current.userInterfaceIdiom == .pad
        let screen = pad ? CGSize(width: 1376, height: 1032) : CGSize(width: 956, height: 440)
        var shots = [("landscape", screen)]
        if pad {
            shots.append(("portrait", CGSize(width: screen.height, height: screen.width)))
            shots.append(("narrow", CGSize(width: 320, height: screen.height)))
        }
        for (name, size) in shots {
            let chrome = ZStack {
                LinearGradient(colors: [Color(red: 0.16, green: 0.22, blue: 0.3), Color(red: 0.05, green: 0.06, blue: 0.09)],
                               startPoint: .topLeading, endPoint: .bottomTrailing)
                PlayerChrome(engine: engine, onClose: {}, onDetails: {}, onPiP: {}, onSources: {}, onEpisodes: {}, onNext: {},
                             shareURL: URL(string: "strata://title/movie-1"), shareTitle: "The Lighthouse Keepers")
            }
            .environment(\.colorScheme, .dark)
            let host = UIHostingController(rootView: chrome)
            host.safeAreaRegions = []
            let window = UIWindow(frame: CGRect(origin: .zero, size: size))
            window.rootViewController = host
            window.isHidden = false
            try await Task.sleep(for: .seconds(1.5))
            // A package's tests have no scene to show the window in, so its layers are drawn
            // directly: the text and icons, but not the glass or the system volume slider.
            let image = UIGraphicsImageRenderer(bounds: window.bounds).image { context in
                window.layer.render(in: context.cgContext)
            }
            let png = try XCTUnwrap(image.pngData())
            try png.write(to: URL(fileURLWithPath: dir).appendingPathComponent("player-\(pad ? "pad" : "phone")-\(name).png"))
            window.isHidden = true
        }
    }
}
#endif
