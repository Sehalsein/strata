#if os(iOS)
import SwiftUI
import XCTest
import StrataDesign

/// A title page's hero as a picture, for a look: the art and text, with Play and the other
/// buttons as the show and film pages lay them out on this device. A renderer has no
/// window, so the hero gets its shortest height here rather than its share of the screen, and
/// draws no glass (a white pill stands in for Play, grey circles for round glass buttons). TEST_RUNNER_STRATA_SHOTS=<dir> writes
/// `hero-<phone|pad>.png` (a title page) and `hero-home-phone.png` there; the art comes from
/// TMDB, so it needs the network.
final class HeroRenderTests: XCTestCase {
    private static let backdrop = URL(string: "https://image.tmdb.org/t/p/w1280/hrfP9BQ4mOMZOa8nHbFJLSDHBLz.jpg")!

    @MainActor
    func testRenderForReview() async throws {
        guard let dir = ProcessInfo.processInfo.environment["STRATA_SHOTS"] else { throw XCTSkip("no STRATA_SHOTS") }
        let pad = UIDevice.current.userInterfaceIdiom == .pad
        let size = pad ? CGSize(width: 1376, height: 1032) : CGSize(width: 440, height: 956)
        // The art at the size the hero asks for, so the renderer finds it loaded. (No logo: it
        // loads as it shows, which a renderer doesn't wait for, so the name stands in.)
        RemoteImage<EmptyView>.prefetch(TMDBImage.covering(Self.backdrop, maxPixel: 2400), maxPixel: 2400)
        try await Task.sleep(for: .seconds(8))

        try render(hero, size: size, to: dir, name: "hero-\(pad ? "pad" : "phone")")
        if !pad { try render(homeHero, size: size, to: dir, name: "hero-home-phone") }
    }

    @MainActor
    private func render(_ hero: some View, size: CGSize, to dir: String, name: String) throws {
        let page = VStack(alignment: .leading, spacing: Metrics.railGap) {
            hero
            Text(verbatim: "Season 1").font(.title2.weight(.semibold)).foregroundStyle(.white).padding(.horizontal, Metrics.gutter)
            HStack(spacing: 12) {
                ForEach(0..<6, id: \.self) { _ in
                    RoundedRectangle(cornerRadius: 12).fill(Color.white.opacity(0.08))
                        .frame(width: Metrics.landscapeWidth, height: Metrics.landscapeWidth * 9 / 16)
                }
            }
            .padding(.horizontal, Metrics.gutter)
            // A rail runs off the screen's edge rather than widening the page.
            .frame(width: size.width, alignment: .leading)
            .clipped()
        }
        .frame(width: size.width, height: size.height, alignment: .top)
        .background(Theme.bg)
        .environment(\.colorScheme, .dark)
        // A renderer has no window to take a size class from.
        .environment(\.horizontalSizeClass, UIDevice.current.userInterfaceIdiom == .pad ? .regular : .compact)
        let renderer = ImageRenderer(content: page)
        renderer.scale = 2
        let image = try XCTUnwrap(renderer.uiImage)
        try XCTUnwrap(image.pngData()).write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(name).png"))
    }

    @MainActor
    private var hero: some View {
        HeroBillboard(id: "show:549", backdropURL: Self.backdrop, title: "Law & Order",
                      meta: ["Crime", "1990–2026", "TV-14", "24 Seasons"],
                      overview: "In cases ripped from the headlines, police investigate serious and often deadly crimes, weighing the evidence and questioning the suspects until someone is taken into custody.") {
            // As HeroActions lays them out: iPad, Play and round glass buttons in a row; iPhone,
            // Play in the middle with the captioned row under it.
            if UIDevice.current.userInterfaceIdiom == .pad {
                self.playStandIn(PlayButton("Resume", maxWidth: Metrics.heroPlayWidth, size: Metrics.heroControlSize, progress: 0.3, progressLabel: "32m left") {})
                ForEach(["plus", "hand.thumbsup", "rectangle.stack", "arrow.down.circle", "play.rectangle", "square.and.arrow.up"], id: \.self) {
                    self.roundStandIn($0)
                }
            } else {
                VStack(spacing: Metrics.space3) {
                    self.playStandIn(PlayButton("Resume", maxWidth: Metrics.heroPlayWidth, size: Metrics.heroControlSize, progress: 0.3, progressLabel: "32m left") {})
                    HStack(alignment: .top, spacing: 0) {
                        GlassButton("My List", systemImage: "plus") {}
                        GlassButton("Rate", systemImage: "hand.thumbsup") {}
                        GlassButton("Sources", systemImage: "rectangle.stack") {}
                        GlassButton("Download", systemImage: "arrow.down.circle") {}
                        GlassButton("Trailer", systemImage: "play.rectangle") {}
                        GlassButton("Share", systemImage: "square.and.arrow.up") {}
                    }
                    .environment(\.captionedActions, true)
                }
                .frame(maxWidth: .infinity)
            }
        }
    }

    /// Home's hero on iPhone: Play and the round My List button.
    @MainActor
    private var homeHero: some View {
        HeroBillboard(id: "show:549", backdropURL: Self.backdrop, title: "Law & Order", meta: ["TV Show", "1990", "★ 7.7"], featured: true) {
            self.playStandIn(PlayButton(maxWidth: Metrics.heroPlayWidth, size: Metrics.heroControlSize) {}, title: "Play")
            self.roundStandIn("plus")
        }
    }

    /// A grey circle where a round glass button is, the size it lays out at.
    private func roundStandIn(_ symbol: String) -> some View {
        GlassButton(symbol, systemImage: symbol, iconOnly: true) {}
            .hidden()
            .overlay { Circle().fill(.white.opacity(0.25)).overlay { Image(systemName: symbol).font(.stHeadline).foregroundStyle(.white) } }
    }

    /// A white pill where Play is, the size Play lays out at.
    private func playStandIn(_ play: PlayButton, title: String = "Resume") -> some View {
        play.hidden().overlay {
            Capsule().fill(.white).overlay {
                Label(title, systemImage: "play.fill").font(.headline).foregroundStyle(.black)
            }
        }
    }
}
#endif
