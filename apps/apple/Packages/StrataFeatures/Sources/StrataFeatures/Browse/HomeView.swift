import SwiftUI
import StrataKit
import StrataDesign
import StrataPlayerUI

struct HomeView: View {
    @Environment(AppServices.self) private var services
    @Environment(\.showsSidebar) private var showsSidebar
    /// Home as the server lays it out: the hero, this person's rails, then everyone's.
    @State private var shelves: Loadable<[Shelf]> = .loading
    /// Set when Home couldn't be brought up to date; the last good one stays up.
    @State private var refreshFailed = false
    @State private var upcoming: [CalendarEntry] = []

    var body: some View {
        ScrollView {
            PageStack {
                switch shelves {
                case .loading:
                    SkeletonHero(featured: true)
                    SkeletonRail(aspectRatio: Metrics.continueAspect, width: Metrics.landscapeWidth)
                    SkeletonRail(width: Metrics.posterWidth)
                case .failed(let message):
                    MessageView(systemImage: "wifi.exclamationmark", title: String(localized: "Couldn't load Home", bundle: .module), message: message, actionTitle: String(localized: "Try Again", bundle: .module)) {
                        Task { await load(force: true) }
                    }
                    .frame(minHeight: 400)
                case .loaded(let list):
                    if let featured = list.first(where: \.isHero), !featured.items.isEmpty {
                        HeroCarousel(cards: featured.items, watchlist: watchlistKeys(list), takesLaunchFocus: true)
                    } else {
                        #if os(tvOS)
                        Color.clear.frame(height: 120) // clear the sidebar button when there's no hero
                        #endif
                    }
                    if refreshFailed {
                        RailsRefreshFailedRow { Task { await load(force: true) } }
                    }
                    if list.isEmpty {
                        MessageView(systemImage: "film.stack", title: String(localized: "Nothing here yet", bundle: .module),
                                    message: String(localized: "Add media folders in your server's dashboard.", bundle: .module))
                            .frame(minHeight: 400)
                    }
                    ForEach(Self.rails(list)) { shelf in
                        ShelfRail(shelf: shelf, ranked: Self.ranked.contains(shelf.id))
                        // What's airing soon for shows on My List, after the list itself.
                        if shelf.id == Self.comingUpAfter(list) { ComingUpRail(episodes: upcoming) }
                    }
                    if Self.comingUpAfter(list) == nil { ComingUpRail(episodes: upcoming) }
                }
            }
            .padding(.bottom, Metrics.space12)
        }
        // The hero runs to the top edge, under the bar, like a title page.
        .heroUnderBar(hasHero)
        #if !os(tvOS)
        .navigationTitle(Text("Home", bundle: .module))
        #if os(iOS)
        .navigationBarTitleDisplayMode(.inline)
        // With the sidebar (iPad), the sidebar says where you are: no small "Home" over the
        // hero's art. Pages pushed from here still go back to "Home".
        .toolbar(removing: showsSidebar ? .title : nil)
        #endif
        .toolbar {
            // With the iPad sidebar, My List and the profile are there.
            if !showsSidebar {
                ToolbarItem(placement: .primaryAction) {
                    NavigationLink(value: Route.myList) { Label(String(localized: "My List", bundle: .module), systemImage: "bookmark") }
                }
            }
            ProfileToolbarItems()
        }
        .refreshable { await load(force: true); await loadUpcoming() }
        #endif
        .background(Theme.bg.ignoresSafeArea())
        .fullBleedOnTV()
        .task { await load(force: false) }
        .task { await loadUpcoming() }
        .onChange(of: services.progressRevision) { Task { await loadMine(); await loadUpcoming() } }
    }

    /// The rails under the hero. Continue Watching and Next Up are one rail, like the TV
    /// app's: what you're partway through, then the next episode of what you finished.
    private static func rails(_ list: [Shelf]) -> [Shelf] {
        let resume = list.filter { $0.id == Shelf.Key.continueWatching || $0.id == Shelf.Key.upNext }
        var rails = list.filter { !$0.isHero }
        guard let first = rails.firstIndex(where: { resume.map(\.id).contains($0.id) }) else { return rails }
        rails.removeAll { resume.map(\.id).contains($0.id) }
        rails.insert(Shelf(id: Shelf.Key.continueWatching, title: String(localized: "Continue Watching", bundle: .module), kind: .continue, items: resume.flatMap(\.items)), at: first)
        return rails
    }

    /// The rail Coming Up follows: My List, else Continue Watching; `nil` puts it first.
    private static func comingUpAfter(_ list: [Shelf]) -> String? {
        let ids = rails(list).map(\.id)
        return [Shelf.Key.watchlist, Shelf.Key.continueWatching].first(where: ids.contains)
    }

    /// What's trending, ranked: the first ten carry their place, like the TV app's Top 10.
    private static let ranked: Set<String> = [Shelf.Key.trendingMovies, Shelf.Key.trendingShows, Shelf.Key.trendingAnime]

    private func watchlistKeys(_ list: [Shelf]) -> Set<String> {
        Set(list.first { $0.id == Shelf.Key.watchlist }?.items.map(\.ref.description) ?? [])
    }

    /// Episodes airing from today on; the rail stays hidden if the calendar can't load.
    private func loadUpcoming() async {
        guard let client = services.client, let all = try? await client.calendar() else { return }
        let today = Calendar.current.startOfDay(for: .now)
        upcoming = Array(all.filter { $0.kind == "episode" && $0.when >= today }.sorted { $0.when < $1.when }.prefix(20))
    }

    private var hasHero: Bool {
        #if os(tvOS)
        true // the sidebar button floats over the page either way
        #else
        shelves.value?.contains { $0.isHero && !$0.items.isEmpty } ?? false
        #endif
    }

    /// Opens on the Home this device kept, then the server's. Only the first time: later, what
    /// is up is newer than what was kept (`loadMine`).
    private func load(force: Bool = false) async {
        if case .loading = shelves, !force, let kept = try? await services.client?.home(.cachedOnly), !kept.isEmpty {
            shelves = .loaded(kept)
        }
        let result = await services.load { try await $0.home(force ? .reload : .fresh) }
        switch result {
        case .loaded(let list):
            refreshFailed = false
            shelves = result
            // The Apple TV's Top Shelf shows the same Continue Watching and Up Next.
            services.updateTopShelf(list)
        case .failed:
            // Kept up while the client still has it: it drops what the server turned down.
            let stillKept = (try? await services.client?.home(.cachedOnly)) != nil
            if shelves.value != nil, stillKept { refreshFailed = true } else { shelves = result }
        case .loading:
            break
        }
    }

    /// This person's rails as they are now, in place of the ones up.
    private func loadMine() async {
        guard shelves.value != nil else { return await load() }
        switch await services.load({ try await $0.myRails() }) {
        case .loaded(let mine):
            refreshFailed = false
            let others = (shelves.value ?? []).filter { !$0.isPersonal }
            shelves = .loaded(others.filter(\.isHero) + mine + others.filter { !$0.isHero })
            services.updateTopShelf(mine)
        case .failed:
            refreshFailed = true
        case .loading:
            break
        }
    }
}

/// A small, non-blocking note over the rails when the profile's rails couldn't refresh.
private struct RailsRefreshFailedRow: View {
    let retry: () -> Void

    var body: some View {
        HStack(spacing: Metrics.space3) {
            Image(systemName: "exclamationmark.triangle").foregroundStyle(Theme.warning)
            Text("Couldn't refresh your rails", bundle: .module)
                .font(.subheadline).foregroundStyle(Theme.ink2)
            Spacer(minLength: Metrics.space2)
            Button(action: retry) { Text("Try Again", bundle: .module) }
                .buttonStyle(.strataGlass)
        }
        .padding(.horizontal, Metrics.space4)
        .padding(.vertical, Metrics.space3)
        .background(Theme.surface1, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .padding(.horizontal, Metrics.gutter)
        .accessibilityElement(children: .contain)
    }
}

/// The vertical stack of a page of rails. Lazy on iPhone and iPad; not on tvOS, where
/// the hero fills the screen: a lazy stack wouldn't build anything below it, leaving
/// the focus engine nowhere to go when you press down.
struct PageStack<Content: View>: View {
    @ViewBuilder let content: () -> Content

    var body: some View {
        #if os(tvOS)
        VStack(alignment: .leading, spacing: Metrics.railGap, content: content)
        #else
        LazyVStack(alignment: .leading, spacing: Metrics.railGap, content: content)
        #endif
    }
}

/// One server shelf as a rail of the right card type, as long as the server sent it; the
/// full list is behind its title's "›".
struct ShelfRail: View {
    @Environment(AppServices.self) private var services
    @Environment(\.pushRoute) private var pushRoute
    let shelf: Shelf
    /// The first ten carry their place in big numerals.
    var ranked = false

    var body: some View {
        #if os(tvOS)
        VStack(alignment: .leading, spacing: 0) {
            rail
            if shelf.kind == .continue && !shelf.items.isEmpty {
                Text("Press and hold for options", bundle: .module)
                    .font(.stFootnote).foregroundStyle(Theme.ink3)
                    .padding(.horizontal, Metrics.gutter)
                    .padding(.top, -Metrics.space4)
            }
        }
        #else
        rail
        #endif
    }

    private var rail: some View {
        Rail(shelf.title, link: seeAll) {
            ForEach(Array(shelf.items.enumerated()), id: \.element.id) { index, card in
                if shelf.kind == .continue {
                    // The title's own art and logo, not the episode's still: the line says which episode.
                    ContinueCard(id: card.id,
                                 title: card.title,
                                 episodeTitle: card.episode?.name,
                                 line: continueSubtitle(card),
                                 imageURL: card.backdropUrl ?? card.episode?.stillUrl,
                                 logoURL: card.logoUrl,
                                 progress: card.progressFraction,
                                 width: Metrics.landscapeWidth) {
                        if let request = card.watchRequest() { services.play(request) }
                    } actions: {
                        #if os(iOS)
                        // Visible on touch, not only behind a long press: at the end of the card's line.
                        Menu { actions(for: card) } label: {
                            Image(systemName: "ellipsis")
                                .font(.footnote.weight(.bold))
                                .foregroundStyle(Theme.onArtwork)
                                .frame(width: 44, height: 44)
                                .contentShape(Rectangle())
                        }
                        .accessibilityLabel(Text("More Options", bundle: .module))
                        #endif
                    }
                    .contextMenu { actions(for: card) }
                } else {
                    NavigationLink(value: card.route) {
                        PosterCardLabel(card: card, rank: ranked && index < 10 ? index + 1 : nil)
                    }
                    .cardButtonStyle()
                    .zoomSource(card.route)
                }
            }
        }
    }

    /// Where the title's "›" goes: My List's own page, or the rail in full.
    private var seeAll: Route? {
        guard shelf.kind == .titles else { return nil }
        return shelf.id == Shelf.Key.watchlist ? .myList : .rail(shelf.id, shelf.title)
    }

    /// "S1 E2 · 26m left" for an episode; the time left for a movie.
    private func continueSubtitle(_ card: TitleCard) -> String? {
        guard let episode = card.episode else { return card.remainingText }
        return [episode.code, card.remainingText].compactMap { $0 }.joined(separator: " · ")
    }

    @ViewBuilder private func actions(for card: TitleCard) -> some View {
        // A Button, not a NavigationLink: menu items sit outside the stack.
        Button { pushRoute(card.route) } label: { Label(card.type == .show ? "Go to Show" : "Go to Movie", systemImage: "info.circle") }
        Button { if let r = card.watchRequest(restart: true) { services.play(r) } } label: { Label(String(localized: "Play from Beginning", bundle: .module), systemImage: "arrow.counterclockwise") }
        if let target = card.watchRequest()?.target {
            Button { setWatched(target, true) } label: { Label(String(localized: "Mark as Watched", bundle: .module), systemImage: "checkmark.circle") }
        }
        // Off the rail until it's watched again; progress is kept.
        Button(role: .destructive) { hide(card) } label: {
            Label(String(localized: "Remove from Continue Watching", bundle: .module), systemImage: "minus.circle")
        }
    }

    private func hide(_ card: TitleCard) {
        Task { try? await services.titles.hideFromContinue(card.ref) }
    }

    /// Watched marks the item done, so it leaves the rail.
    private func setWatched(_ target: PlaybackTarget, _ watched: Bool) {
        Task { try? await services.titles.setWatched(target, watched) }
    }
}

/// Poster artwork and caption for a title, for use inside a NavigationLink.
struct PosterCardLabel: View {
    let card: TitleCard
    /// Fixed width in rails; `nil` fills the cell in a grid.
    var width: CGFloat? = Metrics.posterWidth
    /// Its place in a ranked rail, in big numerals on the art's top left, as the TV app's Top 10.
    var rank: Int?

    private var rankSize: CGFloat { Metrics.posterWidth * 0.34 }

    var body: some View {
        VStack(alignment: .leading, spacing: Metrics.cardCaptionGap) {
            // No title on the placeholder: the caption below already names it. What's on the
            // art is drawn in it, so on Apple TV it grows and tilts with it in focus.
            ArtworkImage(url: card.posterUrl, aspectRatio: 2 / 3, seed: card.id) {
                Color.clear
                    .overlay(alignment: .topLeading) {
                        if let rank {
                            Text(rank, format: .number)
                                .font(.system(size: rankSize, weight: .heavy))
                                .monospacedDigit()
                                .foregroundStyle(Theme.onArtwork)
                                .shadow(color: .black.opacity(0.55), radius: rankSize * 0.15, y: rankSize * 0.04)
                                .padding(.leading, rankSize * 0.2)
                                .padding(.top, rankSize * 0.06)
                        }
                    }
                    .overlay(alignment: .bottomLeading) {
                        // The server's label ("Episode 12").
                        if let badge = card.badge {
                            Text(badge)
                                .font(.stFootnote.weight(.semibold))
                                .foregroundStyle(Theme.onArtwork)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .background(.black.opacity(0.55), in: Capsule())
                                .padding(Metrics.space2)
                        }
                    }
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(card.title).font(.subheadline.weight(.semibold)).foregroundStyle(Theme.ink).lineLimit(1)
                // On a person's page the role ("Tony Lip", "Director") says more than the year.
                if let caption = card.role.map({ [$0, card.yearText].compactMap { $0 }.joined(separator: " · ") }) ?? card.yearText {
                    Text(caption).font(.stFootnote).foregroundStyle(Theme.ink3).lineLimit(1)
                }
            }
            #if os(tvOS)
            .opacity(0.9)
            #endif
        }
        .frame(width: width)
        .frame(maxWidth: width == nil ? .infinity : nil)
        .contentShape(Rectangle())
        // One element: the title, then what the caption and the badge say.
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(rank.map { Text("Number \($0), \(card.title)", bundle: .module) } ?? Text(card.title))
        .accessibilityValue([card.role, card.yearText, card.badge, card.providerKinds.first.map { String(localized: "on \($0.label)", bundle: .module) }]
            .compactMap { $0 }.joined(separator: ", "))
    }
}

/// Upcoming episodes of shows on My List, soonest first; the title opens the Calendar.
struct ComingUpRail: View {
    @Environment(\.pushRoute) private var pushRoute
    let episodes: [CalendarEntry]

    var body: some View {
        if !episodes.isEmpty {
            Rail(String(localized: "Upcoming Episodes", bundle: .module), seeAll: { pushRoute(.calendar) }) {
                ForEach(episodes) { episode in
                    NavigationLink(value: Route.title(episode.ref)) { ComingUpCard(episode: episode) }
                        .cardButtonStyle()
                        .zoomSource(Route.title(episode.ref))
                }
            }
        }
    }
}

private struct ComingUpCard: View {
    let episode: CalendarEntry

    var body: some View {
        VStack(alignment: .leading, spacing: Metrics.cardCaptionGap) {
            ArtworkImage(url: episode.backdropUrl, aspectRatio: 16 / 9, seed: episode.ref.description,
                         title: episode.backdropUrl == nil ? episode.title : nil)
            VStack(alignment: .leading, spacing: 2) {
                Text(when).eyebrowStyle(Calendar.current.isDateInToday(episode.when) ? Theme.accentText : Theme.ink3)
                Text(episode.title).font(.subheadline.weight(.semibold)).foregroundStyle(Theme.ink).lineLimit(1)
                Text(episode.label)
                    .font(.stFootnote).foregroundStyle(Theme.ink3).lineLimit(1)
            }
        }
        .frame(width: Metrics.landscapeWidth)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    /// "Today 9:00 PM", "Tomorrow", "Friday".
    private var when: String {
        let calendar = Calendar.current
        let time = episode.hasTime ? " " + episode.when.formatted(date: .omitted, time: .shortened) : ""
        if calendar.isDateInToday(episode.when) { return String(localized: "Today", bundle: .module) + time }
        if calendar.isDateInTomorrow(episode.when) { return String(localized: "Tomorrow", bundle: .module) + time }
        let inWeek = episode.when < calendar.date(byAdding: .day, value: 6, to: calendar.startOfDay(for: .now))!
        return episode.when.formatted(inWeek ? .dateTime.weekday(.wide) : .dateTime.month(.abbreviated).day())
    }
}

/// The Home hero: a carousel of featured titles (recently added, trending movies,
/// shows and anime) that moves on by itself. On iPhone and iPad a sideways swipe changes
/// the title in place, as the TV app's does, and tapping the art opens it; on tvOS the
/// "›" button after the hero's buttons moves to the next one.
struct HeroCarousel: View {
    @Environment(AppServices.self) private var services
    @Environment(\.pushRoute) private var pushRoute
    let cards: [TitleCard]
    /// The ref of each title on My List, from Home's own shelf.
    var watchlist: Set<String> = []
    /// Home's carousel takes focus when it first shows, so the app opens on Play rather
    /// than in the sidebar (which tvOS opens when nothing else can take focus while Home
    /// loads). Once per launch: later it would pull focus out of the sidebar mid-browse.
    var takesLaunchFocus = false
    @MainActor private static var tookLaunchFocus = false
    /// Taps on + not yet reflected in `watchlist`.
    @State private var listed: [String: Bool] = [:]
    /// What Play does for each title the carousel has shown, and the one after, once the
    /// server has said.
    @State private var plays = PlayLookups()
    /// Counts your My List taps, for the haptic (not reloads or a failed save).
    @State private var listTaps = 0
    @State private var index = 0
    #if os(iOS)
    /// How far the next title (or the one before, `toward` -1) has faded in over this
    /// one, 0 to 1: it follows your finger, then finishes or goes back when you let go.
    @State private var fade: CGFloat = 0
    @State private var toward = 1
    /// A sideways swipe is under way (decided once per drag, so scrolling the page isn't one).
    @State private var swiping = false
    @State private var sideways: Bool?
    /// Whether the fade running now ends on the other title, and which run it is (a new
    /// swipe or turn takes over from one still running).
    @State private var landing = false
    @State private var settleRun = 0
    @State private var heroWidth: CGFloat = 0
    /// Set while a finger is down, so a drag the system takes away still settles.
    @GestureState private var touching = false
    #endif
    /// A title's page grows out of the hero when its picture is tapped.
    @State private var zoom = UUID()
    /// Only moves on while it's on screen and the app is active: Home stays alive under
    /// other tabs and pushed pages (`onScreen`), and on the TV the page stack isn't lazy,
    /// so scrolling down to the rails doesn't take the hero away (`inView`).
    @State private var onScreen = false
    @State private var inView = true
    private var visible: Bool { onScreen && inView }
    @Environment(\.scenePhase) private var scenePhase
    /// Titles changing by themselves are hard to follow with VoiceOver and are motion.
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOver
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var sizeClass
    #endif
    #if os(tvOS)
    @FocusState private var focus: HeroButton?
    enum HeroButton: Hashable { case play, add, info, next }
    /// The button you chose, which focus goes back to as titles change (Play, when the
    /// next title has one, even if the last one didn't).
    @State private var chosen: HeroButton?
    /// Where the carousel itself last put focus, so that move isn't taken as your choice.
    @State private var placed: HeroButton?
    #endif

    private static let interval: Double = 8

    private struct AdvanceKey: Hashable {
        let index: Int
        let running: Bool
    }

    /// Moves on while on screen, buttons focused or not (as the TV app's does); focus stays
    /// on the same button for the next title. Never with Reduce Motion or VoiceOver on,
    /// nor while you're swiping.
    private var running: Bool { visible && scenePhase == .active && !reduceMotion && !voiceOver && !isSwiping }

    private var isSwiping: Bool {
        #if os(iOS)
        swiping
        #else
        false
        #endif
    }

    /// iPad's roomier layout, with the facts and the synopsis; always on the TV.
    private var roomy: Bool {
        #if os(iOS)
        sizeClass == .regular
        #else
        Metrics.isPadOrTV
        #endif
    }

    var body: some View {
        // On the TV the dots sit over the art; on iPhone and iPad, in their own row under
        // the buttons, with room to breathe.
        #if os(tvOS)
        let stack = content.overlay(alignment: .bottom) { dots }
        #else
        let stack = VStack(spacing: Metrics.space5) { content; dots }
        #endif
        stack
            .onChange(of: cards.count) { if index >= cards.count { index = 0 } }
            .onChange(of: watchlist) { listed = [:] }
            .sensoryFeedback(.selection, trigger: listTaps)
            .onAppear { onScreen = true }
            .onScrollVisibilityChange(threshold: 0.3) { inView = $0 }
            #if os(tvOS)
            .task {
                // Not when the app opened on a link: that page goes over Home and keeps focus.
                guard takesLaunchFocus, !Self.tookLaunchFocus, !cards.isEmpty,
                      services.coordinator.pendingRoute == nil else { return }
                Self.tookLaunchFocus = true
                // After the buttons are in place, so the focus engine can find them.
                try? await Task.sleep(for: .milliseconds(150))
                guard visible, services.coordinator.pendingRoute == nil else { return }
                if focus == nil {
                    chosen = .play
                    place(available(.play, on: cards[min(index, cards.count - 1)]))
                }
            }
            #endif
            .onDisappear { onScreen = false }
            // The title on screen, then the next, so its button is there when it comes up.
            // Not all of them: that would send the server looking for sources for ten
            // titles at once. After watching, Up Next moves on: ask again.
            .task(id: cards.isEmpty ? nil : "\(cards[min(index, cards.count - 1)].id)|\(services.progressRevision)") {
                plays.catchUp(to: services.progressRevision)
                guard !cards.isEmpty else { return }
                let current = min(index, cards.count - 1)
                await resolvePlay(cards[current])
                guard !Task.isCancelled, cards.count > 1 else { return }
                await resolvePlay(cards[(current + 1) % cards.count], ahead: true)
            }
            // The titles either side's art, so it's there when the carousel moves on.
            .onChange(of: index, initial: true) {
                guard cards.count > 1 else { return }
                for by in [1, -1] {
                    let card = cards[(min(index, cards.count - 1) + by + cards.count) % cards.count]
                    HeroArt.prefetch(backdropURL: card.backdropUrl, fallbackURL: card.posterUrl)
                }
            }
            // Restarts on every change, manual or not, so a swipe gets a full interval.
            .task(id: AdvanceKey(index: index, running: running)) {
                guard running else { return }
                try? await Task.sleep(for: .seconds(Self.interval))
                guard !Task.isCancelled, cards.count > 1 else { return }
                go(1)
            }
    }

    /// The next or previous title: the timer, the TV's "›" button, and VoiceOver's swipe
    /// up and down on the dots.
    private func go(_ by: Int) {
        guard cards.count > 1 else { return }
        #if os(tvOS)
        step(by)
        #elseif os(iOS)
        guard !swiping else { return }
        land()
        if toward == by {
            settle(landing: true, duration: 0.4)
        } else {
            // The title before isn't under this one yet: put it there, then fade it in.
            toward = by
            Task { @MainActor in settle(landing: true, duration: 0.4) }
        }
        #else
        index = (index + by + cards.count) % cards.count
        #endif
    }

    #if os(tvOS)
    private var content: some View {
        hero(cards[min(index, cards.count - 1)])
            .id(index)
            .transition(.opacity)
            .focusSection()
            .background(trackChoice())
    }

    private func step(_ by: Int) {
        // Only while focus is in the hero; from the rows below, it stays where it is.
        let want = focus == nil ? nil : (chosen ?? focus)
        withAnimation(.easeInOut(duration: 0.4)) { index = (index + by + cards.count) % cards.count }
        // The new title's buttons replace the old ones: focus the same kind.
        DispatchQueue.main.async { if let want { place(available(want, on: cards[index])) } }
    }

    private func place(_ button: HeroButton) {
        placed = button
        focus = button
    }

    /// Remembers the button you moved to.
    private func trackChoice() -> some View {
        Color.clear
            .onChange(of: focus) { _, new in
                guard let new else { return }
                if new == placed { placed = nil } else { chosen = new }
            }
    }
    #elseif os(iOS)
    /// The title fading in over this one as you swipe.
    private var incoming: Int { (min(index, cards.count - 1) + toward + cards.count) % cards.count }

    private var content: some View {
        let current = min(index, cards.count - 1)
        let card = cards[current]
        // Like the TV app's: the title changes in place rather than sliding, following your
        // finger. The text and buttons fade out early, the new picture fades in over the
        // old one, and the new text and buttons come in over the second half. The title
        // either side waits, unseen, under this one, so a swipe or a turn can start at once.
        let shown = cards.count > 1 ? [current, incoming] : [current]
        return ZStack {
            ForEach(shown, id: \.self) { i in
                hero(cards[i], layers: .art)
                    .id(cards[i].id)
                    .modifier(HeroFade(progress: fade, part: i == current ? .outgoingArt : .incomingArt))
                    .zIndex(i == current ? 0 : 1)
            }
            ForEach(shown, id: \.self) { i in
                hero(cards[i], layers: .info)
                    .id(cards[i].id)
                    .modifier(HeroFade(progress: fade, part: i == current ? .outgoingInfo : .incomingInfo))
                    .zIndex(i == current ? 2 : 3)
                    .allowsHitTesting(i == current && fade < 0.4)
                    .accessibilityHidden(i != current)
                    .accessibilityAction(named: cards[i].type == .movie ? Text("Go to Movie", bundle: .module) : Text("Go to Show", bundle: .module)) { pushRoute(cards[i].route, zoomFrom: zoom) }
            }
        }
        .contentShape(Rectangle())
        .onTapGesture { pushRoute(card.route, zoomFrom: zoom) }
        // Alongside the page's own scrolling, which takes the up and down. Not sooner
        // than 20pt: a shorter start takes the touch before the page can scroll.
        .simultaneousGesture(DragGesture(minimumDistance: Self.swipeStart)
            .updating($touching) { _, down, _ in down = true }
            .onChanged(dragged)
            .onEnded(released))
        // Once the finger is up, after the drag's own end: a drag the system took away
        // (which has no end) goes back to where it was.
        .onChange(of: touching) { _, down in
            guard !down else { return }
            Task { @MainActor in
                sideways = nil
                if swiping { swiping = false; settle(landing: false) }
            }
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { heroWidth = $0 }
        // Clipped at the sides only, so the art can stretch up into a pulled-down page.
        .clipShape(OpenTopRectangle())
        // A share of the page's height, as HeroBillboard sizes itself; its layers fill this.
        .containerRelativeFrame(.vertical) { length, _ in
            HeroLayout.height(featured: roomy, regular: roomy, container: length)
        }
        .zoomSource(id: zoom)
    }

    /// How far a finger goes to fade the next title all the way in, after the first
    /// `swipeStart` (so the fade starts from nothing rather than jumping).
    private var fadeDistance: CGFloat { min(max(heroWidth * 0.6, 200), 420) }
    private static let swipeStart: CGFloat = 20

    /// A sideways drag fades the next title in (to the left) or the one before (to the
    /// right) as far as the finger has gone; an upward or downward one is the page's.
    private func dragged(_ drag: DragGesture.Value) {
        let dx = drag.translation.width
        if sideways == nil {
            sideways = abs(dx) > abs(drag.translation.height) * 1.2
            guard sideways == true, cards.count > 1 else { return }
            land()
            swiping = true
        }
        guard swiping else { return }
        if dx != 0 { toward = dx < 0 ? 1 : -1 }
        fade = min(max(abs(dx) - Self.swipeStart, 0) / fadeDistance, 1)
    }

    /// Lifted: on to that title if it's past halfway, or flicked there; back otherwise.
    private func released(_ drag: DragGesture.Value) {
        sideways = nil
        guard swiping else { return }
        swiping = false
        let thrown = (-drag.predictedEndTranslation.width * CGFloat(toward) - Self.swipeStart) / fadeDistance
        settle(landing: thrown >= 0.5)
    }

    /// Fades the rest of the way in, or back out, from wherever the swipe left it.
    private func settle(landing: Bool, duration: Double? = nil) {
        settleRun += 1
        let run = settleRun
        self.landing = landing
        let goal: CGFloat = landing ? 1 : 0
        let animation: Animation = duration.map { .easeInOut(duration: $0) } ?? .easeOut(duration: 0.12 + 0.26 * abs(goal - fade))
        withAnimation(animation) { fade = goal } completion: {
            if run == settleRun { land() }
        }
    }

    /// Finishes a fade still running (a new swipe or turn takes over): the title it was
    /// heading for becomes the one on screen. Not animated: it already looks that way.
    private func land() {
        settleRun += 1
        if landing { index = incoming }
        landing = false
        fade = 0
        toward = 1
    }
    #else
    private var content: some View { hero(cards[min(index, cards.count - 1)]) }
    #endif

    /// What Play does for a title, as its page would answer it. Without one, the wide
    /// button opens the title.
    private func playChoice(_ card: TitleCard) -> PlayChoice? {
        // A movie in the library plays straight away, before the server has been asked.
        (plays.answers[card.id] ?? TitleActions.libraryPlay(card)).choice
    }

    /// The hero's wide button where there's nothing to play: "Go to Movie ›".
    private func goToLabel(_ card: TitleCard) -> some View {
        Label(card.type == .movie ? "Go to Movie" : "Go to Show", systemImage: "chevron.right")
            .labelStyle(TrailingIconLabelStyle())
            .font(.stHeadline)
            .padding(.horizontal, Metrics.space2)
            .frame(minWidth: primaryWidth, minHeight: labelHeight)
    }

    #if os(tvOS)
    private func hasPlay(_ card: TitleCard) -> Bool { playChoice(card) != nil }

    /// The wide button: Go to Movie, which becomes Play once the server has something to
    /// play. One button whose label changes, there from the start, so focus stays on it.
    private func primaryButton(_ card: TitleCard) -> some View {
        let choice = playChoice(card)
        return Button {
            if let choice {
                services.play(choice, title: card.title, artworkURL: card.backdropUrl, logoURL: card.logoUrl)
            } else {
                pushRoute(card.route)
            }
        } label: {
            ZStack {
                if let choice {
                    Label(choice.label, systemImage: "play.fill")
                        .font(.buttonLabel(heroControlSize))
                        .lineLimit(1)
                        .fixedSize()
                        .padding(.horizontal, Metrics.space2)
                } else {
                    goToLabel(card)
                }
            }
            .frame(minWidth: primaryWidth, minHeight: labelHeight)
            .animation(.easeInOut(duration: 0.25), value: plays.answers[card.id])
        }
        .buttonStyle(.strataGlass)
        .controlSize(heroControlSize)
        .tint(Theme.ink)
        .focused($focus, equals: .play)
    }

    /// Where focus goes on a title for the kind of button you were on: the same, when the
    /// title has it.
    private func available(_ button: HeroButton, on card: TitleCard) -> HeroButton {
        switch button {
        case .info: hasPlay(card) ? .info : .play
        case .play, .add, .next: button
        }
    }
    #endif

    /// Asks the server what Play does for a title, unless the library already said. One
    /// you've moved on to has to stay on screen a moment first, so skipping past titles
    /// doesn't set off a lookup for each.
    private func resolvePlay(_ card: TitleCard, ahead: Bool = false) async {
        guard TitleActions.libraryPlay(card).choice == nil else { return }
        if !ahead, !plays.isEmpty, !plays.hasAsked(card) {
            try? await Task.sleep(for: .milliseconds(300))
            guard !Task.isCancelled else { return }
        }
        let titles = services.titles
        await plays.ask(card, keep: { change in withAnimation(.easeInOut(duration: 0.25)) { change() } }) { await titles.play($0) }
    }

    private func key(_ card: TitleCard) -> String { card.ref.description }

    /// "Movie · 2026 · ★ 7.8", for the featured layout.
    private func meta(_ card: TitleCard) -> [String] {
        [card.type == .movie ? String(localized: "Movie", bundle: .module) : String(localized: "TV Show", bundle: .module), card.yearText, card.ratingText.map { "★ \($0)" }].compactMap { $0 }
    }
    private func isListed(_ card: TitleCard) -> Bool { listed[key(card)] ?? watchlist.contains(key(card)) }

    /// iPhone (a compact width): Play and My List at the TV app's sizes there.
    private var compact: Bool {
        #if os(iOS)
        !roomy
        #else
        false
        #endif
    }

    /// Play's label width inside its glass: a set width, as in the TV app; wider on iPad
    /// (as the title pages' Play) and on the TV.
    private var primaryWidth: CGFloat { compact ? Metrics.compactHeroLabel.width : (Metrics.heroPlayWidth ?? 300) }

    /// The buttons' labels' height inside their glass.
    private var labelHeight: CGFloat { compact ? Metrics.compactHeroLabel.height : 30 }

    /// A size down from the detail pages' buttons on the TV, so the hero's text leads; on
    /// iPhone, the regular size, whose slimmer glass gives the TV app's 48pt buttons.
    private var heroControlSize: ControlSize {
        #if os(tvOS)
        .regular
        #else
        compact ? .regular : .large
        #endif
    }

    private func hero(_ card: TitleCard, layers: HeroLayers = .all) -> some View {
        // iPhone gets one line of facts; Apple TV and iPad also have room for the synopsis.
        HeroBillboard(id: card.id, backdropURL: card.backdropUrl, fallbackURL: card.posterUrl, title: card.title, logoURL: card.logoUrl,
                      meta: meta(card), badges: roomy ? card.badge.map { [$0] } ?? [] : [],
                      overview: roomy ? card.overview : nil, paged: true, featured: true, layers: layers) {
            // Play when the server can play it now; otherwise the wide button opens it.
            #if os(tvOS)
            primaryButton(card)
            #else
            if let choice = playChoice(card) {
                PlayButton(choice.label, maxWidth: primaryWidth, size: heroControlSize, minHeight: labelHeight) { services.play(choice, title: card.title, artworkURL: card.backdropUrl, logoURL: card.logoUrl) }
            } else {
                Button { pushRoute(card.route) } label: { goToLabel(card) }
                    .buttonStyle(.strataGlass)
                    .controlSize(heroControlSize)
                    .tint(Theme.ink)
            }
            #endif
            let on = isListed(card)
            // Ink: glass labels take the tint.
            Button { toggleList(card) } label: {
                Image(systemName: on ? "checkmark" : "plus")
                    .font(.stHeadline)
                    .frame(width: labelHeight, height: labelHeight)
                    .contentTransition(.symbolEffect(.replace))
            }
            .buttonStyle(.strataGlass)
            .buttonBorderShape(.circle)
            .controlSize(heroControlSize)
            .tint(Theme.ink)
            .accessibilityLabel(on ? Text("Remove from My List", bundle: .module) : Text("Add to My List", bundle: .module))
            #if os(tvOS)
            .focused($focus, equals: .add)
            #endif
            #if os(tvOS)
            // No art to click on the TV: its page is a button away (the wide button, when
            // there's nothing to play).
            if hasPlay(card) {
                NavigationLink(value: card.route) {
                    Image(systemName: "info")
                        .font(.stHeadline)
                        .frame(width: 30, height: 30)
                }
                .buttonStyle(.strataGlass)
                .buttonBorderShape(.circle)
                .controlSize(heroControlSize)
                .tint(Theme.ink)
                .accessibilityLabel(Text("More Info", bundle: .module))
                .focused($focus, equals: .info)
            }
            // The next featured title; focus stays here, so it can be pressed again.
            if cards.count > 1 {
                Button { step(1) } label: {
                    Image(systemName: "chevron.right")
                        .font(.stHeadline)
                        .frame(width: 30, height: 30)
                }
                .buttonStyle(.strataGlass)
                .buttonBorderShape(.circle)
                .controlSize(heroControlSize)
                .tint(Theme.ink)
                .accessibilityLabel(Text("Next", bundle: .module))
                .focused($focus, equals: .next)
            }
            #endif
        }
    }

    private func toggleList(_ card: TitleCard) {
        let on = !isListed(card)
        listTaps += 1
        listed[key(card)] = on
        Task {
            // On success Home reloads, so the My List rail and Coming Up follow.
            do { try await services.titles.setOnList(card.ref, on) } catch { listed[key(card)] = !on }
        }
    }

    /// Over the art on the TV; on the page (light or dark) on iPhone and iPad.
    #if os(tvOS)
    private let dotColor = Theme.onArtwork
    #else
    private let dotColor = Theme.ink
    #endif

    /// Like the TV app's: the current title's dot is a bar that fills until the next one.
    @ViewBuilder private var dots: some View {
        if cards.count > 1 {
            HStack(spacing: 6) {
                ForEach(cards.indices, id: \.self) { i in
                    Capsule()
                        .fill(dotColor.opacity(0.35))
                        .frame(width: i == index ? 28 : 6, height: 6)
                        .overlay(alignment: .leading) {
                            if i == index {
                                // A new fill for each turn, so it starts empty again.
                                TurnFill(color: dotColor.opacity(0.9), running: running, duration: Self.interval)
                                    .id(AdvanceKey(index: index, running: running))
                            }
                        }
                }
            }
            .animation(.easeInOut(duration: 0.3), value: index)
            #if os(tvOS)
            .padding(.bottom, Metrics.space8)
            #endif
            // Swipe up or down with VoiceOver for the next or previous title.
            .accessibilityElement()
            .accessibilityLabel(Text("Featured", bundle: .module))
            .accessibilityValue(Text("\(cards[min(index, cards.count - 1)].title), \(index + 1) of \(cards.count)", bundle: .module))
            .accessibilityAdjustableAction { direction in
                switch direction {
                case .increment: go(1)
                case .decrement: go(-1)
                @unknown default: break
                }
            }
        }
    }
}

#if os(iOS)
/// One layer of a hero while it changes title: the outgoing picture stays whole under the
/// incoming one, which fades in as far as the change has gone; the outgoing text and
/// buttons are gone by 40%, and the incoming ones come in over the second half. Worked
/// out on every frame, so it follows a finger and an animation alike.
private struct HeroFade: ViewModifier, Animatable {
    enum Part { case outgoingArt, incomingArt, outgoingInfo, incomingInfo }
    var progress: CGFloat
    let part: Part

    var animatableData: CGFloat {
        get { progress }
        set { progress = newValue }
    }

    func body(content: Content) -> some View { content.opacity(opacity) }

    private var opacity: Double {
        let p = min(max(progress, 0), 1)
        switch part {
        case .outgoingArt: return 1
        case .incomingArt: return p
        case .outgoingInfo: return 1 - min(p / 0.4, 1)
        case .incomingInfo: return max(0, (p - 0.5) / 0.5)
        }
    }
}
#endif

/// The current dot's bar, filling over a title's turn: one animation per turn rather
/// than redrawing every frame. Paused, it shows full.
private struct TurnFill: View {
    let color: Color
    let running: Bool
    let duration: Double
    @State private var progress: CGFloat

    init(color: Color, running: Bool, duration: Double) {
        self.color = color
        self.running = running
        self.duration = duration
        _progress = State(initialValue: running ? 0 : 1)
    }

    var body: some View {
        Capsule().fill(color)
            .frame(width: 6 + 22 * progress)
            .onAppear {
                guard running else { return }
                withAnimation(.linear(duration: duration)) { progress = 1 }
            }
    }
}

/// Title, then icon: "Go to Show ›".
private struct TrailingIconLabelStyle: LabelStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 6) { configuration.title; configuration.icon.imageScale(.small) }
    }
}
