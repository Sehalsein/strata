import Foundation

/// What someone thought of a title: thumbs down, up, or love. The server's "For you" leans on it.
public enum UserRating: String, Codable, Sendable, Hashable, CaseIterable {
    case down, up, love
}

/// A movie or episode in someone's watch history: its card (with `episode` for an episode,
/// and how far in), whether it was finished, and when it was last played.
public struct HistoryEntry: Decodable, Sendable, Hashable, Identifiable {
    public var card: TitleCard
    public var completed: Bool
    /// When it was last played (ISO 8601, as the server sends it).
    public var watchedAtText: String?

    public var id: String {
        guard let e = card.episode else { return card.id }
        return "\(card.id)/\(e.season)/\(e.episode)"
    }

    public var watchedAt: Date? { watchedAtText.flatMap(Self.parseDate) }

    public init(card: TitleCard, completed: Bool, watchedAt: String? = nil) {
        self.card = card
        self.completed = completed
        self.watchedAtText = watchedAt
    }

    enum CodingKeys: String, CodingKey { case completed, watchedAt }

    public init(from decoder: Decoder) throws {
        card = try TitleCard(from: decoder)
        let c = try decoder.container(keyedBy: CodingKeys.self)
        completed = try c.decodeIfPresent(Bool.self, forKey: .completed) ?? false
        watchedAtText = try c.decodeIfPresent(String.self, forKey: .watchedAt)
    }

    static func parseDate(_ text: String) -> Date? {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let d = f.date(from: text) { return d }
        f.formatOptions = [.withInternetDateTime]
        return f.date(from: text)
    }
}

/// One page of history; `next` is what to ask for the page after (nil: that was the last).
public struct HistoryPage: Decodable, Sendable, Hashable {
    public var items: [HistoryEntry]
    public var next: Int?

    public init(items: [HistoryEntry], next: Int? = nil) {
        self.items = items
        self.next = next
    }

    enum CodingKeys: String, CodingKey { case items, next }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        // An entry that doesn't decode (a kind of title this app doesn't know) is left out.
        var list = try c.nestedUnkeyedContainer(forKey: .items)
        items = list.decodeLossy(HistoryEntry.self)
        next = try c.decodeIfPresent(Int.self, forKey: .next)
    }
}

/// Someone's watching in numbers. A rewatch counts once, in the month it was last played.
public struct WatchStats: Decodable, Sendable, Hashable {
    public struct Totals: Decodable, Sendable, Hashable {
        public var minutes: Int
        public var movies: Int
        public var episodes: Int
        public var shows: Int
        /// Only on `thisYear`.
        public var year: Int?
    }

    public struct Month: Decodable, Sendable, Hashable, Identifiable {
        /// "2026-11".
        public var month: String
        public var minutes: Int
        public var id: String { month }
    }

    public struct TopShow: Decodable, Sendable, Hashable, Identifiable {
        public var card: TitleCard
        public var minutes: Int
        public var episodes: Int
        public var id: String { card.id }

        enum CodingKeys: String, CodingKey { case minutes, episodes }

        public init(from decoder: Decoder) throws {
            card = try TitleCard(from: decoder)
            let c = try decoder.container(keyedBy: CodingKeys.self)
            minutes = try c.decodeIfPresent(Int.self, forKey: .minutes) ?? 0
            episodes = try c.decodeIfPresent(Int.self, forKey: .episodes) ?? 0
        }
    }

    public struct Genre: Decodable, Sendable, Hashable, Identifiable {
        public var name: String
        public var minutes: Int
        public var id: String { name }
    }

    public var allTime: Totals
    public var thisYear: Totals
    public var byMonth: [Month]
    public var topShows: [TopShow]
    public var topGenres: [Genre]

    enum CodingKeys: String, CodingKey { case allTime, thisYear, byMonth, topShows, topGenres }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        allTime = try c.decode(Totals.self, forKey: .allTime)
        thisYear = try c.decode(Totals.self, forKey: .thisYear)
        byMonth = try c.decodeIfPresent([Month].self, forKey: .byMonth) ?? []
        var shows = try c.nestedUnkeyedContainer(forKey: .topShows)
        topShows = shows.decodeLossy(TopShow.self)
        topGenres = try c.decodeIfPresent([Genre].self, forKey: .topGenres) ?? []
    }
}
