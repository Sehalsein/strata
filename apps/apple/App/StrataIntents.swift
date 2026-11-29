import AppIntents
import SwiftUI
import StrataKit
import StrataFeatures
#if os(iOS)
import CoreSpotlight
#endif

// Siri, Shortcuts and Spotlight. Every intent runs in the app (it opens), so it uses the
// signed-in profile and the app's own navigation; nothing here holds a token or a server.

/// The app's services, once the app has made them (an intent can launch the app).
@MainActor
private func appServices() async -> AppServices? {
    for _ in 0..<20 {
        if let services = AppServices.current { return services }
        try? await Task.sleep(for: .milliseconds(100))
    }
    return nil
}

struct ContinueWatchingIntent: AppIntent {
    static let title: LocalizedStringResource = "Continue Watching"
    static let description = IntentDescription("Plays the latest movie or episode in Continue Watching.")
    static let openAppWhenRun = true

    @MainActor
    func perform() async throws -> some IntentResult {
        await appServices()?.coordinator.pendingResume = true
        return .result()
    }
}

struct OpenMyListIntent: AppIntent {
    static let title: LocalizedStringResource = "Open My List"
    static let description = IntentDescription("Opens the movies and shows on My List.")
    static let openAppWhenRun = true

    @MainActor
    func perform() async throws -> some IntentResult {
        await appServices()?.coordinator.pendingRoute = .myList
        return .result()
    }
}

struct SearchStrataIntent: AppIntent {
    static let title: LocalizedStringResource = "Search Strata"
    static let description = IntentDescription("Searches for a movie or show.")
    static let openAppWhenRun = true

    @Parameter(title: "Search For", requestValueDialog: "What do you want to watch?")
    var query: String

    @MainActor
    func perform() async throws -> some IntentResult {
        await appServices()?.coordinator.pendingSearch = query
        return .result()
    }
}

/// A movie or show, as Spotlight and Shortcuts know it.
struct TitleEntity: AppEntity {
    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Movie or Show"
    static let defaultQuery = TitleEntityQuery()

    /// The title's ref ("tmdb:movie:603").
    var id: String
    var name: String
    var subtitle: String?
    var imageURL: URL?

    var displayRepresentation: DisplayRepresentation {
        DisplayRepresentation(title: "\(name)", subtitle: subtitle.map { "\($0)" }, image: imageURL.map { .init(url: $0) })
    }

    init(card: TitleCard) {
        self.init(id: card.ref.description, name: card.title, year: card.year, imageURL: card.posterUrl)
    }

    init(id: String, name: String, year: Int?, imageURL: URL?) {
        self.id = id
        self.name = name
        subtitle = year.map(String.init)
        self.imageURL = imageURL
    }

    /// Asks the signed-in profile's server for a title by its ref: for one saved in a
    /// Shortcut or Spotlight that isn't in this launch's index (yet, or any more).
    @MainActor
    static func resolve(_ id: String, with client: StrataClient) async -> TitleEntity? {
        guard let ref = TitleRef(string: id) else { return nil }
        switch ref.type {
        case .movie:
            guard let m = try? await client.movie(ref, .fresh) else { return nil }
            return TitleEntity(id: id, name: m.title, year: m.year, imageURL: m.posterUrl)
        case .show:
            guard let s = try? await client.show(ref, .fresh) else { return nil }
            return TitleEntity(id: id, name: s.title, year: s.year, imageURL: s.posterUrl)
        }
    }
}

#if os(iOS)
extension TitleEntity: IndexedEntity {}
#endif

struct TitleEntityQuery: EntityStringQuery {
    /// What Spotlight was last given, so an item it hands back is known by name; anything
    /// else (a title saved in a Shortcut, or asked for on a cold launch before the index is
    /// rebuilt) from the signed-in profile's server.
    @MainActor
    func entities(for identifiers: [String]) async throws -> [TitleEntity] {
        let known = SpotlightIndex.known
        var found: [String: TitleEntity] = [:]
        var missing: [String] = []
        for id in identifiers {
            if let entity = known[id] { found[id] = entity } else { missing.append(id) }
        }
        if !missing.isEmpty, let client = await appServices()?.store.client {
            for id in missing.prefix(20) {
                if let entity = await TitleEntity.resolve(id, with: client) { found[id] = entity }
            }
        }
        return identifiers.compactMap { found[$0] }
    }

    @MainActor
    func entities(matching string: String) async throws -> [TitleEntity] {
        guard let client = await appServices()?.store.client else { return [] }
        return try await client.search(string).prefix(10).map(TitleEntity.init(card:))
    }

    @MainActor
    func suggestedEntities() async throws -> [TitleEntity] {
        Array(SpotlightIndex.known.values)
    }
}

/// Opens a title's page: what Spotlight does with a title it shows, and a Shortcuts action.
struct OpenTitleIntent: OpenIntent {
    static let title: LocalizedStringResource = "Open Title"
    static let description = IntentDescription("Opens a movie's or show's page.")

    @Parameter(title: "Title")
    var target: TitleEntity

    @MainActor
    func perform() async throws -> some IntentResult {
        if let ref = TitleRef(string: target.id) { await appServices()?.coordinator.pendingRoute = .title(ref) }
        return .result()
    }
}

struct StrataShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(intent: ContinueWatchingIntent(), phrases: [
            "Continue watching in \(.applicationName)",
            "Resume \(.applicationName)",
            "Play my show in \(.applicationName)",
        ], shortTitle: "Continue Watching", systemImageName: "play.circle")
        AppShortcut(intent: OpenMyListIntent(), phrases: [
            "Open My List in \(.applicationName)",
            "Show my list in \(.applicationName)",
        ], shortTitle: "My List", systemImageName: "bookmark")
        AppShortcut(intent: SearchStrataIntent(), phrases: [
            "Search \(.applicationName)",
            "Find something to watch in \(.applicationName)",
        ], shortTitle: "Search", systemImageName: "magnifyingglass")
    }
}

/// Puts the signed-in profile's Continue Watching and My List in Spotlight (iPhone and iPad),
/// replacing what the profile before it had there, so a shared device doesn't show
/// someone else's titles.
@MainActor
enum SpotlightIndex {
    private(set) static var known: [String: TitleEntity] = [:]
    /// Bumped by every refresh and clear: work a newer one has replaced (a profile switch
    /// cancels the last refresh, but its requests may still answer) stops before it touches
    /// `known` or the index.
    private static var generation = 0

    static func refresh(_ services: AppServices) async {
        generation += 1
        let mine = generation
        guard let owner = services.store.activeID, let client = services.store.client else {
            await clear()
            return
        }
        /// Still the newest refresh, for the same profile, and not cancelled.
        func current() -> Bool { !Task.isCancelled && mine == generation && services.store.activeID == owner }
        async let shelves = try? client.homeProfile()
        async let listed = try? client.watchlist()
        let (homeShelves, listedCards) = (await shelves, await listed)
        guard current() else { return }
        let continuing = (homeShelves ?? []).filter { $0.kind == .continue }.flatMap(\.items)
        var seen = Set<String>()
        let entities = (continuing + (listedCards ?? []))
            .filter { seen.insert($0.ref.description).inserted }
            .prefix(100)
            .map(TitleEntity.init(card:))
        known = Dictionary(entities.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        #if os(iOS)
        let index = CSSearchableIndex.default()
        try? await index.deleteAppEntities(ofType: TitleEntity.self)
        guard current() else { return } // a newer refresh (or clear) does the indexing now
        try? await index.indexAppEntities(Array(entities))
        #endif
    }

    static func clear() async {
        generation += 1
        known = [:]
        #if os(iOS)
        try? await CSSearchableIndex.default().deleteAppEntities(ofType: TitleEntity.self)
        #endif
    }
}
