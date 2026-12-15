import SwiftUI
import StrataDesign
import StrataKit

#if os(tvOS)
/// The player's Info on the TV, as in the TV app: tabs over a glass card along the bottom.
/// "Info" has the poster, what's playing and its description, its facts and badges (rating,
/// 4K, Dolby Vision, 5.1, CC…), with From Beginning and Go to Show / Movie. "Stream Details"
/// has everything about the copy playing and how it plays. Moving onto a tab shows it.
public struct PlayerInfoPanel: View {
    enum Tab: Hashable { case info, stream }

    let engine: PlayerEngine
    let client: StrataClient?
    let onFromBeginning: () -> Void
    let onGoToTitle: () -> Void
    let onSources: (() -> Void)?

    @State private var tab: Tab = .info
    @State private var details: Details?
    @FocusState private var focusedTab: Tab?

    public init(engine: PlayerEngine, client: StrataClient?, onFromBeginning: @escaping () -> Void,
                onGoToTitle: @escaping () -> Void, onSources: (() -> Void)? = nil) {
        self.engine = engine
        self.client = client
        self.onFromBeginning = onFromBeginning
        self.onGoToTitle = onGoToTitle
        self.onSources = onSources
    }

    private static let posterWidth: CGFloat = 160
    private static let actionsWidth: CGFloat = 400
    private static let cardRadius: CGFloat = 44

    public var body: some View {
        ZStack(alignment: .bottom) {
            // As under the controls: the card's text reads over a bright picture.
            LinearGradient(stops: [
                .init(color: .clear, location: 0.35),
                .init(color: .black.opacity(0.5), location: 0.65),
                .init(color: .black.opacity(0.85), location: 1),
            ], startPoint: .top, endPoint: .bottom)
            .ignoresSafeArea()
            .allowsHitTesting(false)

            VStack(alignment: .leading, spacing: Metrics.space6) {
                tabs
                card
            }
            .padding(.horizontal, Metrics.gutter)
            .padding(.bottom, Metrics.space12)
            .ignoresSafeArea(edges: [.horizontal, .bottom])
        }
        // Buttons take the artwork colour as their tint, so the focused one turns dark on its platter.
        .tint(Theme.onArtwork)
        .defaultFocus($focusedTab, .info)
        .onChange(of: focusedTab) { _, focused in
            if let focused, focused != tab { withAnimation(.snappy(duration: 0.25)) { tab = focused } }
        }
        .task(id: engine.target) { await load() }
    }

    // MARK: Tabs

    private var tabs: some View {
        HStack(spacing: Metrics.space4) {
            tabButton(.info, Text("Info", bundle: .module))
            tabButton(.stream, Text("Stream Details", bundle: .module))
        }
        // The whole row is one place to move up to, from anywhere on the card.
        .frame(maxWidth: .infinity, alignment: .leading)
        .focusSection()
    }

    private func tabButton(_ value: Tab, _ label: Text) -> some View {
        let selected = tab == value
        return Button { withAnimation(.snappy(duration: 0.25)) { tab = value } } label: {
            label.font(.system(size: 26, weight: .semibold))
        }
        .buttonStyle(InfoTabStyle(selected: selected))
        .focused($focusedTab, equals: value)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    // MARK: Card

    private var card: some View {
        HStack(alignment: .center, spacing: Metrics.space8) {
            ArtworkImage(url: details?.posterURL, aspectRatio: 2 / 3, seed: details?.title ?? engine.meta?.title ?? "",
                         title: details?.title ?? engine.meta?.title, cornerRadius: Metrics.radiusMD)
                .frame(width: Self.posterWidth)
                .accessibilityHidden(true)
            Group {
                switch tab {
                case .info: infoText
                case .stream: streamText
                }
            }
            .foregroundStyle(Theme.onArtwork)
            .frame(maxWidth: .infinity, alignment: .leading)
            .transition(.opacity)
            actions
                .frame(width: Self.actionsWidth)
        }
        .padding(Metrics.space6)
        .padding(.trailing, Metrics.space4)
        .frame(maxWidth: .infinity, alignment: .leading)
        .glassEffect(.regular, in: RoundedRectangle(cornerRadius: Self.cardRadius, style: .continuous))
        .focusSection()
    }

    @ViewBuilder private var infoText: some View {
        let title = details?.title ?? engine.meta?.title ?? ""
        let eyebrow = details?.eyebrow ?? (details == nil ? engine.meta?.subtitle : nil)
        VStack(alignment: .leading, spacing: Metrics.space2) {
            if let eyebrow {
                Text(eyebrow).font(.system(size: 22, weight: .semibold)).opacity(0.7).lineLimit(1)
            }
            Text(title).font(.system(size: 34, weight: .bold)).lineLimit(1)
            if let overview = details?.overview {
                Text(overview).font(.system(size: 24)).opacity(0.85).lineLimit(3)
                    .fixedSize(horizontal: false, vertical: true)
            }
            factsRow.padding(.top, Metrics.space1)
        }
    }

    /// "Animation · 23m · 1990", then the badges.
    private var factsRow: some View {
        let facts = (details?.facts ?? []) + (details == nil ? [Formatting.runtime(ms: engine.session?.durationMs)].compactMap { $0 } : [])
        let badges = MediaBadge.badges(certification: details?.certification, session: engine.session)
        return HStack(spacing: Metrics.space3) {
            if !facts.isEmpty {
                Text(facts.joined(separator: " · ")).font(.system(size: 22, weight: .semibold)).opacity(0.85).lineLimit(1)
            }
            ForEach(badges) { MediaBadgeView(badge: $0) }
        }
    }

    /// Everything we know about the copy playing, in full: its whole name (how one copy is told
    /// from another), where it's from and how it plays, its picture and sound, and why it plays so.
    @ViewBuilder private var streamText: some View {
        if let session = engine.session {
            let file = session.candidate
            VStack(alignment: .leading, spacing: Metrics.space3) {
                Text(file.displayName).font(.system(size: 26, weight: .bold)).lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
                Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: Metrics.space5, verticalSpacing: Metrics.space2) {
                    GridRow {
                        fact("Source", [file.provider.label, file.originLabel].compactMap { $0 }.uniqued().joined(separator: " · "))
                        fact("Playback", session.mode.label)
                    }
                    GridRow {
                        fact("Video", [file.resolutionLabel, file.codecLabel, file.hdrLabel].compactMap { $0 }.joined(separator: " · "))
                        fact("Release", file.sourceLabel ?? "")
                    }
                    GridRow {
                        fact("Audio", audioSummary(session))
                        fact("Subtitles", subtitleSummary(session))
                    }
                    GridRow {
                        fact("Size", file.sizeLabel ?? "")
                        fact("Length", Formatting.runtime(ms: session.durationMs) ?? "")
                    }
                }
                if !session.reasons.isEmpty {
                    Text(session.reasons.joined(separator: "; ")).font(.system(size: 20)).opacity(0.6).lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        } else {
            Text("Nothing is playing.", bundle: .module).font(.system(size: 24)).opacity(0.7)
        }
    }

    /// A label and its value: two cells of the grid's row.
    private func fact(_ label: LocalizedStringKey, _ value: String) -> some View {
        Group {
            Text(label, bundle: .module).font(.system(size: 22, weight: .medium)).opacity(0.6)
            Text(value.isEmpty ? "—" : value).font(.system(size: 22, weight: .semibold)).lineLimit(1)
        }
    }

    /// The track playing, and how many there are when there's a choice.
    private func audioSummary(_ session: PlayResponse) -> String {
        guard let playing = session.selectedAudio?.displayTitle else { return "" }
        let count = session.audioTracks.count
        return count > 1 ? "\(playing) · " + String(localized: "\(count) tracks", bundle: .module) : playing
    }

    private func subtitleSummary(_ session: PlayResponse) -> String {
        let count = session.subtitleTracks.filter(\.isShowable).count
        return count == 0 ? String(localized: "None", bundle: .module) : String(localized: "\(count) tracks", bundle: .module)
    }

    // MARK: Actions

    @ViewBuilder private var actions: some View {
        VStack(spacing: Metrics.space4) {
            switch tab {
            case .info:
                action(Text("From Beginning", bundle: .module), systemImage: "play.fill", run: onFromBeginning)
                action(engine.target?.mediaType == .movie ? Text("Go to Movie", bundle: .module) : Text("Go to Show", bundle: .module),
                       systemImage: "info.circle", run: onGoToTitle)
            case .stream:
                if let onSources {
                    action(Text("Change Source", bundle: .module), systemImage: "arrow.triangle.2.circlepath", run: onSources)
                }
            }
        }
    }

    private func action(_ title: Text, systemImage: String, run: @escaping () -> Void) -> some View {
        Button(action: run) {
            Label { title } icon: { Image(systemName: systemImage) }
                .font(.system(size: 28, weight: .semibold))
                .frame(maxWidth: .infinity)
        }
        .buttonStyle(.strataGlass)
    }

    // MARK: Loading

    /// What the card says about the title, from its page (the episode's from its season's).
    private struct Details {
        var eyebrow: String?
        var title: String
        var overview: String?
        var facts: [String]
        var posterURL: URL?
        var certification: String?
    }

    private func load() async {
        guard let client, let target = engine.target else { return }
        let runtime = Formatting.runtime(ms: engine.session?.durationMs)
        switch target.mediaType {
        case .movie:
            guard let movie = await Self.kept({ try await client.movie(target.title, $0) }) else { return }
            details = Details(title: movie.title, overview: movie.overview.isEmpty ? nil : movie.overview,
                              facts: [movie.genres.first, movie.runtimeText ?? runtime, movie.yearText].compactMap { $0 },
                              posterURL: movie.posterUrl, certification: movie.certification)
        case .episode:
            guard let show = await Self.kept({ try await client.show(target.title, $0) }) else { return }
            var episode: EpisodeItem?
            if let n = target.season, let season = await Self.kept({ try await client.season(show: target.title, n, $0) }) {
                episode = season.episodes.first { $0.episode == target.episode }
            }
            let code = target.season.flatMap { s in target.episode.map { String(localized: "Season \(s), Episode \($0)", bundle: .module) } }
            let year = episode?.airDateValue.map { String(Calendar.current.component(.year, from: $0)) }
            let overview = episode?.overview.isEmpty == false ? episode?.overview : (show.overview.isEmpty ? nil : show.overview)
            details = Details(eyebrow: [show.title, code].compactMap { $0 }.joined(separator: " · "),
                              title: episode?.name ?? engine.meta?.subtitle ?? show.title,
                              overview: overview,
                              facts: [show.genres.first, episode?.runtimeText ?? runtime, year].compactMap { $0 },
                              posterURL: show.posterUrl, certification: show.certification)
        }
    }

    /// The answer kept from the title's page if there is one, so the card fills at once; else the server's.
    private static func kept<T>(_ get: (CachePolicy) async throws -> T) async -> T? {
        if let kept = try? await get(.cachedOnly) { return kept }
        return try? await get(.fresh)
    }
}

/// The card's tabs, as in Apple's player: plain text, a soft pill on the tab on show
/// (it stays lit while focus is on the card below), and a white pill when focused.
private struct InfoTabStyle: ButtonStyle {
    let selected: Bool

    func makeBody(configuration: Configuration) -> some View {
        TabLabel(configuration: configuration, selected: selected)
    }

    private struct TabLabel: View {
        let configuration: ButtonStyleConfiguration
        let selected: Bool
        @Environment(\.isFocused) private var focused

        var body: some View {
            configuration.label
                .padding(.horizontal, Metrics.space6)
                .padding(.vertical, Metrics.space3)
                .foregroundStyle(focused ? Color.black.opacity(0.85) : Theme.onArtwork.opacity(selected ? 1 : 0.7))
                .background {
                    if focused {
                        Capsule().fill(.white)
                    } else if selected {
                        Capsule().fill(.white.opacity(0.22))
                    }
                }
                .scaleEffect(focused ? (configuration.isPressed ? 0.98 : 1.06) : 1)
                .shadow(color: .black.opacity(focused ? 0.3 : 0), radius: 12, y: 6)
                .animation(.snappy(duration: 0.2), value: focused)
                .animation(.snappy(duration: 0.15), value: configuration.isPressed)
        }
    }
}

private extension Array where Element: Hashable {
    /// The same, with repeats after the first taken out ("Library · Library" says it once).
    func uniqued() -> [Element] {
        var seen = Set<Element>()
        return filter { seen.insert($0).inserted }
    }
}

#endif
