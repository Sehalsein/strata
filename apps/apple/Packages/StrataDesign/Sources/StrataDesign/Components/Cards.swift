import SwiftUI

/// Where a title can play from: the server's library.
public enum ProviderKind: String, Hashable, Sendable {
    case library

    public var label: String { String(localized: "Library", bundle: .module) }
    public var systemImage: String { "externaldrive.fill" }
    public var color: Color { Theme.local }
}

/// Press/focus treatment for artwork cards: a lift with shadow on tvOS focus,
/// a slight shrink on touch.
public extension View {
    /// A card's button: on the TV the system's own focus (the artwork lifts with Liquid
    /// Glass highlight and parallax, like the TV app's posters); elsewhere `StrataCardStyle`.
    @ViewBuilder func cardButtonStyle() -> some View {
        #if os(tvOS)
        buttonStyle(.borderless)
        #else
        buttonStyle(StrataCardStyle())
        #endif
    }
}

public struct StrataCardStyle: ButtonStyle {
    public init() {}
    public func makeBody(configuration: Configuration) -> some View {
        CardBody(configuration: configuration)
    }

    private struct CardBody: View {
        let configuration: Configuration
        @Environment(\.isFocused) private var isFocused

        var body: some View {
            configuration.label
                #if os(tvOS)
                .scaleEffect(isFocused ? 1.08 : 1)
                .shadow(color: .black.opacity(isFocused ? 0.6 : 0), radius: isFocused ? 28 : 0, y: isFocused ? 28 : 0)
                #endif
                .scaleEffect(configuration.isPressed ? 0.97 : 1)
                .animation(.spring(response: 0.35, dampingFraction: 0.85), value: isFocused)
                // Asymmetric: the press shows the instant the finger lands (a slow press
                // reads as lag), and the release settles back without overshoot.
                .animation(configuration.isPressed ? .easeOut(duration: 0.1) : .smooth(duration: 0.3), value: configuration.isPressed)
        }
    }
}

/// 2:3 poster with title, year/provider dot and optional progress.
public struct PosterCard: View {
    let id: String
    let title: String
    let subtitle: String?
    let imageURL: URL?
    let providers: [ProviderKind]
    let progress: Double?
    let width: CGFloat?
    let action: () -> Void

    public init(id: String, title: String, subtitle: String? = nil, imageURL: URL?, providers: [ProviderKind] = [], progress: Double? = nil, width: CGFloat? = nil, action: @escaping () -> Void) {
        self.id = id
        self.title = title
        self.subtitle = subtitle
        self.imageURL = imageURL
        self.providers = providers
        self.progress = progress
        self.width = width
        self.action = action
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: Metrics.cardCaptionGap) {
            Button(action: action) {
                ArtworkImage(url: imageURL, aspectRatio: 2 / 3, seed: id, title: imageURL == nil ? title : nil)
            }
            .cardButtonStyle()
            // One element for VoiceOver: the button says it all, the caption is for the eye.
            .accessibilityLabel(title)
            .accessibilityValue(CardSpeech.join([subtitle, providers.first.map { String(localized: "On \($0.label)", bundle: .module) }, CardSpeech.watched(progress)]))

            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Theme.ink)
                    .lineLimit(1)
                HStack(spacing: Metrics.space2) {
                    if let provider = providers.first {
                        Circle().fill(provider.color).frame(width: 6, height: 6)
                    }
                    if let subtitle { Text(subtitle) }
                }
                .font(.stFootnote)
                .foregroundStyle(Theme.ink3)
                if let progress, progress > 0 { ProgressBar(progress).padding(.top, 4) }
            }
            .accessibilityHidden(true)
        }
        .frame(width: width)
    }
}

/// What a card's button says beyond its title.
enum CardSpeech {
    static func watched(_ progress: Double?) -> String? {
        guard let progress, progress > 0 else { return nil }
        return String(localized: "\(Int((min(progress, 1) * 100).rounded())) percent watched", bundle: .module)
    }

    static func join(_ parts: [String?]) -> String {
        parts.compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: ", ")
    }
}

/// Resume card for Continue Watching, set as the TV app sets them (`Metrics.continueAspect`): the
/// title's own artwork with its logo (its name where it has none), and one line on the art:
/// play, how far through, then the episode and the time left. `actions` (the "•••" menu on
/// iPhone and iPad) sits at the end of that line, outside the card's button.
public struct ContinueCard<Actions: View>: View {
    let id: String
    /// The show or film: its logo stands for it on the art.
    let title: String
    /// The episode's name, for VoiceOver (the line has its number).
    let episodeTitle: String?
    /// "S1 · E2 · 26m left", or the time left of a film.
    let line: String?
    let imageURL: URL?
    let logoURL: URL?
    let progress: Double?
    let width: CGFloat?
    let action: () -> Void
    let actions: Actions

    public init(id: String, title: String, episodeTitle: String? = nil, line: String?, imageURL: URL?, logoURL: URL? = nil, progress: Double?,
                width: CGFloat? = nil, action: @escaping () -> Void, @ViewBuilder actions: () -> Actions) {
        self.id = id
        self.title = title
        self.episodeTitle = episodeTitle
        self.line = line
        self.imageURL = imageURL
        self.logoURL = logoURL
        self.progress = progress
        self.width = width
        self.action = action
        self.actions = actions()
    }

    #if os(tvOS)
    private static var inset: CGFloat { 20 }
    private static var lineFont: Font { .caption.weight(.semibold) }
    private static var barWidth: CGFloat { 56 }
    #else
    private static var inset: CGFloat { 12 }
    private static var lineFont: Font { .footnote.weight(.semibold) }
    private static var barWidth: CGFloat { 28 }
    #endif

    /// Room at the end of the line for the menu, when there is one.
    private var hasActions: Bool { Actions.self != EmptyView.self }

    public var body: some View {
        Button(action: action) {
            ArtworkImage(url: imageURL, aspectRatio: Metrics.continueAspect, seed: id) {
                GeometryReader { geo in
                    ZStack(alignment: .bottomLeading) {
                        // Darkens the lower half, under the logo and the line.
                        LinearGradient(stops: [.init(color: .clear, location: 0.3), .init(color: .black.opacity(0.75), location: 1)],
                                       startPoint: .top, endPoint: .bottom)
                        VStack(alignment: .leading, spacing: Self.inset * 0.6) {
                            // Sized from the width, as on a 16:9 card, so a taller card
                            // doesn't enlarge the logo and the name.
                            CardLogo(title: title, url: logoURL,
                                     maxSize: CGSize(width: geo.size.width * 0.55, height: geo.size.width * 9 / 16 * 0.3),
                                     nameSize: geo.size.width * 9 / 16 * 0.12)
                            playLine
                        }
                        .padding(Self.inset)
                        .padding(.trailing, hasActions ? 28 : 0)
                    }
                }
            }
        }
        .cardButtonStyle()
        // The episode and how far through, not just "Play" and a name.
        .accessibilityLabel(CardSpeech.join([String(localized: "Play \(episodeTitle ?? title)", bundle: .module), episodeTitle != nil ? title : nil, CardSpeech.watched(progress)]))
        .accessibilityValue(line ?? "")
        .overlay(alignment: .bottomTrailing) { actions }
        .frame(width: width)
    }

    private var playLine: some View {
        HStack(spacing: Self.inset * 0.5) {
            Image(systemName: "play.fill").imageScale(.small)
            if let progress, progress > 0 {
                ProgressBar(progress, track: .white.opacity(0.3)).frame(width: Self.barWidth)
            }
            if let line { Text(line).lineLimit(1) }
        }
        .font(Self.lineFont)
        .foregroundStyle(Theme.onArtwork)
        .accessibilityHidden(true)
    }
}

extension ContinueCard where Actions == EmptyView {
    public init(id: String, title: String, episodeTitle: String? = nil, line: String?, imageURL: URL?, logoURL: URL? = nil, progress: Double?,
                width: CGFloat? = nil, action: @escaping () -> Void) {
        self.init(id: id, title: title, episodeTitle: episodeTitle, line: line, imageURL: imageURL, logoURL: logoURL, progress: progress,
                  width: width, action: action) { EmptyView() }
    }
}

/// A title's logo on its card's art, at most `maxSize`, sitting on the bottom left; its name
/// in bold where it has none or the logo can't load. While the logo loads the name is held
/// back, so it doesn't flash up and give way.
struct CardLogo: View {
    let title: String
    let url: URL?
    let maxSize: CGSize
    let nameSize: CGFloat

    private var name: some View {
        Text(title)
            .font(.system(size: nameSize, weight: .bold))
            .foregroundStyle(Theme.onArtwork)
            .lineLimit(2)
            .shadow(color: .black.opacity(0.4), radius: 6)
    }

    private func logo(_ image: Image) -> some View {
        image.resizable().scaledToFit()
            .frame(maxWidth: maxSize.width, maxHeight: maxSize.height, alignment: .bottomLeading)
            .shadow(color: .black.opacity(0.35), radius: 8)
    }

    #if canImport(UIKit)
    private static let maxPixel = 600
    @State private var loaded: (url: URL, image: UIImage)?
    @State private var failed: URL?

    var body: some View {
        let image = url.flatMap { url in loaded?.url == url ? loaded?.image : ImagePipeline.shared.cached(url, maxPixel: Self.maxPixel) }
        Group {
            if let image {
                logo(Image(uiImage: image))
            } else {
                name.opacity(url == nil || failed == url ? 1 : 0)
            }
        }
        .task(id: url) {
            guard let url, ImagePipeline.shared.cached(url, maxPixel: Self.maxPixel) == nil else { return }
            let image = await ImagePipeline.shared.image(url, maxPixel: Self.maxPixel)
            guard !Task.isCancelled else { return }
            if let image {
                withAnimation(.easeOut(duration: 0.2)) { loaded = (url, image) }
            } else {
                failed = url
            }
        }
    }
    #else
    var body: some View {
        if let url {
            AsyncImage(url: url) { phase in
                switch phase {
                case .success(let image): logo(image)
                case .failure: name
                default: name.hidden()
                }
            }
        } else {
            name
        }
    }
    #endif
}

/// tvOS focus for rows of text (episodes, a biography). The system's white focus
/// platter washes out light body text, so the focused row lifts onto a dark raised
/// surface with a hairline edge instead. Elsewhere it's a plain button.
public struct FocusLiftStyle: ButtonStyle {
    /// Extra room around the label for the surface (rows that pad themselves need none).
    let inset: CGFloat

    public init(inset: CGFloat = 0) {
        self.inset = inset
    }

    public func makeBody(configuration: Configuration) -> some View {
        #if os(tvOS)
        Body(label: configuration.label, inset: inset)
        #else
        configuration.label.opacity(configuration.isPressed ? 0.6 : 1)
        #endif
    }

    #if os(tvOS)
    private struct Body<Label: View>: View {
        @Environment(\.isFocused) private var focused
        let label: Label
        let inset: CGFloat

        var body: some View {
            label
                .padding(inset)
                .background {
                    RoundedRectangle(cornerRadius: Metrics.radiusMD, style: .continuous)
                        .fill(focused ? Theme.surface3 : .clear)
                        .strokeBorder(focused ? Theme.hairline : .clear, lineWidth: 1)
                        .shadow(color: .black.opacity(focused ? 0.4 : 0), radius: 18, y: 10)
                }
                .scaleEffect(focused ? 1.02 : 1)
                .animation(.spring(response: 0.35, dampingFraction: 0.85), value: focused)
                .padding(-inset)
        }
    }
    #endif
}
