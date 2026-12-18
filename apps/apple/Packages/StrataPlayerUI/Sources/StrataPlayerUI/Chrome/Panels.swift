import SwiftUI
import MediaAccessibility
import CoreText
import StrataDesign
import StrataKit
#if canImport(UIKit)
import UIKit
#endif

/// The active subtitle cue, centered above the controls.
public struct SubtitleOverlay: View {
    @Bindable var engine: PlayerEngine
    let raised: Bool

    public init(engine: PlayerEngine, raised: Bool = false) {
        self.engine = engine
        self.raised = raised
    }

    /// The caption style from Settings (Accessibility > Subtitles & Captioning).
    @State private var style = CaptionStyle.current
    /// The size chosen in the subtitle menu or in Subtitle Appearance.
    @AppStorage(SubtitleSize.storageKey) private var sizeScale = SubtitleSize.standard.rawValue

    public var body: some View {
        ZStack {
            pictures
            lines
        }
    }

    /// Picture subtitles (PGS, VobSub), where they were authored on the video's frame.
    private var pictures: some View {
        GeometryReader { geo in
            let frame = videoFrame(in: geo.size)
            // By position, not by value: comparing images on every redraw isn't free.
            ForEach(Array(engine.activeCueImages.enumerated()), id: \.offset) { _, picture in
                let r = picture.rect
                let width = r.width * frame.width, height = r.height * frame.height
                // Lifted above the controls when they show.
                let bottom = frame.minY + r.maxY * frame.height
                let lift = raised ? max(0, bottom - (geo.size.height - Self.raisedInset)) : 0
                Image(decorative: picture.image, scale: 1)
                    .resizable()
                    .interpolation(.high)
                    .frame(width: width, height: height)
                    .position(x: frame.minX + r.minX * frame.width + width / 2,
                              y: frame.minY + r.minY * frame.height + height / 2 - lift)
            }
        }
        .ignoresSafeArea()
        .allowsHitTesting(false)
    }

    #if os(tvOS)
    private static let raisedInset: CGFloat = 400
    #else
    private static let raisedInset: CGFloat = 180
    #endif

    /// Where the video sits on screen, as the player layer fits or fills it (in the aspect
    /// crop's box when there is one).
    private func videoFrame(in size: CGSize) -> CGRect {
        let box = engine.videoBox(in: size)
        guard let video = engine.videoSize, box.width > 0, box.height > 0 else { return box }
        let fit = min(box.width / video.width, box.height / video.height)
        let fill = max(box.width / video.width, box.height / video.height)
        let scale = engine.effectiveVideoGravity == .resizeAspectFill ? fill : fit
        let w = video.width * scale, h = video.height * scale
        return CGRect(x: box.midX - w / 2, y: box.midY - h / 2, width: w, height: h)
    }

    private var lines: some View {
        VStack {
            Spacer()
            if let text = engine.activeCueText {
                CaptionLine(text: text, style: style)
                    .transition(.opacity)
            }
        }
        .padding(.bottom, raised ? Self.raisedInset : 48)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .animation(.easeOut(duration: 0.15), value: engine.activeCueText)
        .allowsHitTesting(false)
        .onReceive(NotificationCenter.default.publisher(for: CaptionStyle.changed)) { _ in style = .current }
        .onChange(of: sizeScale) { _, _ in style = .current }
    }
}

/// The subtitle text size the viewer picked, on top of the system caption size: in the
/// player's subtitle menu, or in Settings › Subtitle Appearance.
public enum SubtitleSize: Double, CaseIterable, Identifiable, Sendable {
    case small = 0.8, standard = 1.0, large = 1.25, extraLarge = 1.5

    /// UserDefaults key for the scale (`rawValue`; 1 is the default size).
    public static let storageKey = "strata.subtitleSizeScale"

    public var id: Double { rawValue }

    public var title: String {
        switch self {
        case .small: String(localized: "Small", bundle: .module)
        case .standard: String(localized: "Default", bundle: .module)
        case .large: String(localized: "Large", bundle: .module)
        case .extraLarge: String(localized: "Extra Large", bundle: .module)
        }
    }

    /// The size for a stored scale; one no longer offered falls back to the default.
    public init(scale: Double) { self = Self(rawValue: scale) ?? .standard }
}

/// The subtitle styles of Accessibility › Subtitles & Captioning, for Settings › Subtitle
/// Appearance. Subtitles take their font, colours, background and edge from the one in
/// use, where it sets them, and Strata's own look where it doesn't.
public enum SubtitleAppearance {
    public struct Style: Identifiable, Hashable, Sendable {
        public let id: String
        public let name: String
    }

    /// The system's own, which a device starts with (Transparent Background).
    static let defaultStyleID = "MACaptionProfile-Default"

    /// Transparent Background, Classic, Large Text, Outline Text and any made in Settings,
    /// with their names in the device's language; the default first.
    public static var styles: [Style] {
        let ids = MACaptionAppearanceCopyProfileIDs() as? [String] ?? []
        let styles = ids.map { Style(id: $0, name: MACaptionAppearanceCopyProfileName($0 as CFString) as String) }
        return styles.filter { $0.id == defaultStyleID } + styles.filter { $0.id != defaultStyleID }
    }

    /// The style in use. Setting it changes it for the whole device, as Settings does.
    public static var activeStyleID: String {
        get { MACaptionAppearanceCopyActiveProfileID() as String }
        set { MACaptionAppearanceSetActiveProfileID(newValue as CFString) }
    }

    /// Posted when the style or its settings change.
    public static let changed = CaptionStyle.changed
}

/// A subtitle line as the player draws it: the caption style's font, colours and edge,
/// on its box.
struct CaptionLine: View {
    let text: String
    let style: CaptionStyle

    var body: some View {
        Text(text)
            .font(style.font)
            .multilineTextAlignment(.center)
            .foregroundStyle(style.foreground)
            .modifier(CaptionEdge(edge: style.edge))
            .padding(.horizontal, Metrics.space4)
            .padding(.vertical, Metrics.space2)
            .background(style.background, in: RoundedRectangle(cornerRadius: Metrics.radiusSM, style: .continuous))
    }
}

/// A subtitle line over a picture, at the size and in the style the player will show it:
/// for Settings › Subtitle Appearance. It follows the size and the system style as they change.
public struct SubtitlePreview: View {
    let text: String
    /// The style picked, so the preview redraws in it.
    let styleID: String?
    @State private var style = CaptionStyle.current
    @AppStorage(SubtitleSize.storageKey) private var sizeScale = SubtitleSize.standard.rawValue
    @Environment(\.scenePhase) private var scenePhase

    public init(_ text: String, styleID: String? = nil) {
        self.text = text
        self.styleID = styleID
    }

    public var body: some View {
        StrataPlaceholder(seed: "subtitle-preview")
            .aspectRatio(16 / 9, contentMode: .fit)
            .overlay(alignment: .bottom) {
                CaptionLine(text: text, style: style)
                    .padding(.horizontal, Metrics.space3)
                    .padding(.bottom, Metrics.space4)
                    .animation(.snappy(duration: 0.2), value: sizeScale)
                    .animation(.snappy(duration: 0.2), value: styleID)
            }
            .clipShape(RoundedRectangle(cornerRadius: Metrics.radiusMD, style: .continuous))
            .onReceive(NotificationCenter.default.publisher(for: CaptionStyle.changed)) { _ in style = .current }
            .onChange(of: sizeScale) { _, _ in style = .current }
            .onChange(of: styleID) { _, _ in style = .current }
            // Back from the Settings app, where the style may have changed.
            .onChange(of: scenePhase) { _, phase in if phase == .active { style = .current } }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text("Subtitle preview: \(text)", bundle: .module))
    }
}

/// How subtitle text is drawn: the system caption style where the user set one, else
/// Strata's own (white semibold on a soft dark box, with a shadow).
struct CaptionStyle {
    enum Edge { case strataShadow, none, dropShadow, raised, depressed, uniform }

    var font: Font
    var foreground: Color
    var background: Color
    var edge: Edge

    static let sizeScaleKey = SubtitleSize.storageKey
    static var userScale: CGFloat {
        let v = UserDefaults.standard.double(forKey: sizeScaleKey)
        return v > 0 ? CGFloat(v) : 1
    }

    static let changed = Notification.Name(kMACaptionAppearanceSettingsChangedNotification as String)

    #if os(tvOS)
    private static let baseSize: CGFloat = 44
    #elseif canImport(UIKit)
    private static var baseSize: CGFloat { UIFont.preferredFont(forTextStyle: .title3).pointSize }
    #else
    private static let baseSize: CGFloat = 20
    #endif

    /// Read from MediaAccessibility. A setting is used when the user made it override
    /// video (or, for size, changed it); anything else keeps Strata's look.
    static var current: CaptionStyle {
        let domain = MACaptionAppearanceDomain.user
        var behavior = MACaptionAppearanceBehavior.useContentIfAvailable

        let scale = MACaptionAppearanceGetRelativeCharacterSize(domain, &behavior)
        let mine = userScale
        let size = baseSize * (scale > 0 ? scale : 1) * mine
        var font: Font
        #if os(tvOS)
        font = .system(size: size, weight: .semibold)
        #else
        font = (scale > 0 && scale != 1) || mine != 1 ? .system(size: size, weight: .semibold) : .title3.weight(.semibold)
        #endif
        behavior = .useContentIfAvailable
        let descriptor = MACaptionAppearanceCopyFontDescriptorForStyle(domain, &behavior, .default).takeRetainedValue()
        if behavior == .useValue, let name = CTFontDescriptorCopyAttribute(descriptor, kCTFontNameAttribute) as? String {
            font = .custom(name, fixedSize: size)
        }

        var foreground = Color.white
        behavior = .useContentIfAvailable
        let fg = MACaptionAppearanceCopyForegroundColor(domain, &behavior).takeRetainedValue()
        var fgOpacityBehavior = MACaptionAppearanceBehavior.useContentIfAvailable
        let fgOpacity = MACaptionAppearanceGetForegroundOpacity(domain, &fgOpacityBehavior)
        if behavior == .useValue || fgOpacityBehavior == .useValue {
            foreground = Color(cgColor: fg).opacity(fgOpacity)
        }

        var background = Color.black.opacity(0.45)
        behavior = .useContentIfAvailable
        let bg = MACaptionAppearanceCopyBackgroundColor(domain, &behavior).takeRetainedValue()
        var bgOpacityBehavior = MACaptionAppearanceBehavior.useContentIfAvailable
        let bgOpacity = MACaptionAppearanceGetBackgroundOpacity(domain, &bgOpacityBehavior)
        if behavior == .useValue || bgOpacityBehavior == .useValue {
            background = Color(cgColor: bg).opacity(bgOpacity)
        }

        var edge = Edge.strataShadow
        behavior = .useContentIfAvailable
        let edgeStyle = MACaptionAppearanceGetTextEdgeStyle(domain, &behavior)
        if behavior == .useValue {
            switch edgeStyle {
            case .none: edge = .none
            case .dropShadow: edge = .dropShadow
            case .raised: edge = .raised
            case .depressed: edge = .depressed
            case .uniform: edge = .uniform
            default: break
            }
        }
        return CaptionStyle(font: font, foreground: foreground, background: background, edge: edge)
    }
}

/// The caption text's edge: a shadow, raised, depressed or outlined.
private struct CaptionEdge: ViewModifier {
    let edge: CaptionStyle.Edge

    func body(content: Content) -> some View {
        switch edge {
        case .strataShadow: content.shadow(color: .black.opacity(0.9), radius: 3, y: 1)
        case .none: content
        case .dropShadow: content.shadow(color: .black.opacity(0.8), radius: 2, x: 1.5, y: 1.5)
        case .raised: content.shadow(color: .black.opacity(0.9), radius: 0, x: 0, y: -1)
        case .depressed: content.shadow(color: .black.opacity(0.9), radius: 0, x: 0, y: 1)
        case .uniform:
            content
                .shadow(color: .black, radius: 0, x: 1, y: 0)
                .shadow(color: .black, radius: 0, x: -1, y: 0)
                .shadow(color: .black, radius: 0, x: 0, y: 1)
                .shadow(color: .black, radius: 0, x: 0, y: -1)
        }
    }
}

/// "Skip Intro", "Skip Recap", "Skip Credits": over the video while that part plays.
public struct SkipButton: View {
    let kind: SkipSegment.Kind
    let action: () -> Void

    public init(kind: SkipSegment.Kind, action: @escaping () -> Void) {
        self.kind = kind
        self.action = action
    }

    public var body: some View {
        GlassButton(Self.title(kind), systemImage: "forward.end.fill", action: action)
    }

    static func title(_ kind: SkipSegment.Kind) -> String {
        switch kind {
        case .intro: String(localized: "Skip Intro", bundle: .module)
        case .recap: String(localized: "Skip Recap", bundle: .module)
        case .credits: String(localized: "Skip Credits", bundle: .module)
        case .preview: String(localized: "Skip Preview", bundle: .module)
        case .other: String(localized: "Skip", bundle: .module)
        }
    }
}

/// "Up Next" card that counts down to the next episode.
public struct UpNextCard: View {
    let next: NextEpisode
    let countdown: Int
    /// Over the credits, staying means watching them; at the very end, it's just not now.
    let duringCredits: Bool
    /// False when "play next episode automatically" is off: no countdown, it waits for Play Now.
    let autoplay: Bool
    let onPlay: () -> Void
    let onDismiss: () -> Void
    /// Tied to Play Now (see `focusingPlay`).
    private var playFocus: FocusState<Bool>.Binding?

    public init(next: NextEpisode, countdown: Int, duringCredits: Bool = false, autoplay: Bool = true, onPlay: @escaping () -> Void, onDismiss: @escaping () -> Void) {
        self.next = next
        self.countdown = countdown
        self.duringCredits = duringCredits
        self.autoplay = autoplay
        self.onPlay = onPlay
        self.onDismiss = onDismiss
    }

    public var body: some View {
        HStack(alignment: .center, spacing: Metrics.isTV ? Metrics.space8 : Metrics.space5) {
            ArtworkImage(url: next.stillUrl, aspectRatio: 16 / 9, seed: next.code, cornerRadius: Metrics.radiusSM)
                .frame(width: Metrics.isTV ? 280 : 150)
            VStack(alignment: .leading, spacing: Metrics.space2) {
                if autoplay {
                    Text("Up Next in \(countdown)s", bundle: .module).eyebrowStyle(Theme.accentText)
                } else {
                    Text("Up Next", bundle: .module).eyebrowStyle(Theme.accentText)
                }
                Text(next.name).font(.stHeadline).foregroundStyle(Theme.onArtwork).lineLimit(2)
                Text(next.code).font(.stFootnote).foregroundStyle(Theme.onArtwork.opacity(0.7))
                GlassEffectContainer(spacing: Metrics.space5) {
                    HStack(spacing: Metrics.isTV ? Metrics.space6 : Metrics.space4) {
                        PlayButton(String(localized: "Play Now", bundle: .module), systemImage: "forward.fill", action: onPlay)
                            .focusedIf(playFocus)
                        // One word, kept on one line: the card is narrow beside Play Now.
                        GlassButton(duringCredits ? String(localized: "Dismiss", bundle: .module) : String(localized: "Cancel", bundle: .module), action: onDismiss)
                            .lineLimit(1)
                            .fixedSize()
                    }
                }
                .padding(.top, Metrics.space3)
            }
        }
        .padding(Metrics.isTV ? Metrics.space10 : Metrics.space6)
        // Same liquid glass as the player's other cards.
        .glassEffect(.regular, in: RoundedRectangle(cornerRadius: Metrics.radiusLG, style: .continuous))
        .frame(maxWidth: Metrics.isTV ? 860 : 540)
    }
}

extension UpNextCard {
    /// Ties `focus` to Play Now, so the player can move focus there as the card comes up (Apple TV).
    public func focusingPlay(_ focus: FocusState<Bool>.Binding) -> UpNextCard {
        var card = self
        card.playFocus = focus
        return card
    }
}

private extension View {
    @ViewBuilder func focusedIf(_ focus: FocusState<Bool>.Binding?) -> some View {
        if let focus { focused(focus) } else { self }
    }
}

/// Horizontal list of chapters; tap to jump.
public struct ChaptersRail: View {
    let chapters: [Chapter]
    let position: TimeInterval
    let onSelect: (TimeInterval) -> Void

    public init(chapters: [Chapter], position: TimeInterval, onSelect: @escaping (TimeInterval) -> Void) {
        self.chapters = chapters
        self.position = position
        self.onSelect = onSelect
    }

    public var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: Metrics.space2) {
                ForEach(Array(chapters.enumerated()), id: \.offset) { index, chapter in
                    let current = chapters.last(where: { $0.start <= position })?.startMs == chapter.startMs
                    Button {
                        onSelect(chapter.start)
                    } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(chapter.title ?? String(localized: "Chapter \(index + 1)", bundle: .module)).font(.stCallout.weight(.semibold)).lineLimit(1)
                            Text(Scrubber.format(chapter.start)).font(.stTimecode).opacity(0.7)
                        }
                        .padding(.horizontal, Metrics.space2)
                    }
                    .buttonStyle(.strataGlass)
                    .tint(current ? Theme.apricot : nil)
                }
            }
        }
        .scrollClipDisabled()
    }
}
