import Foundation

/// A part of a title the player offers to skip, or starts Up Next at, in media time: from
/// the server (community databases) or the file's own chapter names.
public struct SkipSegment: Codable, Sendable, Hashable {
    public enum Kind: String, Codable, Sendable, Hashable {
        case intro, recap, credits, preview
        /// A kind a newer server knows and this app doesn't: never offered.
        case other

        public init(from decoder: Decoder) throws {
            self = Kind(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .other
        }
    }

    public var kind: Kind
    public var startMs: Int
    public var endMs: Int

    public init(kind: Kind, startMs: Int, endMs: Int) {
        self.kind = kind
        self.startMs = startMs
        self.endMs = endMs
    }

    public var start: TimeInterval { TimeInterval(startMs) / 1000 }
    public var end: TimeInterval { TimeInterval(endMs) / 1000 }
}

/// What the player does with a title's segments: which skip button to show when, and where
/// Up Next can start. Anything after the credits that isn't a preview is a post-credits
/// scene: "Skip Credits" lands on it, and Up Next waits until it has played.
public struct SkipPlan: Sendable, Hashable {
    /// A skip the player can offer now.
    public struct Skip: Sendable, Hashable {
        public var kind: SkipSegment.Kind
        /// Where it skips to (the segment's end), in media time.
        public var to: TimeInterval
        /// Where the segment starts: a new segment, a new button.
        public var from: TimeInterval
    }

    public let segments: [SkipSegment]
    public let duration: TimeInterval
    /// Where the closing run starts (credits, then at most a preview) with nothing after it
    /// worth staying for. Nil when unknown, or when the story carries on to the end.
    public let outroStart: TimeInterval?

    public static let empty = SkipPlan(segments: [], chapters: [], duration: 0)

    /// Gaps up to this long between closing segments, or after the last one, are black frames
    /// or a card, not a scene. Kept short: a post-credits gag can be a few seconds long.
    static let gapTolerance: TimeInterval = 5
    /// The button goes away this close to the segment's end: skipping would gain nothing.
    static let endMargin: TimeInterval = 2

    /// `segments` from the server; `chapters` named "Opening", "Credits"… are the file's own
    /// marks and win over the server's for the kinds they name.
    public init(segments: [SkipSegment], chapters: [Chapter], duration: TimeInterval) {
        self.duration = duration
        let fromChapters = Self.segments(fromChapters: chapters, duration: duration)
        let chapterKinds = Set(fromChapters.map(\.kind))
        let merged = (fromChapters + segments.filter { !chapterKinds.contains($0.kind) && $0.kind != .other })
            .filter { $0.endMs > $0.startMs && $0.start < duration }
            .sorted { $0.startMs < $1.startMs }
        self.segments = merged
        self.outroStart = Self.outroStart(merged, duration: duration)
    }

    /// The skip to offer at `time`: an intro or recap, or credits (or a preview) the story
    /// carries on after. The closing run is Up Next's, not a skip.
    public func skip(at time: TimeInterval) -> Skip? {
        for s in segments where s.start <= time && time < s.end - Self.endMargin {
            switch s.kind {
            case .intro, .recap:
                return Skip(kind: s.kind, to: s.end, from: s.start)
            case .credits, .preview:
                if let outroStart, s.end >= outroStart - Self.gapTolerance { continue }
                return Skip(kind: s.kind, to: s.end, from: s.start)
            case .other:
                continue
            }
        }
        return nil
    }

    /// Whether `time` is in the closing run, where Up Next shows.
    public func isOutro(at time: TimeInterval) -> Bool {
        guard let outroStart else { return false }
        return time >= outroStart
    }

    /// From the end backwards, credits and previews that join up (allowing short gaps) and
    /// reach the end of the file. A closing run in the first half is a misread, not credits.
    static func outroStart(_ segments: [SkipSegment], duration: TimeInterval) -> TimeInterval? {
        guard duration > 0 else { return nil }
        var cursor = duration
        for s in segments.filter({ $0.kind == .credits || $0.kind == .preview }).sorted(by: { $0.endMs > $1.endMs }) {
            guard s.end >= cursor - gapTolerance else { break }
            cursor = min(cursor, s.start)
        }
        guard cursor < duration, cursor >= duration / 2 else { return nil }
        return cursor
    }

    /// Chapters named for an intro, recap, credits or preview, each running to the next
    /// chapter. "Post-Credits Scene", "Mid-Credits", "Stinger" and the like are the story.
    static func segments(fromChapters chapters: [Chapter], duration: TimeInterval) -> [SkipSegment] {
        let sorted = chapters.sorted { $0.startMs < $1.startMs }
        let durationMs = Int((duration * 1000).rounded())
        return sorted.enumerated().compactMap { i, chapter in
            guard let title = chapter.title, let kind = kind(ofChapter: title) else { return nil }
            let endMs = i + 1 < sorted.count ? sorted[i + 1].startMs : durationMs
            guard endMs > chapter.startMs else { return nil }
            // An "intro" or "recap" chapter this long is a part of the story with a vague name.
            if kind == .intro || kind == .recap, endMs - chapter.startMs > 6 * 60_000 { return nil }
            return SkipSegment(kind: kind, startMs: chapter.startMs, endMs: endMs)
        }
    }

    static func kind(ofChapter title: String) -> SkipSegment.Kind? {
        let t = title.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
        // A scene during or after the credits is the story, whatever else its name says.
        if t.range(of: #"\b(scene|stinger|post|mid|after|bonus|epilogue)\b"#, options: .regularExpression) != nil { return nil }
        // An anime's "OP", "OP2", "ED - Song Title".
        let short = #"(\s?\d+)?(\s*[-:–].*)?$"#
        let patterns: [(SkipSegment.Kind, String)] = [
            (.recap, #"^(recap|previously)\b"#),
            (.preview, #"^(preview|next episode|next time|next ep)\b"#),
            (.intro, #"^(intro|opening|title sequence|main titles?)\b|^op"# + short),
            (.credits, #"^((end|ending|closing) (credits|titles)|credits|ending|outro)\b|^ed"# + short),
        ]
        return patterns.first { t.range(of: $0.1, options: .regularExpression) != nil }?.0
    }
}
