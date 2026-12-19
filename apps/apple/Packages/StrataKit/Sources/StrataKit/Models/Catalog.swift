import Foundation

// MARK: - Cards & shelves

/// An episode reference on a continue-watching / next-up card.
public struct EpisodeRef: Codable, Sendable, Hashable {
    /// The server's id for the episode.
    public var id: String?
    public var season: Int
    public var episode: Int
    public var name: String
    public var stillUrl: URL?

    public init(id: String? = nil, season: Int, episode: Int, name: String, stillUrl: URL? = nil) {
        self.id = id
        self.season = season
        self.episode = episode
        self.name = name
        self.stillUrl = stillUrl
    }

    public var code: String { Formatting.episodeCode(season: season, episode: episode) }
}

/// A title on home/browse/search. Continue-watching cards also carry `episode`
/// (for shows) plus `positionMs`/`durationMs`.
public struct TitleCard: Codable, Sendable, Hashable, Identifiable {
    public var type: TitleType
    private var refId: String
    public var title: String
    public var year: Int?
    public var overview: String?
    public var posterUrl: URL?
    public var backdropUrl: URL?
    public var rating: Double?
    public var available: [Provider]
    public var episode: EpisodeRef?
    public var positionMs: Int?
    public var durationMs: Int?
    /// On a person's page: the character they played or their job ("Director").
    public var role: String? = nil
    /// In the Home hero: why it's featured ("Recently Added", "Trending Anime").
    public var eyebrow: String? = nil
    /// A short label from the server, shown as is ("Episode 12", "TV · 24 episodes").
    public var badge: String? = nil
    /// On hero cards: the title's logo, shown in place of its name. Absent from older
    /// servers and for titles without one.
    public var logoUrl: URL? = nil

    enum CodingKeys: String, CodingKey {
        case type, title, year, overview, posterUrl, backdropUrl, rating, available, episode, positionMs, durationMs, role, eyebrow, badge, logoUrl
        case refId = "ref"
    }

    public init(ref: TitleRef, title: String, year: Int? = nil, overview: String? = nil,
                posterUrl: URL? = nil, backdropUrl: URL? = nil, rating: Double? = nil, available: [Provider] = [],
                episode: EpisodeRef? = nil, positionMs: Int? = nil, durationMs: Int? = nil) {
        self.type = ref.type
        self.refId = ref.id
        self.title = title
        self.year = year
        self.overview = overview
        self.posterUrl = posterUrl
        self.backdropUrl = backdropUrl
        self.rating = rating
        self.available = available
        self.episode = episode
        self.positionMs = positionMs
        self.durationMs = durationMs
    }

    /// Which title: the server's id for it.
    public var ref: TitleRef { TitleRef(id: refId, type: type) }

    /// Unique across sources and types. Continue-watching cards for different episodes
    /// of one show stay distinct.
    public var id: String {
        if let episode { return "\(ref)-s\(episode.season)e\(episode.episode)" }
        return ref.description
    }

    public var yearText: String? { year.map(String.init) }
    public var ratingText: String? { Formatting.rating(rating) }
    public var isAvailable: Bool { !available.isEmpty }
    public var availabilityLabel: String? { available.isEmpty ? nil : available.label }
    /// 0...1 for continue-watching cards; nil otherwise or when nothing was watched yet.
    public var progressFraction: Double? {
        guard let positionMs, let durationMs, positionMs > 0, durationMs > 0 else { return nil }
        return Formatting.fraction(positionMs, durationMs)
    }
    public var remainingText: String? {
        guard let positionMs, let durationMs, durationMs > 0 else { return nil }
        return Formatting.remaining(ms: durationMs - positionMs)
    }

    /// What tapping Play on this card should start: the card's episode, or the movie.
    /// Nil for a show card without an episode (open the detail page instead).
    public var playbackTarget: PlaybackTarget? {
        switch type {
        case .movie: return .movie(ref)
        case .show: return episode.map { .episode(show: ref, season: $0.season, episode: $0.episode, id: $0.id) }
        }
    }
}

extension TitleCard: ListItem {}

public struct Shelf: Codable, Sendable, Hashable, Identifiable {
    public enum Kind: String, Codable, Sendable, Hashable {
        /// Continue Watching / Next Up: cards carry progress and episodes.
        case `continue`
        case titles
    }

    /// How the server wants a shelf laid out; `nil` (or one this app doesn't know) is a rail.
    public enum Style: String, Sendable, Hashable {
        /// A carousel of large artwork, each title with its buttons, at the top of the page.
        case hero
    }

    /// The server's key for the rail ("movie:trending", "me:continueWatching"): what
    /// `StrataClient.rail(_:)` opens in full.
    public var id: String
    public var title: String
    public var kind: Kind
    /// Titles this app can't use are left out.
    @LossyList public var items: [TitleCard]
    /// The server's word for the layout, kept as sent so unknown ones still decode.
    public var styleName: String?
    public var style: Style? { styleName.flatMap(Style.init(rawValue:)) }

    enum CodingKeys: String, CodingKey {
        case title, kind, items
        case id = "key"
        case styleName = "style"
    }

    /// The keys of the rails Home treats in its own way.
    public enum Key {
        public static let featured = "home:featured"
        public static let continueWatching = "me:continueWatching"
        public static let upNext = "me:upNext"
        public static let watchlist = "me:watchlist"
        public static let trendingMovies = "movie:trending"
        public static let trendingShows = "show:trending"
        public static let trendingAnime = "anime:trending"
    }

    /// The carousel at the top of a page.
    public var isHero: Bool { style == .hero || id == Key.featured }

    /// This person's own (Continue Watching, My List, their picks): it changes as they watch.
    public var isPersonal: Bool { id.hasPrefix("me:") }

    public init(id: String, title: String, kind: Kind, items: [TitleCard], style: Style? = nil) {
        self.id = id
        self.title = title
        self.kind = kind
        self.items = items
        self.styleName = style?.rawValue
    }
}

extension Shelf: ListItem {}

/// What a page of the server's catalogue is about: the Movies, Shows and Anime tabs.
public enum BrowseType: String, Codable, Sendable, Hashable, CaseIterable {
    case movie, show, anime

    public init(_ type: TitleType) { self = type == .movie ? .movie : .show }
}

/// `GET /api/v2/genres?type=`: a genre ("Comedy"), for filtering a tab.
public struct Genre: Codable, Sendable, Hashable, Identifiable {
    /// The server's id for it.
    public var id: String
    public var name: String
    public init(id: String, name: String) {
        self.id = id
        self.name = name
    }
}

/// `GET /api/v2/people/:id`: a cast or crew member and their movies and shows.
public struct PersonDetail: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var name: String
    public var biography: String?
    public var birthday: String?
    public var deathday: String?
    public var placeOfBirth: String?
    public var knownFor: String?
    public var profileUrl: URL?
    @LossyList public var movies: [TitleCard]
    @LossyList public var shows: [TitleCard]

    /// "Born March 3, 1972 in Toronto" / "1940 – 2016".
    public var lifeText: String? {
        let born = Formatting.date(birthday)?.formatted(date: .long, time: .omitted)
        if let died = Formatting.date(deathday) {
            let years = [Formatting.date(birthday), died].compactMap { $0 }.map { String(Calendar.current.component(.year, from: $0)) }
            return years.joined(separator: " – ")
        }
        guard let born else { return placeOfBirth.map { String(localized: "Born in \($0)", bundle: .module) } }
        return placeOfBirth.map { String(localized: "Born \(born) in \($0)", bundle: .module) } ?? String(localized: "Born \(born)", bundle: .module)
    }
}

// MARK: - Detail pieces

public struct CastMember: Codable, Sendable, Hashable, Identifiable {
    /// The server's id for their page; nil for someone it has no page for yet.
    public var personId: String?
    public var name: String
    public var character: String?
    public var profileUrl: URL?

    public var id: String { personId ?? "name:\(name)" }

    enum CodingKeys: String, CodingKey {
        case name, character, profileUrl
        case personId = "id"
    }
}

public struct Trailer: Codable, Sendable, Hashable {
    /// Always "youtube" today.
    public var site: String
    public var key: String
    public var name: String

    public var youtubeURL: URL? { site == "youtube" ? URL(string: "https://www.youtube.com/watch?v=\(key)") : nil }
}

/// AniList details for an anime title. Absent for everything else.
public struct AnimeInfo: Codable, Sendable, Hashable {
    public var anilistId: Int
    public var romaji: String?
    public var native: String?
    public var studios: [String]
    /// 0–100.
    public var score: Int?
    public var nextEpisode: NextEpisode?

    public struct NextEpisode: Codable, Sendable, Hashable {
        public var episode: Int
        /// Milliseconds since 1970.
        public var airsAt: Double
        public var date: Date { Date(timeIntervalSince1970: airsAt / 1000) }
    }

    /// "葬送のフリーレン (Sousou no Frieren)".
    public var originalTitle: String? {
        switch (native, romaji) {
        case let (n?, r?) where n != r: "\(n) (\(r))"
        case let (n?, _): n
        case let (_, r?): r
        default: nil
        }
    }

    public var scoreText: String? { score.map { "\($0)%" } }

    public var nextEpisodeText: String? {
        nextEpisode.map { String(localized: "Episode \($0.episode) · \($0.date.formatted(.dateTime.weekday(.abbreviated).month(.abbreviated).day()))", bundle: .module) }
    }
}

/// A trailer or extra (YouTube), for the "Trailers & Extras" rail.
public struct TitleVideo: Codable, Sendable, Hashable, Identifiable {
    public var key: String
    public var name: String
    /// "Trailer", "Teaser", "Clip", "Featurette" or "Behind the Scenes".
    public var type: String
    public var url: URL
    public var thumbnailUrl: URL?
    public var id: String { key }

    /// Built here from the video id rather than trusting the server's `url`, so a link
    /// in the catalog can only ever open YouTube.
    public var watchURL: URL? {
        var parts = URLComponents(string: "https://www.youtube.com/watch")
        parts?.queryItems = [URLQueryItem(name: "v", value: key)]
        return parts?.url
    }

    /// The thumbnail, only from YouTube's image host.
    public var safeThumbnailURL: URL? {
        guard let thumbnailUrl, thumbnailUrl.scheme == "https", thumbnailUrl.host() == "i.ytimg.com" else { return nil }
        return thumbnailUrl
    }
}

public struct CollectionRef: Codable, Sendable, Hashable {
    public var id: String?
    public var name: String
}

// MARK: - Movie

/// IMDb and Rotten Tomatoes scores, when the server has an OMDb key.
public struct ExternalRatings: Codable, Sendable, Hashable {
    /// IMDb user rating, 0–10.
    public var imdb: Double?
    /// Rotten Tomatoes Tomatometer, 0–100.
    public var rottenTomatoes: Int?

    public init(imdb: Double? = nil, rottenTomatoes: Int? = nil) {
        self.imdb = imdb
        self.rottenTomatoes = rottenTomatoes
    }
}

/// A title's page, whichever kind it is.
public enum TitlePage: Sendable {
    case movie(MovieDetail)
    case show(ShowDetail)
}

public struct MovieDetail: Codable, Sendable, Hashable, Identifiable {
    public var type: TitleType
    private var refId: String
    public var imdbId: String?
    public var title: String
    public var tagline: String?
    public var overview: String
    public var year: Int?
    public var releaseDate: String?
    public var runtimeMinutes: Int?
    public var genres: [String]
    public var rating: Double?
    /// Absent from servers without an OMDb key.
    public var ratings: ExternalRatings?
    public var certification: String?
    public var posterUrl: URL?
    public var backdropUrl: URL?
    /// The title's logo for the page's hero; absent for titles without one.
    public var logoUrl: URL?
    public var cast: [CastMember]
    public var directors: [String]
    /// Who made it, with photos, the job as `character` ("Director, Writer").
    public var crew: [CastMember]?
    /// ISO 639-1 codes ("en").
    public var originalLanguage: String?
    public var spokenLanguages: [String]?
    /// ISO 3166-1 codes ("US") of where it was made.
    public var regions: [String]?
    public var trailer: Trailer?
    public var videos: [TitleVideo]?
    /// AniList details when this is anime.
    public var anime: AnimeInfo?
    public var collection: CollectionRef?
    /// Other seasons and films of an anime (sequels, prequels).
    @LossyList public var related: [TitleCard]
    @LossyList public var recommendations: [TitleCard]
    public var available: [Provider]
    /// The library files that can play it.
    public var sources: [Candidate]
    public var progress: WatchProgress?
    public var inWatchlist: Bool
    /// This person's thumbs down, up or love; nil for none.
    public var myRating: UserRating?
    /// "Remind me" when it comes out: only for a film with a release still to come.
    public var remind: Reminder?

    enum CodingKeys: String, CodingKey {
        case type, imdbId, title, tagline, overview, year, releaseDate, runtimeMinutes, genres, rating, ratings, certification
        case posterUrl, backdropUrl, logoUrl, cast, directors, trailer, videos, anime, collection, related, recommendations, available, sources
        case crew, originalLanguage, spokenLanguages, regions
        case progress, inWatchlist, myRating, remind
        case refId = "ref"
    }

    public var ref: TitleRef { TitleRef(id: refId, type: .movie) }
    public var id: String { ref.description }
    public var target: PlaybackTarget { .movie(ref) }
    public var yearText: String? { year.map(String.init) }
    public var runtimeText: String? { Formatting.runtime(minutes: runtimeMinutes) }
    public var ratingText: String? { Formatting.rating(rating) }
    public var isAvailable: Bool { !available.isEmpty }
    public var availabilityLabel: String? { available.isEmpty ? nil : available.label }
    public var releaseDateValue: Date? { Formatting.date(releaseDate) }
    /// Resume position when there's meaningful progress.
    public var resumeMs: Int? { progress.flatMap { $0.isResumable ? $0.positionMs : nil } }
}

/// What's still to come for a title, as the server words it, and whether this person asked
/// to be reminded. The calendar then lists it and the app notifies on the day. A reminder
/// that's on comes without a date once there's nothing dated to come, so it can be turned off.
public struct Reminder: Codable, Sendable, Hashable {
    public var on: Bool
    /// YYYY-MM-DD; nil when nothing dated is to come.
    public var date: String?
    /// The exact time, when known.
    public var airsAt: String?
    /// "In cinemas", "Season 2 premieres"; nil with no date.
    public var label: String?

    public init(on: Bool, date: String? = nil, airsAt: String? = nil, label: String? = nil) {
        self.on = on; self.date = date; self.airsAt = airsAt; self.label = label
    }

    /// "In cinemas · Mar 1, 2027"; nil when nothing dated is to come.
    public var text: String? {
        guard let label else { return nil }
        let when = airsAt.flatMap { try? Date($0, strategy: .iso8601) } ?? Formatting.date(date)
        guard let when else { return label }
        return "\(label) · \(when.formatted(.dateTime.month(.abbreviated).day().year()))"
    }
}

// MARK: - Show

public struct SeasonSummary: Codable, Sendable, Hashable, Identifiable {
    public var season: Int
    public var name: String
    public var episodeCount: Int
    public var airDate: String?
    public var posterUrl: URL?
    public var availableEpisodes: Int

    public var id: Int { season }
    public var isSpecials: Bool { season == 0 }
    public var isAvailable: Bool { availableEpisodes > 0 }
}

/// Where the show's Play button goes: an in-progress episode, else the next unwatched one.
public struct UpNext: Codable, Sendable, Hashable {
    /// The server's id for the episode, when it knows it.
    public var id: String?
    public var season: Int
    public var episode: Int
    public var positionMs: Int
    /// In the server's library, so Play can play it. Not said: treated as not.
    public var available: Bool?

    public var code: String { Formatting.episodeCode(season: season, episode: episode) }
    public var isAvailable: Bool { available ?? false }
    public var isResume: Bool { positionMs > 0 }
}

public struct ShowDetail: Codable, Sendable, Hashable, Identifiable {
    public var type: TitleType
    private var refId: String
    public var imdbId: String?
    public var title: String
    public var tagline: String?
    public var overview: String
    public var year: Int?
    public var firstAirDate: String?
    public var lastAirDate: String?
    public var status: String?
    public var genres: [String]
    public var rating: Double?
    /// Absent from servers without an OMDb key.
    public var ratings: ExternalRatings?
    public var certification: String?
    public var posterUrl: URL?
    public var backdropUrl: URL?
    /// The title's logo for the page's hero; absent for titles without one.
    public var logoUrl: URL?
    public var cast: [CastMember]
    /// Who made it, with photos, the job as `character` ("Director, Writer").
    public var crew: [CastMember]?
    /// ISO 639-1 codes ("en").
    public var originalLanguage: String?
    public var spokenLanguages: [String]?
    /// ISO 3166-1 codes ("US") of where it was made.
    public var regions: [String]?
    public var trailer: Trailer?
    public var videos: [TitleVideo]?
    /// AniList details when this is anime.
    public var anime: AnimeInfo?
    public var seasons: [SeasonSummary]
    /// An anime's other seasons (sequels, prequels).
    @LossyList public var related: [TitleCard]
    @LossyList public var recommendations: [TitleCard]
    public var available: [Provider]
    public var upNext: UpNext?
    public var inWatchlist: Bool
    /// This person's thumbs down, up or love; nil for none.
    public var myRating: UserRating?
    /// "Remind me" of its next episode or premiere, when one is dated.
    public var remind: Reminder?

    enum CodingKeys: String, CodingKey {
        case type, imdbId, title, tagline, overview, year, firstAirDate, lastAirDate, status, genres, rating, ratings
        case certification, posterUrl, backdropUrl, logoUrl, cast, trailer, videos, anime, seasons, related, recommendations, available
        case crew, originalLanguage, spokenLanguages, regions
        case upNext, inWatchlist, myRating, remind
        case refId = "ref"
    }

    public var ref: TitleRef { TitleRef(id: refId, type: .show) }
    public var id: String { ref.description }
    public var yearText: String? { year.map(String.init) }
    /// "2019–2023", "2020–" for running shows, or just the first year.
    public var yearRangeText: String? {
        guard let start = year else { return nil }
        let end = lastAirDate.flatMap { $0.count >= 4 ? Int($0.prefix(4)) : nil }
        let running = status == "Returning Series" || status == "In Production"
        if running { return "\(start)–" }
        if let end, end != start { return "\(start)–\(end)" }
        return String(start)
    }
    public var ratingText: String? { Formatting.rating(rating) }
    public var isAvailable: Bool { !available.isEmpty }
    public var availabilityLabel: String? { available.isEmpty ? nil : available.label }
    /// Regular seasons first (specials last), as most UIs want them.
    public var orderedSeasons: [SeasonSummary] {
        seasons.filter { !$0.isSpecials } + seasons.filter(\.isSpecials)
    }
    /// The season its page opens on: Up Next's, else the first.
    public var openingSeason: Int? { upNext?.season ?? orderedSeasons.first?.season }
    public var upNextTarget: PlaybackTarget? {
        upNext.map { .episode(show: ref, season: $0.season, episode: $0.episode, id: $0.id) }
    }
}

// MARK: - Season

public struct EpisodeItem: Codable, Sendable, Hashable, Identifiable {
    /// The server's id for the episode.
    public var episodeId: String?
    public var season: Int
    public var episode: Int
    public var name: String
    public var overview: String
    public var airDate: String?
    public var runtimeMinutes: Int?
    public var stillUrl: URL?
    public var rating: Double?
    /// The episode's IMDb rating; absent without an OMDb key.
    public var imdbRating: Double?
    public var available: [Provider]
    public var progress: WatchProgress?

    enum CodingKeys: String, CodingKey {
        case season, episode, name, overview, airDate, runtimeMinutes, stillUrl, rating, imdbRating, available, progress
        case episodeId = "id"
    }

    public var id: String { "s\(season)e\(episode)" }
    public var code: String { Formatting.episodeCode(season: season, episode: episode) }
    public var runtimeText: String? { Formatting.runtime(minutes: runtimeMinutes) }
    public var isAvailable: Bool { !available.isEmpty }
    public var isWatched: Bool { progress?.completed ?? false }
    public var progressFraction: Double? {
        guard let p = progress, !p.completed, p.positionMs > 0 else { return nil }
        return p.fraction
    }
    public var airDateValue: Date? { Formatting.date(airDate) }
    /// Not aired yet (air date in the future).
    public var isUpcoming: Bool { airDateValue.map { $0 > Date() } ?? false }
    public func target(show: TitleRef) -> PlaybackTarget { .episode(show: show, season: season, episode: episode, id: episodeId) }
}

public struct SeasonDetail: Codable, Sendable, Hashable, Identifiable {
    public var season: Int
    public var name: String
    public var overview: String
    public var airDate: String?
    public var posterUrl: URL?
    public var episodes: [EpisodeItem]

    public var id: Int { season }
}

/// `GET /api/v2/calendar`: something on the calendar, worded by the server: an episode of a show the person follows,
/// or a release of a film on their list ("In cinemas", "Out to stream or rent"). The app shows
/// it as sent and notifies with the server's `alert`.
public struct CalendarEntry: Codable, Sendable, Hashable, Identifiable {
    public struct Play: Codable, Sendable, Hashable {
        public var season: Int
        public var episode: Int
    }

    public struct Alert: Codable, Sendable, Hashable {
        public var title: String
        public var body: String
        /// Show it once, straight away (it's ready to play now), rather than at `date`.
        public var now: Bool?
    }

    public var id: String
    public var kind: String
    /// The film, or the episode's show (a film's entry is `kind` "movie").
    public var ref: TitleRef
    public var title: String
    public var posterUrl: URL?
    public var backdropUrl: URL?
    /// What it is, in the server's words: "S2 E5 · The One Where…", "In cinemas".
    public var label: String
    /// `YYYY-MM-DD`, and the exact time when known (ISO).
    public var date: String
    public var airsAt: String?
    /// Out, and Strata can play it now.
    public var ready: Bool
    public var play: Play?
    public var alert: Alert?

    public init(id: String, kind: String, ref: TitleRef, title: String, posterUrl: URL? = nil, backdropUrl: URL? = nil, label: String, date: String, airsAt: String? = nil, ready: Bool, play: Play? = nil, alert: Alert? = nil) {
        self.id = id
        self.kind = kind
        self.ref = ref
        self.title = title
        self.posterUrl = posterUrl
        self.backdropUrl = backdropUrl
        self.label = label
        self.date = date
        self.airsAt = airsAt
        self.ready = ready
        self.play = play
        self.alert = alert
    }

    enum CodingKeys: String, CodingKey {
        case id, kind, ref, title, posterUrl, backdropUrl, label, date, airsAt, ready, play, alert
    }

    /// `ref` is the server's id for the title: its type comes from `kind`.
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        kind = try c.decode(String.self, forKey: .kind)
        ref = TitleRef(id: try c.decode(String.self, forKey: .ref), type: kind == "movie" ? .movie : .show)
        title = try c.decode(String.self, forKey: .title)
        posterUrl = try c.decodeIfPresent(URL.self, forKey: .posterUrl)
        backdropUrl = try c.decodeIfPresent(URL.self, forKey: .backdropUrl)
        label = try c.decode(String.self, forKey: .label)
        date = try c.decode(String.self, forKey: .date)
        airsAt = try c.decodeIfPresent(String.self, forKey: .airsAt)
        ready = try c.decode(Bool.self, forKey: .ready)
        play = try c.decodeIfPresent(Play.self, forKey: .play)
        alert = try c.decodeIfPresent(Alert.self, forKey: .alert)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(kind, forKey: .kind)
        try c.encode(ref.id, forKey: .ref)
        try c.encode(title, forKey: .title)
        try c.encodeIfPresent(posterUrl, forKey: .posterUrl)
        try c.encodeIfPresent(backdropUrl, forKey: .backdropUrl)
        try c.encode(label, forKey: .label)
        try c.encode(date, forKey: .date)
        try c.encodeIfPresent(airsAt, forKey: .airsAt)
        try c.encode(ready, forKey: .ready)
        try c.encodeIfPresent(play, forKey: .play)
        try c.encodeIfPresent(alert, forKey: .alert)
    }

    /// When it is: the exact time, or the start of its day here.
    public var when: Date {
        if let airsAt, let time = CalendarDates.instant(airsAt) { return time }
        return CalendarDates.day(date) ?? .distantPast
    }

    /// Whether `when` is a time of day, not just the day.
    public var hasTime: Bool { airsAt.flatMap(CalendarDates.instant) != nil }
}

extension CalendarEntry: ListItem {}

enum CalendarDates {
    static func instant(_ s: String) -> Date? {
        let withFraction = ISO8601DateFormatter()
        withFraction.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return withFraction.date(from: s) ?? ISO8601DateFormatter().date(from: s)
    }

    /// A calendar day, not an instant: midnight here.
    static func day(_ s: String) -> Date? {
        let parts = s.split(separator: "-").compactMap { Int($0) }
        guard parts.count == 3 else { return nil }
        return Calendar.current.date(from: DateComponents(year: parts[0], month: parts[1], day: parts[2]))
    }
}
