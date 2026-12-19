import SwiftUI
import StrataDesign
import StrataKit

/// The player's Info, as in the TV app. "Info" has the artwork, what's playing and its
/// description, its facts and badges (rating, 4K, Dolby Vision, 5.1, CC…), with From Beginning
/// and Go to Show / Movie. "Cast" has the title's cast and makers, each opening their page (the
/// TV app's InSight, without knowing who's on screen). "Up Next" has the season's next episodes
/// to play (a film's is More Like This, each opening its page). "Stream Details" has everything
/// about the copy playing and how it plays, with Change Source.
///
/// - Apple TV: tabs over a glass card along the bottom, in the controls' place. Moving onto a
///   tab shows it.
/// - iPhone and iPad: in the place of the play buttons and the bar below, under the controls'
///   top bar (`PlayerChrome` holds it): the tabs as glass buttons, the one on show white, then
///   the episode's still (or the movie's backdrop), the text, and the buttons on the right.
///   Tapping the tab on show goes back to the controls.
public struct PlayerInfoPanel: View {
    enum Tab: Hashable { case info, cast, upNext, stream }

    let engine: PlayerEngine
    let client: StrataClient?
    let onFromBeginning: () -> Void
    let onGoToTitle: () -> Void
    let onSources: (() -> Void)?
    let onDone: () -> Void
    /// A person in Cast: their page, leaving the player.
    let onOpenPerson: ((String) -> Void)?
    /// An episode in Up Next: plays it.
    let onPlayEpisode: ((EpisodeItem) -> Void)?
    /// A film in More Like This: its page, leaving the player.
    let onOpenTitle: ((TitleCard) -> Void)?

    @State private var tab: Tab = .info
    @State private var details: Details?
    #if os(tvOS)
    @FocusState private var focusedTab: Tab?
    #elseif os(iOS)
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    #endif

    /// `onDone`: back to the controls (iPhone and iPad; the TV's Back button does it there).
    public init(engine: PlayerEngine, client: StrataClient?, onFromBeginning: @escaping () -> Void,
                onGoToTitle: @escaping () -> Void, onSources: (() -> Void)? = nil, onDone: @escaping () -> Void = {},
                onOpenPerson: ((String) -> Void)? = nil, onPlayEpisode: ((EpisodeItem) -> Void)? = nil,
                onOpenTitle: ((TitleCard) -> Void)? = nil) {
        self.engine = engine
        self.client = client
        self.onFromBeginning = onFromBeginning
        self.onGoToTitle = onGoToTitle
        self.onSources = onSources
        self.onDone = onDone
        self.onOpenPerson = onOpenPerson
        self.onPlayEpisode = onPlayEpisode
        self.onOpenTitle = onOpenTitle
    }

    /// The tabs there's something to show in, in the TV app's order.
    private var tabsShown: [Tab] {
        var tabs: [Tab] = [.info]
        if !(details?.cast.isEmpty ?? true) { tabs.append(.cast) }
        if !(details?.episodes.isEmpty ?? true) || !(details?.related.isEmpty ?? true) { tabs.append(.upNext) }
        tabs.append(.stream)
        return tabs
    }

    private func tabTitle(_ tab: Tab) -> Text {
        switch tab {
        case .info: Text("Info", bundle: .module)
        case .cast: Text("Cast", bundle: .module)
        case .upNext: engine.target?.mediaType == .movie ? Text("More Like This", bundle: .module) : Text("Up Next", bundle: .module)
        case .stream: Text("Stream Details", bundle: .module)
        }
    }

    /// Cast and Up Next: a row of people or titles in place of the text and buttons.
    private var showsRow: Bool { tab == .cast || tab == .upNext }

    public var body: some View {
        #if os(tvOS)
        tvBody
        #else
        touchBody
        #endif
    }

    #if os(tvOS)
    private static let posterWidth: CGFloat = 160
    private static let actionsWidth: CGFloat = 400
    private static let cardRadius: CGFloat = 44

    private var tvBody: some View {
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
            ForEach(tabsShown, id: \.self) { tabButton($0, tabTitle($0)) }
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
        Group {
            if showsRow {
                itemsRow
            } else {
                HStack(alignment: .center, spacing: Metrics.space8) {
                    ArtworkImage(url: details?.posterURL, aspectRatio: 2 / 3, seed: details?.title ?? engine.meta?.title ?? "",
                                 title: details?.title ?? engine.meta?.title, cornerRadius: Metrics.radiusMD)
                        .frame(width: Self.posterWidth)
                        .accessibilityHidden(true)
                    tabText
                        .foregroundStyle(Theme.onArtwork)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    actions
                        .frame(width: Self.actionsWidth)
                }
            }
        }
        .padding(Metrics.space6)
        .padding(.trailing, Metrics.space4)
        .frame(maxWidth: .infinity, alignment: .leading)
        .glassEffect(.regular, in: RoundedRectangle(cornerRadius: Self.cardRadius, style: .continuous))
        .focusSection()
    }
    #else

    // MARK: iPhone and iPad

    /// A phone (always on its side in the player): less room, smaller type.
    private var isPhone: Bool {
        #if os(iOS)
        verticalSizeClass == .compact
        #else
        false
        #endif
    }

    private var touchBody: some View {
        VStack(alignment: .leading, spacing: isPhone ? Metrics.space3 : Metrics.space4) {
            HStack(spacing: Metrics.space2) {
                ForEach(tabsShown, id: \.self) { touchTab($0, tabTitle($0)) }
            }
            // Every tab laid out, one shown, so the panel keeps its height as they change.
            ZStack(alignment: .topLeading) {
                // The still goes first when there isn't room for it beside the text and buttons
                // (an iPad on its end).
                ViewThatFits(in: .horizontal) {
                    touchRow(still: true)
                    touchRow(still: false)
                }
                .opacity(showsRow ? 0 : 1)
                .allowsHitTesting(!showsRow)
                .accessibilityHidden(showsRow)
                if showsRow { itemsRow }
            }
        }
        .foregroundStyle(Theme.onArtwork)
        .task(id: engine.target) { await load() }
    }

    /// As the controls' word buttons, in glass; the tab on show is white, and tapping it again
    /// goes back to the controls.
    @ViewBuilder private func touchTab(_ value: Tab, _ title: Text) -> some View {
        let selected = tab == value
        let button = Button {
            if selected { onDone() } else { withAnimation(.snappy(duration: 0.25)) { tab = value } }
        } label: {
            title
                .font(.body.weight(.semibold))
                .padding(.horizontal, Metrics.space1)
                .frame(minHeight: 30)
                .foregroundStyle(selected ? Color.black : Theme.onArtwork)
        }
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityHint(selected ? Text("Back to the controls", bundle: .module) : Text(verbatim: ""))
        if selected {
            button.buttonStyle(.glassProminent).tint(.white)
        } else {
            button.buttonStyle(.mediaGlass)
        }
    }

    private var stillWidth: CGFloat { isPhone ? 176 : 240 }
    private var touchActionsWidth: CGFloat { isPhone ? 196 : 230 }

    private func touchRow(still: Bool) -> some View {
        HStack(alignment: .center, spacing: isPhone ? Metrics.space4 : Metrics.space6) {
            if still {
                let title = details?.title ?? engine.meta?.title ?? ""
                ArtworkImage(url: details?.stillURL ?? engine.meta?.artworkURL, aspectRatio: 16 / 9, seed: title,
                             title: title, cornerRadius: Metrics.radiusMD)
                    .frame(width: stillWidth)
                    .accessibilityHidden(true)
            }
            // Both tabs laid out, one shown: the panel keeps its height as the tabs change, so
            // the tabs above don't move.
            ZStack(alignment: .leading) {
                shown(.info) { infoText }
                shown(.stream) { streamText }
            }
            // Its ideal width is what the row asks room for, so the still only shows when
            // the text keeps a fair width beside it.
            .frame(minWidth: 240, idealWidth: 260, maxWidth: .infinity, alignment: .leading)
            ZStack {
                shown(.info) { actions(for: .info) }
                shown(.stream) { actions(for: .stream) }
            }
            .frame(width: touchActionsWidth)
        }
    }

    /// One tab's part, laid out on both: only seen, read out and tapped on its own.
    private func shown(_ value: Tab, @ViewBuilder _ content: () -> some View) -> some View {
        content()
            .opacity(tab == value ? 1 : 0)
            .allowsHitTesting(tab == value)
            .accessibilityHidden(tab != value)
    }
    #endif

    // MARK: Cast and Up Next

    #if os(tvOS)
    private let avatarSize: CGFloat = 120
    private let itemCardWidth: CGFloat = 340
    private let itemNameFont = Font.system(size: 22, weight: .semibold)
    private let itemNoteFont = Font.system(size: 20)
    private let itemGap: CGFloat = Metrics.space8
    #else
    private var avatarSize: CGFloat { isPhone ? 64 : 84 }
    private var itemCardWidth: CGFloat { isPhone ? 176 : 220 }
    private let itemNameFont = Font.footnote.weight(.semibold)
    private let itemNoteFont = Font.caption
    private var itemGap: CGFloat { isPhone ? Metrics.space4 : Metrics.space5 }
    #endif

    /// The tab's row: the cast's faces, or the next episodes (a film's: more like it).
    private var itemsRow: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(alignment: .top, spacing: itemGap) {
                if tab == .cast {
                    ForEach(details?.cast ?? []) { castItem($0) }
                } else if let episodes = details?.episodes, !episodes.isEmpty {
                    ForEach(episodes) { episodeItem($0) }
                } else {
                    ForEach(details?.related ?? []) { relatedItem($0) }
                }
            }
            #if os(tvOS)
            .padding(.vertical, Metrics.space4) // room for the focus lift
            #endif
        }
        .scrollClipDisabled()
        .foregroundStyle(Theme.onArtwork)
        .transition(.opacity)
    }

    private func castItem(_ person: CastMember) -> some View {
        Button { if let id = person.personId { onOpenPerson?(id) } } label: {
            VStack(spacing: Metrics.space2) {
                RemoteImage(url: person.profileUrl, maxPixel: Int(avatarSize * 3)) {
                    Color.white.opacity(0.15).overlay {
                        Text(person.name.prefix(1)).font(.system(size: avatarSize * 0.4, weight: .semibold)).opacity(0.7)
                    }
                }
                .frame(width: avatarSize, height: avatarSize)
                .clipShape(Circle())
                VStack(spacing: 2) {
                    Text(person.name).font(itemNameFont).lineLimit(1)
                    if let character = person.character {
                        Text(character).font(itemNoteFont).opacity(0.65).lineLimit(1)
                    }
                }
            }
            .frame(width: avatarSize + (Metrics.isTV ? 70 : 24))
        }
        .cardButtonStyle()
        .accessibilityLabel([person.name, person.character].compactMap { $0 }.joined(separator: ", "))
    }

    private func episodeItem(_ episode: EpisodeItem) -> some View {
        Button { onPlayEpisode?(episode) } label: {
            VStack(alignment: .leading, spacing: Metrics.space2) {
                ArtworkImage(url: episode.stillUrl, aspectRatio: 16 / 9, seed: episode.id, cornerRadius: Metrics.radiusMD)
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: "\(episode.episode). \(episode.name)").font(itemNameFont).lineLimit(1)
                    if let runtime = episode.runtimeText {
                        Text(runtime).font(itemNoteFont).opacity(0.65).lineLimit(1)
                    }
                }
            }
            .frame(width: itemCardWidth)
        }
        .cardButtonStyle()
        .accessibilityLabel(Text("Play Episode \(episode.episode), \(episode.name)", bundle: .module))
    }

    private func relatedItem(_ card: TitleCard) -> some View {
        Button { onOpenTitle?(card) } label: {
            VStack(alignment: .leading, spacing: Metrics.space2) {
                ArtworkImage(url: card.backdropUrl ?? card.posterUrl, aspectRatio: 16 / 9, seed: card.id, title: card.title, cornerRadius: Metrics.radiusMD)
                VStack(alignment: .leading, spacing: 2) {
                    Text(card.title).font(itemNameFont).lineLimit(1)
                    if let year = card.yearText {
                        Text(year).font(itemNoteFont).opacity(0.65).lineLimit(1)
                    }
                }
            }
            .frame(width: itemCardWidth)
        }
        .cardButtonStyle()
        .accessibilityLabel(card.title)
    }

    // MARK: Text

    @ViewBuilder private var tabText: some View {
        Group {
            switch tab {
            case .info, .cast, .upNext: infoText
            case .stream: streamText
            }
        }
        .transition(.opacity)
    }

    #if os(tvOS)
    private var eyebrowFont: Font { .system(size: 22, weight: .semibold) }
    private var titleFont: Font { .system(size: 34, weight: .bold) }
    private var overviewFont: Font { .system(size: 24) }
    private var factsFont: Font { .system(size: 22, weight: .semibold) }
    private var fileFont: Font { .system(size: 26, weight: .bold) }
    private var labelFont: Font { .system(size: 22, weight: .medium) }
    private var valueFont: Font { .system(size: 22, weight: .semibold) }
    private var noteFont: Font { .system(size: 20) }
    private var emptyFont: Font { .system(size: 24) }
    private var actionFont: Font { .system(size: 28, weight: .semibold) }
    private var textGap: CGFloat { Metrics.space2 }
    private var actionsGap: CGFloat { Metrics.space4 }
    private var gridGap: (h: CGFloat, v: CGFloat) { (Metrics.space5, Metrics.space2) }
    #else
    private var eyebrowFont: Font { .subheadline.weight(.semibold) }
    private var titleFont: Font { (isPhone ? Font.headline : .title3).weight(.bold) }
    private var overviewFont: Font { isPhone ? .subheadline : .body }
    private var factsFont: Font { .footnote.weight(.semibold) }
    private var fileFont: Font { .headline }
    private var labelFont: Font { .footnote }
    private var valueFont: Font { .footnote.weight(.semibold) }
    private var noteFont: Font { .caption }
    private var emptyFont: Font { .subheadline }
    private var actionFont: Font { .body.weight(.semibold) }
    private var textGap: CGFloat { Metrics.space1 }
    private var actionsGap: CGFloat { Metrics.space3 }
    private var gridGap: (h: CGFloat, v: CGFloat) { (Metrics.space4, Metrics.space1) }
    #endif

    @ViewBuilder private var infoText: some View {
        let title = details?.title ?? engine.meta?.title ?? ""
        let eyebrow = details?.eyebrow ?? (details == nil ? engine.meta?.subtitle : nil)
        VStack(alignment: .leading, spacing: textGap) {
            if let eyebrow {
                Text(eyebrow).font(eyebrowFont).opacity(0.7).lineLimit(1)
            }
            Text(title).font(titleFont).lineLimit(1)
            if let overview = details?.overview {
                Text(overview).font(overviewFont).opacity(0.85).lineLimit(3)
                    .fixedSize(horizontal: false, vertical: true)
            }
            factsRow.padding(.top, Metrics.space1)
        }
    }

    /// "Animation · 23m · 1990", then the badges.
    private var factsRow: some View {
        let facts = (details?.facts ?? []) + (details == nil ? [Formatting.runtime(ms: engine.session?.durationMs)].compactMap { $0 } : [])
        let badges = MediaBadge.badges(certification: details?.certification, session: engine.session, audio: engine.playingAudio)
        return HStack(spacing: Metrics.space3) {
            if !facts.isEmpty {
                Text(facts.joined(separator: " · ")).font(factsFont).opacity(0.85).lineLimit(1)
            }
            ForEach(badges) { MediaBadgeView(badge: $0) }
        }
    }

    /// Everything we know about the copy playing, in full: its whole name (how one copy is told
    /// from another), where it's from and how it plays, its picture and sound, and why it plays so.
    @ViewBuilder private var streamText: some View {
        if let session = engine.session {
            let file = session.candidate
            VStack(alignment: .leading, spacing: textGap + Metrics.space1) {
                Text(file.displayName).font(fileFont).lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
                    #if !os(tvOS)
                    .textSelection(.enabled)
                    #endif
                Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: gridGap.h, verticalSpacing: gridGap.v) {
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
                    Text(session.reasons.joined(separator: "; ")).font(noteFont).opacity(0.6).lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        } else {
            Text("Nothing is playing.", bundle: .module).font(emptyFont).opacity(0.7)
        }
    }

    /// A label and its value: two cells of the grid's row.
    private func fact(_ label: LocalizedStringKey, _ value: String) -> some View {
        Group {
            Text(label, bundle: .module).font(labelFont).opacity(0.6)
            Text(value.isEmpty ? "—" : value).font(valueFont).lineLimit(1)
        }
    }

    /// The track playing, and how many there are when there's a choice.
    private func audioSummary(_ session: PlayResponse) -> String {
        guard let playing = (engine.playingAudio ?? session.selectedAudio)?.displayTitle else { return "" }
        let count = session.audioTracks.count
        return count > 1 ? "\(playing) · " + String(localized: "\(count) tracks", bundle: .module) : playing
    }

    private func subtitleSummary(_ session: PlayResponse) -> String {
        let count = session.subtitleTracks.filter(\.isShowable).count
        return count == 0 ? String(localized: "None", bundle: .module) : String(localized: "\(count) tracks", bundle: .module)
    }

    // MARK: Actions

    private var actions: some View { actions(for: tab) }

    private func actions(for tab: Tab) -> some View {
        VStack(spacing: actionsGap) {
            switch tab {
            case .info, .cast, .upNext:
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
                .font(actionFont)
                .lineLimit(1)
                .frame(maxWidth: .infinity)
        }
        #if os(tvOS)
        .buttonStyle(.strataGlass)
        #else
        .buttonStyle(.mediaGlass)
        .controlSize(.large)
        #endif
    }

    // MARK: Loading

    /// What the card says about the title, from its page (the episode's from its season's).
    private struct Details {
        var eyebrow: String?
        var title: String
        var overview: String?
        var facts: [String]
        var posterURL: URL?
        /// The episode's still or the movie's backdrop (iPhone and iPad).
        var stillURL: URL?
        var certification: String?
        /// The cast, then who made it.
        var cast: [CastMember] = []
        /// The season's episodes after this one.
        var episodes: [EpisodeItem] = []
        /// A film's More Like This.
        var related: [TitleCard] = []
    }

    private func load() async {
        guard let client, let target = engine.target else { return }
        let runtime = Formatting.runtime(ms: engine.session?.durationMs)
        switch target.mediaType {
        case .movie:
            guard let movie = await Self.kept({ try await client.movie(target.title, $0) }) else { return }
            details = Details(title: movie.title, overview: movie.overview.isEmpty ? nil : movie.overview,
                              facts: [movie.genres.first, movie.runtimeText ?? runtime, movie.yearText].compactMap { $0 },
                              posterURL: movie.posterUrl, stillURL: movie.backdropUrl, certification: movie.certification,
                              cast: Self.people(movie.cast, movie.crew), related: Array(movie.recommendations.prefix(12)))
        case .episode:
            guard let show = await Self.kept({ try await client.show(target.title, $0) }) else { return }
            var episode: EpisodeItem?
            var after: [EpisodeItem] = []
            if let n = target.season, let season = await Self.kept({ try await client.season(show: target.title, n, $0) }) {
                episode = season.episodes.first { $0.episode == target.episode }
                after = Array(season.episodes.filter { $0.episode > (target.episode ?? 0) && !$0.isUpcoming }.prefix(12))
            }
            let code = target.season.flatMap { s in target.episode.map { String(localized: "Season \(s), Episode \($0)", bundle: .module) } }
            let year = episode?.airDateValue.map { String(Calendar.current.component(.year, from: $0)) }
            let overview = episode?.overview.isEmpty == false ? episode?.overview : (show.overview.isEmpty ? nil : show.overview)
            details = Details(eyebrow: [show.title, code].compactMap { $0 }.joined(separator: " · "),
                              title: episode?.name ?? engine.meta?.subtitle ?? show.title,
                              overview: overview,
                              facts: [show.genres.first, episode?.runtimeText ?? runtime, year].compactMap { $0 },
                              posterURL: show.posterUrl, stillURL: episode?.stillUrl ?? show.backdropUrl, certification: show.certification,
                              cast: Self.people(show.cast, show.crew), episodes: after)
        }
        // A tab that has nothing after all goes back to Info.
        if !tabsShown.contains(tab) { tab = .info }
    }

    /// The cast, then the makers who aren't in it, as on the title's page.
    private static func people(_ cast: [CastMember], _ crew: [CastMember]?) -> [CastMember] {
        let cast = Array(cast.prefix(15))
        return cast + (crew ?? []).filter { member in !cast.contains { $0.id == member.id } }
    }

    /// The answer kept from the title's page if there is one, so the card fills at once; else the server's.
    private static func kept<T>(_ get: (CachePolicy) async throws -> T) async -> T? {
        if let kept = try? await get(.cachedOnly) { return kept }
        return try? await get(.fresh)
    }
}

#if os(tvOS)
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
#endif

private extension Array where Element: Hashable {
    /// The same, with repeats after the first taken out ("Library · Library" says it once).
    func uniqued() -> [Element] {
        var seen = Set<Element>()
        return filter { seen.insert($0).inserted }
    }
}
