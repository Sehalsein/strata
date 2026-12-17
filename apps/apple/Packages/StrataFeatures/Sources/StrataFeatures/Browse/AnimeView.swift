import SwiftUI
import StrataKit
import StrataDesign

/// The Anime tab, as the server sends it: a spotlight carousel, then rails (trending,
/// latest episodes, top airing…), with its own category menu (Isekai, Slice of Life…).
struct AnimeView: View {
    @Environment(AppServices.self) private var services
    @State private var categories: [AnimeCategory] = []
    @State private var category: AnimeCategory?
    @State private var shelves: Loadable<[Shelf]> = .loading

    var body: some View {
        ScrollView {
            PageStack {
                if let hero {
                    HeroCarousel(cards: hero.items)
                        .tvAboveFilterRow(!categories.isEmpty)
                } else if loadingSpotlight {
                    SkeletonHero(featured: true)
                }
                #if os(tvOS)
                if loadingSpotlight {
                    EmptyView()
                } else if hero == nil {
                    // No spotlight (a category): the page's title, with the menu beside it.
                    TVTabHeader(title: String(localized: "Anime", bundle: .module)) { if !categories.isEmpty { menu } }
                } else if !categories.isEmpty {
                    // A full-width section: pressing down from the tab bar (or the hero)
                    // lands here first, rather than on whichever poster sits under it.
                    HStack { menu; Spacer() }
                        .padding(.horizontal, Metrics.gutter)
                        .focusSection()
                }
                #endif
                content
            }
            #if !os(tvOS)
            .padding(.top, hero == nil && !loadingSpotlight ? Metrics.space4 : 0)
            .padding(.bottom, Metrics.space4)
            #endif
            .padding(.bottom, Metrics.space12)
        }
        #if !os(tvOS)
        // The spotlight runs to the top edge, under the bar, like Home's hero.
        .heroUnderBar(hero != nil || loadingSpotlight)
        #endif
        .background(Theme.bg.ignoresSafeArea())
        .fullBleedOnTV()
        #if os(tvOS)
        .ignoresSafeArea(edges: .top)
        #else
        .navigationTitle(Text("Anime", bundle: .module))
        .navigationSubtitle(category?.name ?? "")
        #if os(iOS)
        .navigationBarTitleDisplayMode(hero == nil ? .automatic : .inline)
        #endif
        .toolbar {
            if !categories.isEmpty { ToolbarItem(placement: .primaryAction) { menu } }
            ProfileToolbarItems()
        }
        .refreshable { await load(force: true) }
        #endif
        .task { await loadCategories() }
        .task(id: category) {
            shelves = .loading
            await load()
        }
    }

    private func loadCategories(force: Bool = false) async {
        await services.loadCached(force: force, { try await $0.animeCategories($1) }) { if case .loaded(let items) = $0 { categories = items } }
    }

    private var menu: some View {
        GenreMenu(genres: categories, selected: $category, name: \.name, noun: String(localized: "Category", bundle: .module), allTitle: String(localized: "All Anime", bundle: .module))
    }

    @ViewBuilder private var content: some View {
        switch shelves {
        case .loading:
            SkeletonRail(width: Metrics.posterWidth)
            SkeletonRail(width: Metrics.posterWidth)
        case .failed(let message):
            MessageView(systemImage: "wifi.exclamationmark", title: String(localized: "Couldn't load Anime", bundle: .module), message: message, actionTitle: String(localized: "Try Again", bundle: .module)) {
                Task { await load() }
            }
            .frame(minHeight: 400)
        case .loaded(let list) where list.isEmpty:
            MessageView(systemImage: "film.stack", title: String(localized: "Nothing in \(category?.name ?? "Anime") yet", bundle: .module)).frame(minHeight: 400)
        case .loaded(let list):
            // The hero sits above the category menu.
            ForEach(list.filter { $0.style != .hero }) { shelf in ShelfRail(shelf: shelf) }
        }
    }

    /// All Anime has a spotlight: its shape while the page loads.
    private var loadingSpotlight: Bool {
        if category == nil, case .loading = shelves { return true }
        return false
    }

    /// The spotlight, when the server sends one (not for a category).
    private var hero: Shelf? {
        shelves.value?.first { $0.style == .hero && !$0.items.isEmpty }
    }

    private func load(force: Bool = false) async {
        await services.loadCached(force: force, { try await $0.anime(category: category?.id, $1) }) { shelves = $0 }
    }
}

/// One of the Anime tab's lists in full ("See all"), in the server's order.
struct AnimeListView: View {
    @Environment(AppServices.self) private var services
    let id: String
    let title: String
    /// `id` is a row's full-list path from the server (any page's "See all"), not an Anime list.
    var fullRow = false
    @State private var items: Loadable<[TitleCard]> = .loading

    var body: some View {
        ScrollView {
            TVPageHeader(title: title)
            switch items {
            case .loading: SkeletonGrid().padding(.vertical, Metrics.space4)
            case .failed(let message):
                MessageView(systemImage: "exclamationmark.triangle", title: String(localized: "Couldn't load \(title)", bundle: .module), message: message, actionTitle: String(localized: "Try Again", bundle: .module)) {
                    Task { await load(force: true) }
                }
            case .loaded(let cards):
                PosterGrid {
                    ForEach(cards) { card in
                        NavigationLink(value: card.route) { PosterCardLabel(card: card, width: nil) }.cardButtonStyle().zoomSource(card.route)
                    }
                }
                .padding(.vertical, Metrics.space4)
            }
        }
        .background(Theme.bg.ignoresSafeArea())
        .fullBleedOnTV()
        .pageTitle(title)
        #if !os(tvOS)
        .refreshable { await load(force: true) }
        #endif
        .task { await load() }
    }

    private func load(force: Bool = false) async {
        if fullRow {
            await services.loadCached(force: force, { try await $0.rowList(id, $1) }) { items = $0 }
        } else {
            await services.loadCached(force: force, { try await $0.animeList(id, $1) }) { items = $0 }
        }
    }
}
