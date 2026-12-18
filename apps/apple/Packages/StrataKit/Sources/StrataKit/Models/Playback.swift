import Foundation

// MARK: - Target

/// What to play / report progress for: a movie, or an episode of a show.
///
/// Kept on disk (downloads, progress waiting to be sent) as `{mediaType, ref, season?,
/// episode?}`, `ref` the server's id for the title (an old ref, "tmdb:show:1399", from
/// before catalogue ids); what was kept before refs, `{mediaType, tmdbId, ...}`, reads as TMDB's.
public struct PlaybackTarget: Codable, Sendable, Hashable {
    public var mediaType: MediaKind
    /// The movie, or the episode's show.
    public var title: TitleRef
    public var season: Int?
    public var episode: Int?

    public init(mediaType: MediaKind, title: TitleRef, season: Int? = nil, episode: Int? = nil) {
        self.mediaType = mediaType
        self.title = title
        self.season = season
        self.episode = episode
    }

    public static func movie(_ movie: TitleRef) -> PlaybackTarget {
        PlaybackTarget(mediaType: .movie, title: movie)
    }

    public static func episode(show: TitleRef, season: Int, episode: Int) -> PlaybackTarget {
        PlaybackTarget(mediaType: .episode, title: show, season: season, episode: episode)
    }

    /// The title this target belongs to (a movie, or the episode's show).
    public var titleType: TitleType { mediaType == .movie ? .movie : .show }

    /// The next episode of the same show.
    public func with(season: Int, episode: Int) -> PlaybackTarget {
        .episode(show: title, season: season, episode: episode)
    }

    /// By `ref`, the server's id for the title; a title an old server named by TMDB's id goes
    /// the way every server understands (`mediaType` and `tmdbId`).
    public var queryItems: [URLQueryItem] {
        var items: [URLQueryItem]
        if let tmdbId = title.tmdbId {
            items = [URLQueryItem(name: "mediaType", value: mediaType.rawValue), URLQueryItem(name: "tmdbId", value: String(tmdbId))]
        } else {
            items = [URLQueryItem(name: "ref", value: title.id)]
        }
        if let season { items.append(URLQueryItem(name: "season", value: String(season))) }
        if let episode { items.append(URLQueryItem(name: "episode", value: String(episode))) }
        return items
    }

    enum CodingKeys: String, CodingKey {
        case mediaType, ref, tmdbId, season, episode
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        mediaType = try c.decode(MediaKind.self, forKey: .mediaType)
        season = try c.decodeIfPresent(Int.self, forKey: .season)
        episode = try c.decodeIfPresent(Int.self, forKey: .episode)
        if let ref = try c.decodeIfPresent(String.self, forKey: .ref) {
            title = TitleRef(id: ref, type: mediaType == .movie ? .movie : .show)
        } else {
            title = .tmdb(mediaType == .movie ? .movie : .show, try c.decode(Int.self, forKey: .tmdbId))
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(mediaType, forKey: .mediaType)
        try c.encode(title.id, forKey: .ref)
        try c.encodeIfPresent(title.tmdbId, forKey: .tmdbId)
        try c.encodeIfPresent(season, forKey: .season)
        try c.encodeIfPresent(episode, forKey: .episode)
    }
}

// MARK: - Sources

/// Something the server can play a title from: a library file, or (when the server is set
/// up to find them) a release it found. The app shows the server's labels as they are.
public struct Candidate: Codable, Sendable, Hashable, Identifiable {
    /// How soon it plays: now (`ready`), shortly after the server fetches it (`instant`), or
    /// once the server has downloaded it (`download`). Unknown values read as `ready`.
    public enum Readiness: Sendable, Hashable {
        case ready, instant, download

        init(_ raw: String?) {
            switch raw {
            case "cached": self = .instant
            case "uncached": self = .download
            default: self = .ready
            }
        }
    }

    public struct AudioInfo: Codable, Sendable, Hashable {
        public var codec: String
        public var channels: Int
        public var language: String?

        public var channelLayout: String { Candidate.channelLayout(channels) }
    }

    public var id: String
    public var fileId: Int
    public var provider: Provider
    public var name: String
    public var size: Int
    /// Nominal height: 2160, 1080, 720…
    public var resolution: Int?
    /// remux | bluray | web | hdtv | dvd | cam
    public var source: String?
    public var videoCodec: String?
    /// dv | hdr10+ | hdr10 | hlg, or nil for SDR.
    public var hdr: String?
    public var audio: [AudioInfo]?
    public var durationMs: Int?
    public var probed: Bool
    /// "ready" | "cached" | "uncached", as the server sends it (see `readiness`).
    public var availability: String?
    /// The server's name for this source, where it's from ("Library", …) and a detail line.
    public var label: String?
    public var originLabel: String?
    public var detail: String?
    /// The filter options this source falls under (`SourceFilterGroup` option ids), as the
    /// server says: the app only matches them, it never works them out.
    public var filterTags: [String]?
    /// The copy you played last of this title, as the server remembers it for you (Choose
    /// Source marks it; Play goes back to it on every device). Older servers don't say.
    public var picked: Bool? = nil

    public var readiness: Readiness { Readiness(availability) }

    public var resolutionLabel: String? { Formatting.resolution(resolution) }
    public var sizeLabel: String? { Formatting.size(bytes: size) }
    public var hdrLabel: String? {
        switch hdr?.lowercased() {
        case nil, "": nil
        case "dv": "Dolby Vision"
        case "hdr10+": "HDR10+"
        case "hdr10": "HDR10"
        case "hlg": "HLG"
        case let other?: other.uppercased()
        }
    }
    public var codecLabel: String? {
        switch videoCodec?.lowercased() {
        case nil: nil
        case "hevc", "h265": "HEVC"
        case "h264", "avc": "H.264"
        case "av1": "AV1"
        case let other?: other.uppercased()
        }
    }
    public var sourceLabel: String? {
        switch source?.lowercased() {
        case nil: nil
        case "remux": "Remux"
        case "bluray": "Blu-ray"
        case "web": "WEB"
        case "hdtv": "HDTV"
        case "dvd": "DVD"
        case "cam": "CAM"
        case let other?: other
        }
    }
    /// Quality chips, e.g. ["4K", "Dolby Vision", "HEVC", "Remux"]. Size is shown as text
    /// where it helps choose (`sizeLabel`), not as a chip.
    public var specLabels: [String] {
        [resolutionLabel, hdrLabel, codecLabel, sourceLabel].compactMap { $0 }
    }
    public var displayName: String { label ?? name }

    static func channelLayout(_ channels: Int) -> String {
        switch channels {
        case 1: String(localized: "Mono", bundle: .module)
        case 2: String(localized: "Stereo", bundle: .module)
        case 6: "5.1"
        case 8: "7.1"
        default: "\(channels)ch"
        }
    }
}

/// A group of Choose Source's filters, as the server offers it ("Quality": 4K, 1080p…).
/// One option per group can be picked; a source shows when its `filterTags` include every
/// picked option.
public struct SourceFilterGroup: Codable, Sendable, Hashable, Identifiable {
    public struct Option: Codable, Sendable, Hashable, Identifiable {
        public var id: String
        public var label: String
        public var count: Int
    }

    public var id: String
    public var title: String
    public var options: [Option]

    public init(id: String, title: String, options: [Option]) {
        self.id = id
        self.title = title
        self.options = options
    }
}

/// `GET /api/sources`: the sources, best first, and the filters worth offering for them.
/// Older servers send no filters.
public struct SourceList: Codable, Sendable, Hashable {
    public var items: [Candidate]
    public var filters: [SourceFilterGroup]

    public init(items: [Candidate], filters: [SourceFilterGroup] = []) {
        self.items = items
        self.filters = filters
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        items = try c.decode([Candidate].self, forKey: .items)
        filters = (try? c.decodeIfPresent([SourceFilterGroup].self, forKey: .filters)) ?? []
    }

    /// The sources that match every picked option (by group id → option id).
    public func matching(_ picked: [String: String]) -> [Candidate] {
        let wanted = picked.values
        guard !wanted.isEmpty else { return items }
        return items.filter { c in wanted.allSatisfy { (c.filterTags ?? []).contains($0) } }
    }
}

// MARK: - Play

/// Device capabilities sent with `POST /api/play` (see server `capsSchema`).
public struct ClientCaps: Codable, Sendable, Hashable {
    public var containers: [String]
    public var videoCodecs: [String]
    public var audioCodecs: [String]
    public var maxHeight: Int
    public var hdr: [String]
    public var dvProfiles: [Int]
    /// The app plays files itself (AetherEngine reads MKV, DTS, TrueHD…), so the server
    /// hands over the file's link instead of streaming it.
    public var deviceRemux: Bool

    public init(containers: [String], videoCodecs: [String], audioCodecs: [String], maxHeight: Int, hdr: [String], dvProfiles: [Int], deviceRemux: Bool = false) {
        self.containers = containers
        self.videoCodecs = videoCodecs
        self.audioCodecs = audioCodecs
        self.maxHeight = maxHeight
        self.hdr = hdr
        self.dvProfiles = dvProfiles
        self.deviceRemux = deviceRemux
    }

}

public struct Chapter: Codable, Sendable, Hashable {
    public var startMs: Int
    public var title: String?

    public init(startMs: Int, title: String? = nil) {
        self.startMs = startMs
        self.title = title
    }

    /// Media time in seconds.
    public var start: TimeInterval { TimeInterval(startMs) / 1000 }
}

public struct AudioTrack: Codable, Sendable, Hashable, Identifiable {
    /// ffprobe stream index; send back as `audioStreamIndex`.
    public var index: Int
    public var codec: String
    public var channels: Int
    public var language: String?
    public var title: String?
    public var selected: Bool

    public var id: Int { index }
    /// "English · 5.1 · EAC3", falling back to the title or "Track n".
    public var displayTitle: String {
        let lang = language.flatMap(LanguageName.display)
        let head = title?.isEmpty == false ? title! : (lang ?? String(localized: "Track \(index)", bundle: .module))
        var parts = [head]
        if let lang, title?.isEmpty == false, !head.localizedCaseInsensitiveContains(lang) { parts.append(lang) }
        parts.append(Candidate.channelLayout(channels))
        parts.append(codec.uppercased())
        return parts.joined(separator: " · ")
    }
}

public struct SubtitleTrack: Codable, Sendable, Hashable, Identifiable {
    /// "s<stream>" (embedded) or "x<n>" (sidecar file).
    public var id: String
    public var codec: String
    public var language: String?
    public var title: String?
    public var forced: Bool
    public var isDefault: Bool
    public var external: Bool
    /// WebVTT URL (relative as sent by the server; `StrataClient` resolves it to absolute).
    /// Nil for bitmap formats (PGS/VobSub) the server can't convert, and for tracks the
    /// app reads from the stream itself (`embedded`).
    public var url: URL?
    /// Device mode: a text track inside the file, read as the file plays (false for a
    /// picture track inside the file).
    public var embedded: Bool?
    /// The track's stream index in the file (device mode).
    public var streamIndex: Int?
    /// The name to show, written by the server ("French · OpenSubtitles v3"). Older servers
    /// don't send one, so `displayTitle` falls back to naming it from its fields.
    public var label: String?

    public var isEmbedded: Bool { embedded == true && streamIndex != nil }
    public var isTextBased: Bool { url != nil || isEmbedded }
    /// Device mode: a picture track inside the file (PGS, VobSub), read and drawn as the file plays.
    public var isPicture: Bool { embedded == false && streamIndex != nil && !external && url == nil }
    /// The player can show it: text, or a picture read from the file.
    public var isShowable: Bool { isTextBased || isPicture }
    public var displayTitle: String {
        if let label, !label.isEmpty { return label }
        let lang = language.flatMap(LanguageName.display)
        var head = title?.isEmpty == false ? title! : (lang ?? String(localized: "Track \(id)", bundle: .module))
        if forced, !head.localizedCaseInsensitiveContains("forced") { head += String(localized: " (Forced)", bundle: .module) }
        return external ? String(localized: "\(head) · External", bundle: .module) : head
    }
}

public struct NextEpisode: Codable, Sendable, Hashable {
    public var season: Int
    public var episode: Int
    public var name: String
    public var stillUrl: URL?
    /// Can play right away (in the library, or discovery can find it).
    public var available: Bool

    public var code: String { Formatting.episodeCode(season: season, episode: episode) }
}

/// `POST /api/play` (200).
public struct PlayResponse: Codable, Sendable, Hashable {
    public enum Mode: String, Codable, Sendable, Hashable {
        case direct, device, remux, transcode

        /// The server streams HLS from the resume point (the timeline is offset).
        public var isHLS: Bool { self == .remux || self == .transcode }
        public var label: String {
            switch self {
            case .direct: String(localized: "Direct Play", bundle: .module)
            case .device: String(localized: "Direct Stream", bundle: .module)
            case .remux: String(localized: "Remux (HLS)", bundle: .module)
            case .transcode: String(localized: "Transcode (HLS)", bundle: .module)
            }
        }
    }

    /// Device mode: how the app repackages the file.
    public struct RemuxPlan: Codable, Sendable, Hashable {
        /// "copy", or "lossless" (DTS/TrueHD decoded to ALAC). Older servers may say
        /// "aac"/"eac3"; the app treats anything but "copy" as lossless.
        public var audio: String
        public var audioStreamIndex: Int?
        public var videoStreamIndex: Int?
        public var stripDolbyVision: Bool
    }

    public var sessionId: String
    public var mode: Mode
    /// Stream URL; relative as sent by the server, absolute after `StrataClient.play`.
    public var url: URL
    /// Device mode only.
    public var remux: RemuxPlan?
    /// Media time at which the stream's t=0 sits (HLS starts at the resume point).
    public var startOffsetMs: Int
    /// Direct play: where to seek after loading (stream time). 0 for HLS.
    public var seekToMs: Int
    public var durationMs: Int
    public var candidate: Candidate
    /// The server chose the copy you played before (no copy was named): if it won't play,
    /// the app has it forgotten. Older servers don't say.
    public var remembered: Bool? = nil
    public var audioTracks: [AudioTrack]
    public var subtitleTracks: [SubtitleTrack]
    /// The subtitle track to turn on as playback starts (the server decides); nil for none.
    public var selectedSubtitleId: String?
    public var chapters: [Chapter]
    public var reasons: [String]
    public var nextEpisode: NextEpisode?
    /// Intro, recap, credits and preview, where the server knows them (older servers don't
    /// send any). The player adds what the chapter names say: see `SkipPlan`.
    public var segments: [SkipSegment]? = nil

    public var duration: TimeInterval { TimeInterval(durationMs) / 1000 }
    public var startOffset: TimeInterval { TimeInterval(startOffsetMs) / 1000 }
    public var selectedAudio: AudioTrack? { audioTracks.first(where: \.selected) ?? audioTracks.first }
}

/// What `POST /api/play` answers while the server gets a source ready (HTTP 202). Shown as
/// sent; the request is repeated until it starts.
public struct PreparingStatus: Codable, Sendable, Hashable {
    public var title: String?
    public var message: String?
    /// 0...1
    public var progress: Double
    public var etaSeconds: Int?

    public init(title: String? = nil, message: String? = nil, progress: Double, etaSeconds: Int? = nil) {
        self.title = title
        self.message = message
        self.progress = progress
        self.etaSeconds = etaSeconds
    }

    public var percentText: String { "\(Int((min(1, max(0, progress)) * 100).rounded()))%" }
    public var etaText: String? {
        guard let etaSeconds, etaSeconds > 0 else { return nil }
        if etaSeconds < 60 { return String(localized: "\(etaSeconds)s left", bundle: .module) }
        return Formatting.remaining(ms: etaSeconds * 1000)
    }
}

/// What `POST /api/play` answers (HTTP 428) when the server has no media info for the
/// file it chose: the server can't read files itself, so the app reads the file's header
/// from `url`, sends what it found (`StrataClient.reportProbe`) and asks to play again.
public struct NeedsProbe: Codable, Sendable, Hashable {
    public var fileId: Int
    /// The file's TorBox link.
    public var url: URL

    public init(fileId: Int, url: URL) {
        self.fileId = fileId
        self.url = url
    }
}

/// The 428 body: `{ "needsProbe": { "fileId", "url" } }`.
struct NeedsProbeResponse: Codable, Sendable {
    var needsProbe: NeedsProbe
}

public enum PlayOutcome: Sendable, Hashable {
    case started(PlayResponse)
    case preparing(PreparingStatus)
    /// The server needs the file's media info first (see `NeedsProbe`).
    case needsProbe(fileId: Int, url: URL)
}

/// `POST /api/progress` response.
public typealias ProgressResult = WatchProgress

// MARK: - Language names

public enum LanguageName {
    /// "eng"/"en"/"en-US" → "English" (in the user's locale); passes unknown codes through.
    public static func display(_ code: String) -> String? {
        let trimmed = code.trimmingCharacters(in: .whitespaces)
        guard !trimmed.isEmpty, trimmed.lowercased() != "und" else { return nil }
        let base = String(trimmed.split(separator: "-").first ?? Substring(trimmed)).lowercased()
        let two = iso639_2to1[base] ?? base
        return Locale.current.localizedString(forLanguageCode: two) ?? trimmed
    }

    /// Normalised two-letter code for comparisons ("eng" → "en").
    public static func normalized(_ code: String?) -> String? {
        guard let code, !code.isEmpty else { return nil }
        let base = String(code.split(separator: "-").first ?? Substring(code)).lowercased()
        return iso639_2to1[base] ?? (base.count == 2 ? base : base)
    }

    private static let iso639_2to1: [String: String] = [
        "eng": "en", "spa": "es", "fre": "fr", "fra": "fr", "ger": "de", "deu": "de", "ita": "it", "por": "pt",
        "jpn": "ja", "kor": "ko", "chi": "zh", "zho": "zh", "rus": "ru", "hin": "hi", "ara": "ar", "dut": "nl",
        "nld": "nl", "swe": "sv", "nor": "no", "dan": "da", "fin": "fi", "pol": "pl", "tur": "tr", "gre": "el",
        "ell": "el", "heb": "he", "tha": "th", "vie": "vi", "ind": "id", "cze": "cs", "ces": "cs", "hun": "hu",
        "ron": "ro", "rum": "ro", "ukr": "uk", "tam": "ta", "tel": "te", "mal": "ml", "ben": "bn",
    ]
}
