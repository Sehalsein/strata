import SwiftUI
import StrataKit
import StrataDesign

/// The Movies, Shows or Anime tab as the server lays it out (a spotlight, then Trending,
/// Latest Episodes and more), or the rails of the genre chosen.
struct BrowseView: View {
    @Environment(AppServices.self) private var services
    @Environment(\.pushRoute) private var pushRoute
    let type: BrowseType
    @State private var page: Loadable<[Shelf]> = .loading
    @State private var genres: [Genre] = []
    @State private var genre: Genre?
    @State private var genreShelves: Loadable<[Shelf]> = .loading

    /// `genre`: the page opens with that genre chosen, as Search's genre tiles open it.
    init(type: BrowseType, genre: Genre? = nil) {
        self.type = type
        _genre = State(initialValue: genre)
    }

    private var title: String {
        switch type {
        case .movie: String(localized: "Movies", bundle: .module)
        case .show: String(localized: "Shows", bundle: .module)
        case .anime: String(localized: "Anime", bundle: .module)
        }
    }

    var body: some View {
        ScrollView {
            PageStack {
                if let hero, genre == nil {
                    HeroCarousel(cards: hero.items)
                        .tvAboveFilterRow(!genres.isEmpty)
                } else if loadingSpotlight {
                    SkeletonHero(featured: true)
                }
                #if os(tvOS)
                if loadingSpotlight {
                    EmptyView()
                } else if hero == nil || genre != nil {
                    // No spotlight: the page's title, with the genre filter beside it.
                    TVTabHeader(title: title) {
                        if !genres.isEmpty { GenreMenu(genres: genres, selected: $genre) }
                    }
                } else if !genres.isEmpty {
                    // A full-width section: pressing down from the tab bar (or the hero)
                    // lands here first, rather than on whichever poster sits under it.
                    HStack { GenreMenu(genres: genres, selected: $genre); Spacer() }
                        .padding(.horizontal, Metrics.gutter)
                        .focusSection()
                }
                #endif
                if let genre {
                    genreContent(genre)
                } else {
                    allContent
                }
            }
            #if !os(tvOS)
            .padding(.top, showsHero ? 0 : Metrics.space4)
            #endif
            .padding(.bottom, Metrics.space4)
        }
        #if !os(tvOS)
        // The spotlight runs to the top edge, under the bar, like Home's hero.
        .heroUnderBar(showsHero)
        #endif
        .background(Theme.bg.ignoresSafeArea())
        .fullBleedOnTV()
        #if os(tvOS)
        .ignoresSafeArea(edges: .top)
        #else
        .navigationTitle(title)
        #if os(iOS)
        .navigationBarTitleDisplayMode(showsHero ? .inline : .automatic)
        #endif
        // The active genre stays visible however far you scroll.
        .navigationSubtitle(genre?.name ?? "")
        .toolbar {
            if !genres.isEmpty {
                ToolbarItem(placement: .primaryAction) { GenreMenu(genres: genres, selected: $genre) }
            }
            ProfileToolbarItems()
        }
        .refreshable { await load(force: true); await loadGenreShelves(force: true) }
        #endif
        .task { await load() }
        .task { await loadGenres() }
        .task(id: genre) {
            genreShelves = .loading
            await loadGenreShelves()
        }
    }

    private func loadGenreShelves(force: Bool = false) async {
        guard let genre else { return }
        await services.loadCached(force: force, { try await $0.genreRails(type, genreId: genre.id, $1) }) { genreShelves = $0 }
    }

    @ViewBuilder private func genreContent(_ genre: Genre) -> some View {
        switch genreShelves {
        case .loading:
            SkeletonRail(width: Metrics.posterWidth)
            SkeletonRail(width: Metrics.posterWidth)
        case .failed(let message):
            MessageView(systemImage: "wifi.exclamationmark", title: String(localized: "Couldn't load \(genre.name)", bundle: .module), message: message, actionTitle: String(localized: "Try Again", bundle: .module)) {
                Task { genreShelves = .loading; await loadGenreShelves() }
            }
            .frame(minHeight: 300)
        case .loaded(let shelves) where shelves.isEmpty:
            MessageView(systemImage: "film.stack", title: String(localized: "Nothing in \(genre.name) yet", bundle: .module)).frame(minHeight: 300)
        case .loaded(let shelves):
            ForEach(shelves) { shelf in ShelfRail(shelf: shelf) }
        }
    }

    private var hero: Shelf? { page.value?.first { $0.isHero && !$0.items.isEmpty } }
    private var showsHero: Bool { (hero != nil || loadingSpotlight) && genre == nil }

    /// The spotlight's shape while the page loads, rather than the page title it would replace.
    private var loadingSpotlight: Bool {
        if genre == nil, case .loading = page { return true }
        return false
    }

    @ViewBuilder private var allContent: some View {
        switch page {
        case .loading:
            SkeletonRail(width: Metrics.posterWidth)
            SkeletonRail(width: Metrics.posterWidth)
        case .failed(let message):
            MessageView(systemImage: "wifi.exclamationmark", title: String(localized: "Couldn't load \(title)", bundle: .module), message: message, actionTitle: String(localized: "Try Again", bundle: .module)) {
                Task { page = .loading; await load() }
            }
            .frame(minHeight: 400)
        case .loaded(let list) where list.isEmpty:
            MessageView(systemImage: "film.stack", title: String(localized: "Nothing in \(title) yet", bundle: .module)).frame(minHeight: 400)
        case .loaded(let list):
            ForEach(list.filter { !$0.isHero }) { shelf in ShelfRail(shelf: shelf) }
        }
    }

    private func loadGenres() async {
        await services.loadCached({ try await $0.genres(type, $1) }) { if case .loaded(let items) = $0 { genres = items } }
    }

    private func load(force: Bool = false) async {
        await services.loadCached(force: force, { try await $0.rails(type, $1) }) { page = $0 }
    }
}

/// One button that names the active genre ("All Genres", "Comedy") and opens the list,
/// so the current filter is always on screen instead of somewhere in a scrolling row.
struct GenreMenu: View {
    let genres: [Genre]
    @Binding var selected: Genre?

    var body: some View {
        Menu {
            Picker(String(localized: "Genre", bundle: .module), selection: $selected) {
                Text("All Genres", bundle: .module).tag(Genre?.none)
                ForEach(genres) { genre in Text(genre.name).tag(Genre?.some(genre)) }
            }
            .pickerStyle(.inline)
        } label: {
            #if os(tvOS)
            Label(selected?.name ?? String(localized: "All Genres", bundle: .module), systemImage: "line.3.horizontal.decrease")
                .font(.system(size: 26, weight: .semibold))
            #else
            Label(selected?.name ?? String(localized: "Genre", bundle: .module), systemImage: selected == nil ? "line.3.horizontal.decrease.circle" : "line.3.horizontal.decrease.circle.fill")
            #endif
        }
        #if os(tvOS)
        // A compact filter pill, not a page-sized button.
        .buttonStyle(.strataGlass)
        .controlSize(.small)
        .tint(Theme.ink)
        #endif
        .accessibilityLabel(selected.map { String(localized: "Genre: \($0.name)", bundle: .module) } ?? String(localized: "Filter by genre", bundle: .module))
    }
}

extension View {
    /// On the TV, a hero with a filter row under it gives up some of the gap to it, so
    /// the row sits close and the first row of posters still shows below. The hero gives
    /// the space, not the row: negative padding on the row itself left it no height at
    /// all, and a control in a row with no height can't take focus.
    @ViewBuilder func tvAboveFilterRow(_ above: Bool) -> some View {
        #if os(tvOS)
        padding(.bottom, above ? -Metrics.space12 : 0)
        #else
        self
        #endif
    }
}

/// A rail in full ("See all"), in the server's order.
struct RailListView: View {
    @Environment(AppServices.self) private var services
    let key: String
    let title: String
    @State private var rail: Loadable<Shelf> = .loading

    var body: some View {
        ScrollView {
            TVPageHeader(title: title)
            switch rail {
            case .loading: SkeletonGrid().padding(.vertical, Metrics.space4)
            case .failed(let message):
                MessageView(systemImage: "exclamationmark.triangle", title: String(localized: "Couldn't load \(title)", bundle: .module), message: message, actionTitle: String(localized: "Try Again", bundle: .module)) {
                    Task { rail = .loading; await load() }
                }
                .frame(minHeight: 400)
            case .loaded(let shelf) where shelf.items.isEmpty:
                MessageView(systemImage: "film.stack", title: String(localized: "Nothing here yet", bundle: .module)).frame(minHeight: 400)
            case .loaded(let shelf):
                PosterGrid {
                    ForEach(shelf.items) { card in
                        NavigationLink(value: card.route) { PosterCardLabel(card: card, width: nil) }.cardButtonStyle().zoomSource(card.route)
                    }
                }
                .padding(.vertical, Metrics.space4)
            }
        }
        .background(Theme.bg.ignoresSafeArea())
        .fullBleedOnTV()
        .pageTitle(title)
        #if os(iOS)
        .refreshable { await load(force: true) }
        #endif
        .task { await load() }
    }

    /// A failed reload keeps the list up.
    private func load(force: Bool = false) async {
        await services.loadCached(force: force, { try await $0.rail(key, $1) }) { result in
            if case .failed = result, rail.value != nil { return }
            rail = result
        }
    }
}

/// What the Search tab's scope bar narrows results to.
/// A genre on Search: its name on a tinted tile, opening the Movies or Shows page with the
/// genre chosen. The tints take turns, so a row of them reads as separate tiles.
private struct GenreTile: View {
    let genre: Genre
    let type: BrowseType
    let index: Int

    private var size: CGSize {
        if Metrics.isTV { return CGSize(width: 320, height: 140) }
        return Metrics.isPadOrTV ? CGSize(width: 190, height: 92) : CGSize(width: 156, height: 76)
    }

    private var tint: Color { Theme.avatarFills[index % Theme.avatarFills.count] }

    var body: some View {
        NavigationLink(value: Route.genre(type, genre)) {
            Text(genre.name)
                .font(Metrics.isTV ? .system(size: 30, weight: .semibold) : .stHeadline)
                .foregroundStyle(Theme.ink)
                .multilineTextAlignment(.leading)
                .lineLimit(2)
                .minimumScaleFactor(0.85)
                .padding(Metrics.isTV ? Metrics.space6 : Metrics.space3)
                .frame(width: size.width, height: size.height, alignment: .bottomLeading)
                .background {
                    LinearGradient(colors: [tint.opacity(0.42), tint.opacity(0.12)], startPoint: .topTrailing, endPoint: .bottomLeading)
                        .background(Theme.surface2)
                }
                .clipShape(.rect(cornerRadius: Metrics.radiusMD, style: .continuous))
        }
        #if os(tvOS)
        .buttonStyle(.card)
        #else
        .cardButtonStyle()
        #endif
        .accessibilityLabel(Text(type == .movie ? "\(genre.name) movies" : "\(genre.name) shows", bundle: .module))
    }
}

enum SearchScope: String, CaseIterable, Identifiable {
    case all, movies, shows
    var id: String { rawValue }
    var title: String {
        switch self {
        case .all: String(localized: "All", bundle: .module)
        case .movies: String(localized: "Movies", bundle: .module)
        case .shows: String(localized: "Shows", bundle: .module)
        }
    }
    func includes(_ card: TitleCard) -> Bool {
        switch self {
        case .all: true
        case .movies: card.type == .movie
        case .shows: card.type == .show
        }
    }
}

/// The last searches on this device, newest first, kept per profile.
struct RecentSearches {
    static let limit = 8
    let profileID: String

    private var key: String { "strata.recentSearches.\(profileID)" }
    var items: [String] { UserDefaults.standard.stringArray(forKey: key) ?? [] }

    func add(_ query: String) {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard q.count >= 2 else { return }
        var list = items.filter { $0.caseInsensitiveCompare(q) != .orderedSame }
        list.insert(q, at: 0)
        UserDefaults.standard.set(Array(list.prefix(Self.limit)), forKey: key)
    }

    func remove(_ query: String) {
        UserDefaults.standard.set(items.filter { $0 != query }, forKey: key)
    }

    func clear() { UserDefaults.standard.removeObject(forKey: key) }
}

/// The Search tab. The field always shows under the title, like the TV app's: on iPhone
/// the automatic placement showed no field at all, and on iPad, in the toolbar, it was a
/// second search button beside the tab bar's Search tab.
struct SearchTab: View {
    @Environment(AppServices.self) private var services
    @Environment(\.selectedTab) private var selectedTab
    @State private var query = ""
    @State private var scope = SearchScope.all

    var body: some View {
        tab
            // A search Siri or Shortcuts asked for.
            .onAppear(perform: takePending)
            .onChange(of: services.coordinator.pendingSearch) { takePending() }
            .onChange(of: selectedTab) { takePending() }
    }

    /// Only while Search is the tab on screen: once visited it stays alive under the
    /// others, and taking the query there would leave it in a tab nobody sees (the shell
    /// switches to Search while the query is still waiting).
    private func takePending() {
        guard selectedTab == .search, let pending = services.coordinator.pendingSearch else { return }
        services.coordinator.pendingSearch = nil
        query = pending
    }

    @ViewBuilder private var tab: some View {
        #if os(iOS)
        StackHost(tab: .search) {
            SearchView(query: $query, scope: scope)
                .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: String(localized: "Movies and shows", bundle: .module))
                .searchScopes($scope) { scopeTags }
        }
        #else
        StackHost(tab: .search) {
            SearchView(query: $query, scope: scope)
                .searchable(text: $query, prompt: String(localized: "Movies and shows", bundle: .module))
                .searchScopes($scope) { scopeTags }
                #if os(tvOS)
                // Below the sidebar's "‹ Search" button, which otherwise sits on the typed text.
                .padding(.top, 72)
                #endif
        }
        #endif
    }

    @ViewBuilder private var scopeTags: some View {
        ForEach(SearchScope.allCases) { Text($0.title).tag($0) }
    }
}

struct SearchView: View {
    @Environment(AppServices.self) private var services
    @Binding var query: String
    var scope = SearchScope.all
    @State private var results: Loadable<[TitleCard]>?
    @State private var recents: [String] = []
    @State private var trending: [TitleCard] = []
    @State private var movieGenres: [Genre] = []
    @State private var showGenres: [Genre] = []

    /// The page keeps to the safe area on the TV, which already insets it.
    private static var gridInset: CGFloat { Metrics.isTV ? 0 : Metrics.gutter }
    private var recentStore: RecentSearches { RecentSearches(profileID: services.store.activeID ?? "") }

    var body: some View {
        ScrollView {
            switch results {
            case nil:
                idle
            case .loading?:
                SkeletonGrid(inset: Self.gridInset).padding(.vertical, Metrics.space4)
            case .failed(let message)?:
                MessageView(systemImage: "exclamationmark.triangle", title: String(localized: "Search failed", bundle: .module), message: message)
            case .loaded(let all)?:
                let cards = all.filter(scope.includes)
                if cards.isEmpty {
                    MessageView(systemImage: "magnifyingglass", title: String(localized: "No results for “\(query)”", bundle: .module),
                                message: all.isEmpty ? nil : String(localized: "Try the All scope.", bundle: .module)).frame(minHeight: 400)
                } else {
                    PosterGrid(inset: Self.gridInset) {
                        ForEach(cards) { card in
                            NavigationLink(value: card.route) { PosterCardLabel(card: card, width: nil) }.cardButtonStyle().zoomSource(card.route)
                        }
                    }
                    .padding(.vertical, Metrics.space4)
                }
            }
        }
        .background(Theme.bg.ignoresSafeArea())
        // Not full bleed on the TV: the system's search field and keyboard keep to the
        // safe area, and its own title stands in for a pinned "Search" over the keyboard.
        .pageTitle(String(localized: "Search", bundle: .module))
        .onAppear { recents = recentStore.items }
        .task { await loadTrending() }
        .task { await loadGenres() }
        .task(id: query) {
            let q = query.trimmingCharacters(in: .whitespaces)
            guard q.count >= 2 else { results = nil; return }
            try? await Task.sleep(for: .milliseconds(350))
            guard !Task.isCancelled else { return }
            // The last results stay up while typing; the spinner is only for the first search.
            if results?.value == nil { results = .loading }
            let result = await services.load { try await $0.search(q) }
            if !Task.isCancelled {
                results = result
                if case .loaded(let cards) = result, !cards.isEmpty {
                    recentStore.add(q)
                    recents = recentStore.items
                }
            }
        }
    }

    /// Nothing typed: the recent searches, or else what's trending.
    @ViewBuilder private var idle: some View {
        if !recents.isEmpty {
            VStack(alignment: .leading, spacing: Metrics.space2) {
                HStack {
                    Text("Recent Searches", bundle: .module).font(.stHeadline).foregroundStyle(Theme.ink)
                    Spacer()
                    Button(String(localized: "Clear", bundle: .module)) {
                        recentStore.clear()
                        recents = []
                    }
                    .font(.stCallout)
                    #if !os(tvOS)
                    .buttonStyle(.plain)
                    .foregroundStyle(Theme.accentText)
                    #endif
                }
                ForEach(recents, id: \.self) { recent in
                    HStack(spacing: Metrics.space2) {
                        Button { query = recent } label: {
                            Label(recent, systemImage: "clock.arrow.circlepath")
                                .font(.stBody).foregroundStyle(Theme.ink)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .contentShape(Rectangle())
                        }
                        #if !os(tvOS)
                        .buttonStyle(.plain)
                        #endif
                        Button {
                            recentStore.remove(recent)
                            recents = recentStore.items
                        } label: {
                            Image(systemName: "xmark").font(.stCallout).foregroundStyle(Theme.ink3).padding(Metrics.space2)
                        }
                        #if !os(tvOS)
                        .buttonStyle(.plain)
                        #endif
                        .accessibilityLabel(Text("Remove \(recent)", bundle: .module))
                    }
                }
            }
            .padding(.horizontal, Self.gridInset)
            .padding(.vertical, Metrics.space4)
            #if os(tvOS)
            .focusSection()
            #endif
        }
        if !trending.isEmpty {
            Rail(String(localized: "Trending", bundle: .module)) {
                ForEach(trending) { card in
                    NavigationLink(value: card.route) { PosterCardLabel(card: card) }.cardButtonStyle().zoomSource(card.route)
                }
            }
            .padding(.vertical, Metrics.space4)
        } else if recents.isEmpty {
            MessageView(systemImage: "magnifyingglass", title: String(localized: "Search movies and shows", bundle: .module),
                        message: String(localized: "Find any movie or show to watch or add to My List.", bundle: .module))
                .frame(minHeight: 400)
        }
        // Genres to browse when there's nothing in mind, as the Movies and Shows pages
        // have them, for the scope chosen.
        if scope != .shows, !movieGenres.isEmpty {
            Rail(String(localized: "Movie Genres", bundle: .module)) {
                ForEach(Array(movieGenres.enumerated()), id: \.element.id) { i, genre in GenreTile(genre: genre, type: .movie, index: i) }
            }
            .padding(.vertical, Metrics.space4)
        }
        if scope != .movies, !showGenres.isEmpty {
            Rail(String(localized: "Show Genres", bundle: .module)) {
                ForEach(Array(showGenres.enumerated()), id: \.element.id) { i, genre in GenreTile(genre: genre, type: .show, index: i) }
            }
            .padding(.vertical, Metrics.space4)
        }
    }

    private func loadGenres() async {
        await services.loadCached({ try await $0.genres(.movie, $1) }) { if case .loaded(let items) = $0 { movieGenres = items } }
        await services.loadCached({ try await $0.genres(.show, $1) }) { if case .loaded(let items) = $0 { showGenres = items } }
    }

    private func loadTrending() async {
        async let movies = services.load { try await $0.rail(Shelf.Key.trendingMovies).items }
        async let shows = services.load { try await $0.rail(Shelf.Key.trendingShows).items }
        let (m, s) = await (movies.value ?? [], shows.value ?? [])
        // Interleaved, so neither type crowds the other out.
        var merged: [TitleCard] = []
        for i in 0..<max(m.count, s.count) {
            if i < m.count { merged.append(m[i]) }
            if i < s.count { merged.append(s[i]) }
        }
        trending = Array(merged.prefix(Metrics.railLimit))
    }
}

/// The account's watchlist.
struct MyListView: View {
    @Environment(AppServices.self) private var services
    @Environment(\.showsSidebar) private var showsSidebar
    @State private var items: Loadable<[TitleCard]> = .loading

    var body: some View {
        ScrollView {
            TVPageHeader(title: String(localized: "My List", bundle: .module))
            switch items {
            case .loading: SkeletonGrid().padding(.vertical, Metrics.space4)
            case .failed(let message):
                MessageView(systemImage: "exclamationmark.triangle", title: String(localized: "Couldn't load My List", bundle: .module), message: message)
            case .loaded(let cards) where cards.isEmpty:
                MessageView(systemImage: "bookmark", title: String(localized: "Your list is empty", bundle: .module), message: String(localized: "Add movies and shows with My List on their page.", bundle: .module))
                    .frame(minHeight: 400)
                // No way to switch tabs from here (the selection is read-only to this view),
                // so Browse pushes the trending list instead.
                NavigationLink(value: Route.rail(Shelf.Key.trendingMovies, String(localized: "Trending Movies", bundle: .module))) {
                    Label(String(localized: "Browse", bundle: .module), systemImage: "film.stack")
                }
                .buttonStyle(.borderedProminent)
                .padding(.bottom, Metrics.space8)
            case .loaded(let cards):
                PosterGrid {
                    ForEach(cards) { card in
                        NavigationLink(value: card.route) { PosterCardLabel(card: card, width: nil) }.cardButtonStyle().zoomSource(card.route)
                            .contextMenu {
                                Button(role: .destructive) {
                                    Task { await remove(card) }
                                } label: {
                                    Label(String(localized: "Remove from My List", bundle: .module), systemImage: "bookmark.slash")
                                }
                            }
                    }
                }
                .padding(.vertical, Metrics.space4)
                // A short list leaves the page mostly empty: how to fill it, as the TV app says.
                if cards.count < 8 {
                    Label {
                        Text("Add movies and shows with \(Image(systemName: "plus")) on their page.", bundle: .module)
                    } icon: {
                        Image(systemName: "bookmark")
                    }
                    .font(.stFootnote)
                    .foregroundStyle(Theme.ink3)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, Metrics.space6)
                }
            }
        }
        .background(Theme.bg.ignoresSafeArea())
        .fullBleedOnTV()
        .pageTitle(String(localized: "My List", bundle: .module))
        #if os(iOS)
        // The iPad sidebar has Downloads.
        .toolbar {
            if !showsSidebar {
                ToolbarItem(placement: .primaryAction) {
                    NavigationLink { DownloadsView() } label: { Label(String(localized: "Downloads", bundle: .module), systemImage: "arrow.down.circle") }
                }
            }
        }
        .refreshable { items = await services.load { try await $0.watchlist() } }
        #endif
        .task { items = await services.load { try await $0.watchlist() } }
    }

    /// Takes the title off the list right away and puts it back if the server says no.
    private func remove(_ card: TitleCard) async {
        guard case .loaded(let cards) = items else { return }
        withAnimation { items = .loaded(cards.filter { $0.id != card.id }) }
        do {
            try await services.titles.setOnList(card.ref, false)
        } catch {
            withAnimation { items = .loaded(cards) }
        }
    }
}
