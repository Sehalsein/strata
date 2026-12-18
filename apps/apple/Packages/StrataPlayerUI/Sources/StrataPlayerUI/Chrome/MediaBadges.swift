import SwiftUI
import StrataDesign
import StrataKit

/// A mark for what a title and a copy of it have: the age rating, "4K", "HDR10", Dolby Vision,
/// Dolby Atmos, "5.1", "CC"… set as small badges, the way the TV app shows them, rather than
/// as words in a line. The player's Info card and Choose Source show them.
public struct MediaBadge: Hashable, Identifiable, Sendable {
    public enum Style: Hashable, Sendable {
        /// A solid plate with the text cut out of it: the picture's resolution and HDR.
        case plate
        /// The text in a thin outline: the rating, the sound, channels, captions, the release.
        case outline
        /// "Dolby" over "VISION" or "ATMOS", centred, as Dolby sets those two names (see `DolbyMark`).
        case dolby
    }

    public let text: String
    public let style: Style
    /// What VoiceOver reads: "Subtitles" rather than "CC".
    public let spoken: String

    public var id: String { "\(style)-\(text)" }

    /// The player's Info card, in the TV app's order: the rating, the picture, the sound, then
    /// captions and audio description. `audio` is the track playing (`PlayerEngine.playingAudio`),
    /// which changes with the Audio menu; the session's own pick when none is given.
    static func badges(certification: String?, session: PlayResponse?, audio playing: AudioTrack? = nil) -> [MediaBadge] {
        var badges = rated(certification)
        guard let session else { return badges }
        let file = session.candidate
        badges += picture(file, stripped: session.remux?.stripDolbyVision == true)
        if let audio = playing ?? session.selectedAudio {
            // The file's name describes its first track: an Atmos in it isn't a dub's.
            let named = audio.index == session.audioTracks.map(\.index).min()
            badges += sound(codec: audio.codec, channels: audio.channels, names: [audio.title, named ? file.name : nil])
        }

        let subtitles = session.subtitleTracks.filter(\.isShowable)
        if !subtitles.isEmpty {
            badges.append(MediaBadge(text: "CC", style: .outline, spoken: String(localized: "Subtitles", bundle: .module)))
        }
        if subtitles.contains(where: { mentions([$0.title, $0.label], any: ["sdh", "hearing impaired"]) }) {
            badges.append(MediaBadge(text: "SDH", style: .outline, spoken: String(localized: "Subtitles for the deaf and hard of hearing", bundle: .module)))
        }
        if session.audioTracks.contains(where: { mentions([$0.title], any: ["audio description", "descriptive", "described"]) }) {
            badges.append(MediaBadge(text: "AD", style: .outline, spoken: String(localized: "Audio description", bundle: .module)))
        }
        return badges
    }

    /// A title page's, under its facts as in the TV app: the rating, then the picture and
    /// sound of the copy Play would pick (`file`; none when nothing plays yet).
    public static func titleBadges(certification: String?, file: Candidate?) -> [MediaBadge] {
        var badges = rated(certification)
        guard let file else { return badges }
        badges += picture(file, stripped: false)
        if let audio = file.audio?.first {
            badges += sound(codec: audio.codec, channels: audio.channels, names: [file.name])
        }
        return badges
    }

    /// The age rating ("PG-13", "TV-MA") in an outline.
    private static func rated(_ certification: String?) -> [MediaBadge] {
        guard let rating = certification?.trimmingCharacters(in: .whitespaces), !rating.isEmpty else { return [] }
        return [MediaBadge(text: rating, style: .outline, spoken: String(localized: "Rated \(rating)", bundle: .module))]
    }

    /// A copy in Choose Source: its picture and sound, then the release ("Remux", "WEB") and
    /// the video's codec.
    public static func badges(for file: Candidate) -> [MediaBadge] {
        var badges = picture(file, stripped: false)
        if let audio = file.audio?.first {
            badges += sound(codec: audio.codec, channels: audio.channels, names: [file.name])
        }
        for label in [file.sourceLabel, file.codecLabel].compactMap({ $0 }) {
            badges.append(MediaBadge(text: label, style: .outline, spoken: label))
        }
        return badges
    }

    /// The resolution, then the HDR. Dolby Vision the server strips for this device plays as
    /// the HDR underneath it.
    private static func picture(_ file: Candidate, stripped: Bool) -> [MediaBadge] {
        var badges: [MediaBadge] = []
        if let resolution = file.resolutionLabel {
            badges.append(MediaBadge(text: resolution, style: .plate, spoken: resolution))
        }
        switch file.hdr?.lowercased() {
        case nil, "": break
        case "dv" where stripped: badges.append(MediaBadge(text: "HDR", style: .plate, spoken: "HDR"))
        case "dv": badges.append(MediaBadge(text: "Vision", style: .dolby, spoken: "Dolby Vision"))
        case let other?:
            let label = file.hdrLabel ?? other.uppercased()
            badges.append(MediaBadge(text: label, style: .plate, spoken: label))
        }
        return badges
    }

    /// The format (Dolby Atmos, Dolby Digital Plus, DTS-HD…), then the channels when there
    /// are more than two (Atmos says that already). `names` are where Atmos, DTS:X or DTS-HD
    /// would be named: the track's title, and the file's name for its first track, which
    /// is the one a release's name describes.
    private static func sound(codec: String, channels: Int, names: [String?]) -> [MediaBadge] {
        let codec = codec.lowercased()
        if ["truehd", "eac3"].contains(codec), mentions(names, any: ["atmos"]) {
            return [MediaBadge(text: "Atmos", style: .dolby, spoken: "Dolby Atmos")]
        }
        var badges: [MediaBadge] = []
        let format: String? = switch codec {
        case "truehd": "Dolby TrueHD"
        case "eac3": "Dolby Digital Plus"
        case "ac3": "Dolby Digital"
        case "dts":
            mentions(names, any: ["dts:x", "dts-x", "dtsx"]) ? "DTS:X"
                : mentions(names, any: ["dts-hd", "dts-ma", "dts hd"]) ? "DTS-HD" : "DTS"
        default: nil
        }
        if let format {
            badges.append(MediaBadge(text: format, style: .outline, spoken: format))
        }
        switch channels {
        case 6: badges.append(MediaBadge(text: "5.1", style: .outline, spoken: String(localized: "5.1 surround", bundle: .module)))
        case 8: badges.append(MediaBadge(text: "7.1", style: .outline, spoken: String(localized: "7.1 surround", bundle: .module)))
        default: break
        }
        return badges
    }

    /// Whether any of `words` appears as whole words in `texts`: "Atmos" in
    /// "TrueHD.Atmos.7.1", not in "Atmosphere.2026". Dots, dashes, colons and brackets
    /// separate words, as do letters meeting digits ("DDP5.1Atmos").
    static func mentions(_ texts: [String?], any words: [String]) -> Bool {
        let text = Self.words(in: texts.compactMap { $0 }.joined(separator: " "))
        return words.contains { text.contains(Self.words(in: $0)) }
    }

    /// The words of `text`, lowercased, each with a space on either side.
    private static func words(in text: String) -> String {
        var out = " "
        var last: Character?
        for c in text.lowercased() {
            guard c.isLetter || c.isNumber else {
                if out.last != " " { out.append(" ") }
                last = nil
                continue
            }
            if let last, last.isNumber != c.isNumber, out.last != " " { out.append(" ") }
            out.append(c)
            last = c
        }
        if out.last != " " { out.append(" ") }
        return out
    }
}

/// One badge. It takes the colour around it (`foregroundStyle`): the artwork colour on the
/// player's card, ink in Choose Source.
public struct MediaBadgeView: View {
    let badge: MediaBadge
    let height: CGFloat
    let dolbySymbol: Bool

    /// Dolby's double-D before "Dolby". Off: the symbol is a trademark Dolby licenses.
    public static let drawsDolbySymbol = false

    #if os(tvOS)
    /// As tall as a line of the TV's small text.
    public static let standardHeight: CGFloat = 30
    #else
    public static let standardHeight: CGFloat = 18
    #endif

    public init(badge: MediaBadge, height: CGFloat = MediaBadgeView.standardHeight, dolbySymbol: Bool = MediaBadgeView.drawsDolbySymbol) {
        self.badge = badge
        self.height = height
        self.dolbySymbol = dolbySymbol
    }

    /// Bold, at full width, its capitals half the box's height (SF's capitals are 0.705 of its
    /// size), as Apple's TV app sets 4K, CC and the like.
    private var letterSize: CGFloat { height * 0.5 / 0.705 }
    private var shape: RoundedRectangle { RoundedRectangle(cornerRadius: height * 0.18, style: .continuous) }

    public var body: some View {
        content
            .frame(height: height)
            .fixedSize()
            .accessibilityElement()
            .accessibilityLabel(Text(verbatim: badge.spoken))
    }

    @ViewBuilder private var content: some View {
        switch badge.style {
        case .plate:
            // The text is cut out of the plate, so what's behind shows through it.
            Text(verbatim: badge.text)
                .font(.system(size: letterSize, weight: .bold))
                .padding(.horizontal, height * 0.26)
                .frame(maxHeight: .infinity)
                .blendMode(.destinationOut)
                .background(shape.fill(.foreground).opacity(0.9))
                .compositingGroup()
        case .outline:
            Text(verbatim: badge.text)
                .font(.system(size: letterSize, weight: .bold))
                .padding(.horizontal, height * 0.3)
                .frame(maxHeight: .infinity)
                .overlay(shape.strokeBorder(.foreground, lineWidth: max(1, height / 13)).opacity(0.85))
                .opacity(0.9)
        case .dolby:
            DolbyMark(name: badge.text, height: height, symbol: dolbySymbol)
                .opacity(0.9)
        }
    }
}

/// "Dolby" over the format's name in small spaced capitals, centred under it, as tall as the
/// boxed badges beside it: the way Dolby sets Vision and Atmos. In a geometric face, as
/// Dolby's own is. `symbol` puts Dolby's double-D before "Dolby", sitting on its baseline.
struct DolbyMark: View {
    let name: String
    let height: CGFloat
    let symbol: Bool

    /// Avenir Next, at its demibold, is close to Dolby's face; its capitals are 0.708 of its size.
    private static let face = "AvenirNext-DemiBold"
    private static let capHeight: CGFloat = 0.708

    /// "Dolby"'s capitals take about half the badge's height, the name's under a third.
    private var wordSize: CGFloat { height * 0.47 / Self.capHeight }
    private var nameSize: CGFloat { height * 0.30 / Self.capHeight }

    var body: some View {
        // Pulled together: a line's box is taller than its letters, and the two lines read as one mark.
        VStack(spacing: -height * 0.13) {
            HStack(alignment: .firstTextBaseline, spacing: height * 0.08) {
                if symbol {
                    DolbySymbol()
                        .frame(width: wordSize * Self.capHeight * 1.75, height: wordSize * Self.capHeight)
                        .alignmentGuide(.firstTextBaseline) { $0[.bottom] }
                }
                Text(verbatim: "Dolby")
                    .font(.custom(Self.face, fixedSize: wordSize))
            }
            Text(verbatim: name.uppercased())
                .font(.custom(Self.face, fixedSize: nameSize))
                .tracking(nameSize * 0.1)
        }
        .lineLimit(1)
        .fixedSize()
    }
}

/// Dolby's double-D: a D, and the same D turned round, their bowls facing across a sliver.
struct DolbySymbol: Shape {
    func path(in rect: CGRect) -> Path {
        let gap = rect.width * 0.06
        let width = (rect.width - gap) / 2
        let radius = rect.height / 2
        var path = Path()
        // The D: flat on the left, its bowl to the right.
        path.move(to: CGPoint(x: rect.minX, y: rect.minY))
        path.addLine(to: CGPoint(x: rect.minX + width - radius, y: rect.minY))
        path.addArc(center: CGPoint(x: rect.minX + width - radius, y: rect.midY), radius: radius,
                    startAngle: .degrees(-90), endAngle: .degrees(90), clockwise: false)
        path.addLine(to: CGPoint(x: rect.minX, y: rect.maxY))
        path.closeSubpath()
        // Turned round: its bowl to the left, flat on the right.
        let start = rect.maxX - width
        path.move(to: CGPoint(x: rect.maxX, y: rect.minY))
        path.addLine(to: CGPoint(x: start + radius, y: rect.minY))
        path.addArc(center: CGPoint(x: start + radius, y: rect.midY), radius: radius,
                    startAngle: .degrees(-90), endAngle: .degrees(90), clockwise: true)
        path.addLine(to: CGPoint(x: rect.maxX, y: rect.maxY))
        path.closeSubpath()
        return path
    }
}
