import SwiftUI

/// The system's Liquid Glass button styles.
public extension PrimitiveButtonStyle where Self == GlassButtonStyle {
    /// The system's Liquid Glass button. On the TV, its clear variant: the default there
    /// reads as a flat grey platter over artwork.
    static var strataGlass: GlassButtonStyle {
        #if os(tvOS)
        .glass(.clear)
        #else
        .glass
        #endif
    }

    /// Liquid Glass's clear variant, for controls over video (the player), as Apple's own
    /// players use it: it shows the picture through it and bends the light at its edge,
    /// where the regular variant reads as a grey disc over a dark scene.
    static var mediaGlass: GlassButtonStyle { .glass(.clear) }
}

public extension Font {
    /// A button's label: the headline, or on the TV a small button's smaller label (the
    /// headline there is 38pt, which a small button can't hold).
    static func buttonLabel(_ size: ControlSize) -> Font {
        #if os(tvOS)
        size == .small || size == .mini ? .system(size: 26, weight: .semibold) : .stHeadline
        #else
        .stHeadline
        #endif
    }
}

public struct PlayButton: View {
    let title: String
    let systemImage: String
    /// Widens the button, like the TV app's hero (`.infinity` to fill the row).
    let maxWidth: CGFloat?
    let size: ControlSize
    /// How far in a resume is (0...1), drawn as a thin bar with the time left beside it,
    /// inside the button (under the label on iPhone and iPad, after it on the TV), so the
    /// page needs no progress row of its own.
    let progress: Double?
    /// Beside the bar, e.g. "2h 52m left".
    let progressLabel: String?
    /// The label's least height, inside the glass's own padding.
    let minHeight: CGFloat
    let action: () -> Void

    /// No `title`: "Play".
    public init(_ title: String? = nil, systemImage: String = "play.fill", maxWidth: CGFloat? = nil, size: ControlSize = Metrics.heroControlSize,
                progress: Double? = nil, progressLabel: String? = nil, minHeight: CGFloat = 30, action: @escaping () -> Void) {
        self.title = title ?? String(localized: "Play", bundle: .module)
        self.systemImage = systemImage
        self.maxWidth = maxWidth
        self.size = size
        self.progress = progress
        self.progressLabel = progressLabel
        self.minHeight = minHeight
        self.action = action
    }

    public var body: some View {
        #if os(tvOS)
        // On the TV, translucent glass like the buttons beside it; focus turns it white,
        // and the label (bar included, it's drawn in the label's colour) turns dark with it.
        Button(action: action) { content }
            .buttonStyle(.strataGlass)
            .tint(Theme.ink)
            .controlSize(size)
        #else
        Button(action: action) { content.foregroundStyle(Theme.onAccent) }
            .buttonStyle(.glassProminent)
            .tint(Theme.apricot)
            .controlSize(size)
        #endif
    }

    #if os(tvOS)
    /// One line on the TV, as tall as the buttons beside it: the label, then the bar and
    /// the time left after it.
    private var content: some View {
        HStack(spacing: Metrics.space3) {
            Label(title, systemImage: systemImage)
                .font(Font.buttonLabel(size))
            if let progress {
                ResumeBar(fraction: progress, height: Self.barHeight)
                    .frame(width: Self.barWidth)
                if let progressLabel {
                    Text(progressLabel).font(Self.timeFont)
                }
            }
        }
        .lineLimit(1)
        .fixedSize()
        .padding(.horizontal, Metrics.space2)
        .frame(minWidth: maxWidth.flatMap { $0.isFinite ? $0 : nil }, maxWidth: maxWidth == .infinity ? .infinity : nil, minHeight: minHeight)
    }

    private static let timeFont = Font.system(size: 26, weight: .semibold).monospacedDigit()
    private static let barHeight: CGFloat = 6
    private static let barWidth: CGFloat = 120
    #else
    private var content: some View {
        VStack(spacing: Self.rowSpacing) {
            Label(title, systemImage: systemImage)
                .font(Font.buttonLabel(size))
                // One line: a longer label ("Resume S1 · E1") widens the button rather
                // than wrapping inside the width it was given.
                .lineLimit(1)
                .fixedSize()
            if progress != nil {
                // Holds the row's size: as wide as the label, or the time plus room for a
                // bar when the time is the wider of the two.
                Text(progressLabel ?? "").font(Self.timeFont).padding(.leading, Self.minBarWidth).hidden()
            }
        }
        .fixedSize()
        .overlay(alignment: .bottom) {
            if let progress {
                // The bar takes whatever the time leaves.
                HStack(spacing: Self.rowSpacing + 2) {
                    ResumeBar(fraction: progress, height: Self.barHeight)
                    if let progressLabel { Text(progressLabel).font(Self.timeFont).fixedSize() }
                }
            }
        }
        .padding(.horizontal, Metrics.space2)
        .frame(minWidth: maxWidth.flatMap { $0.isFinite ? $0 : nil }, maxWidth: maxWidth == .infinity ? .infinity : nil, minHeight: minHeight)
    }

    private static let timeFont = Font.stFootnote.weight(.medium).monospacedDigit()
    private static let barHeight: CGFloat = 3
    private static let minBarWidth: CGFloat = 36
    private static let rowSpacing: CGFloat = 4
    #endif
}

/// The thin bar inside a Resume button, in the label's colour (so on the TV it follows
/// focus, light on glass and dark on white).
private struct ResumeBar: View {
    let fraction: Double
    let height: CGFloat

    var body: some View {
        GeometryReader { geo in
            ZStack(alignment: .leading) {
                Capsule().fill(.primary.opacity(0.3))
                Capsule().fill(.primary)
                    .frame(width: max(height, geo.size.width * min(max(fraction, 0), 1)))
            }
        }
        .frame(height: height)
        .accessibilityHidden(true)
    }
}

/// Full-width primary action for forms (Continue, Sign In). Prominent Liquid Glass in
/// the neutral accent when enabled; the label switches to `ink-3` when disabled so it stays legible.
public struct PrimaryButton: View {
    let title: String
    let isLoading: Bool
    let action: () -> Void
    @Environment(\.isEnabled) private var isEnabled

    public init(_ title: String, isLoading: Bool = false, action: @escaping () -> Void) {
        self.title = title
        self.isLoading = isLoading
        self.action = action
    }

    public var body: some View {
        Button(action: action) {
            Group {
                if isLoading { ProgressView().tint(Theme.onAccent) } else { Text(title) }
            }
            .font(.stHeadline)
            .foregroundStyle(isEnabled ? Theme.onAccent : Theme.ink3)
            .frame(maxWidth: .infinity, minHeight: 30)
        }
        .buttonStyle(.glassProminent)
        .tint(Theme.apricot)
        .controlSize(.large)
    }
}

/// A secondary action floating over artwork or video.
public struct GlassButton: View {
    let title: String
    let systemImage: String?
    let iconOnly: Bool
    let size: ControlSize
    let action: () -> Void

    public init(_ title: String, systemImage: String? = nil, iconOnly: Bool = false, size: ControlSize = Metrics.heroControlSize, action: @escaping () -> Void) {
        self.title = title
        self.systemImage = systemImage
        self.iconOnly = iconOnly
        self.size = size
        self.action = action
    }

    @Environment(\.captionedActions) private var captioned

    public var body: some View {
        if captioned, let systemImage {
            // Icon over a caption, in a row under Play (iPhone detail pages).
            Button(action: action) { ActionCaption(title, systemImage: systemImage) }
                .buttonStyle(CaptionButtonStyle())
        } else {
            standard
        }
    }

    private var standard: some View {
        Button(action: action) {
            Group {
                if let systemImage, iconOnly {
                    Image(systemName: systemImage).accessibilityLabel(title)
                } else if let systemImage {
                    Label(title, systemImage: systemImage)
                } else {
                    Text(title)
                }
            }
            .font(Font.buttonLabel(size))
            .frame(minHeight: 30)
            // "+" to "✓" (My List) morphs rather than swapping.
            .contentTransition(.symbolEffect(.replace))
        }
        .buttonStyle(.strataGlass)
        .controlSize(size)
        .buttonBorderShape(iconOnly ? .circle : .automatic)
        // Glass labels take the tint: ink, so the label reads on clear glass.
        // The system still inverts it for the tvOS focus state.
        .tint(Theme.ink)
    }
}

public extension EnvironmentValues {
    /// Set on a detail page's action row on iPhone: its buttons draw as an icon over a caption.
    @Entry var captionedActions: Bool = false
}

/// An icon over a short caption, one of a row under Play (My List, Rate, More). Each has
/// a set width rather than a share of the row, so a few sit together under Play with
/// room between them instead of spreading to the edges.
public struct ActionCaption<Icon: View>: View {
    /// The most room one takes: about the widest caption ("Reminder Set") and some air.
    public static var width: CGFloat { 88 }

    let title: String
    let icon: Icon

    public init(_ title: String, @ViewBuilder icon: () -> Icon) {
        self.title = title
        self.icon = icon()
    }

    public var body: some View {
        VStack(spacing: 4) {
            icon
                .font(.system(size: 22))
                .frame(height: 28)
                .contentTransition(.symbolEffect(.replace))
            Text(title).font(.caption2.weight(.medium)).lineLimit(1).minimumScaleFactor(0.75)
        }
        .foregroundStyle(Theme.ink)
        .frame(maxWidth: Self.width, minHeight: 52)
        .contentShape(Rectangle())
    }
}

public extension ActionCaption where Icon == Image {
    init(_ title: String, systemImage: String) {
        self.init(title) { Image(systemName: systemImage) }
    }
}

public extension View {
    /// `color`, but `focused` while the control it's in has focus on the TV. The system
    /// lights a focused button or row up (near white; a card, mid grey) and turns its label
    /// dark, except for a colour set on it: that stays, and can't be read there.
    func foregroundStyle(_ color: Color, focused: Color) -> some View {
        modifier(FocusedForeground(color: color, focused: focused))
    }
}

public extension Color {
    /// A label on a control the TV has lit up for focus.
    static var onFocusedControl: Color { .black.opacity(0.85) }
}

private struct FocusedForeground: ViewModifier {
    let color: Color
    let focused: Color
    #if os(tvOS)
    @Environment(\.isFocused) private var isFocused
    #endif

    func body(content: Content) -> some View {
        #if os(tvOS)
        content.foregroundStyle(isFocused ? focused : color)
        #else
        content.foregroundStyle(color)
        #endif
    }
}

/// The press feedback for a captioned action: it dims, with no glass behind it.
public struct CaptionButtonStyle: ButtonStyle {
    public init() {}

    public func makeBody(configuration: Configuration) -> some View {
        configuration.label.opacity(configuration.isPressed ? 0.55 : 1)
    }
}

/// Monospaced technical badge: `2160p`, `HEVC`, `DV`, `EAC3 5.1`.
public struct SpecBadge: View {
    let text: String
    let outlined: Bool

    public init(_ text: String, outlined: Bool = false) {
        self.text = text
        self.outlined = outlined
    }

    public var body: some View {
        Text(text)
            .font(.stSpec)
            .lineLimit(1)
            .fixedSize()
            .foregroundStyle(Theme.ink2)
            .padding(.horizontal, 6)
            .frame(minHeight: 20)
            .background {
                RoundedRectangle(cornerRadius: Metrics.radiusXS, style: .continuous)
                    .fill(outlined ? Color.clear : Theme.surface2)
                    .strokeBorder(outlined ? Theme.hairline : .clear, lineWidth: 1)
            }
    }
}

/// Where a source comes from, in the server's words ("Library", …).
public struct OriginBadge: View {
    let label: String
    public init(_ label: String) { self.label = label }

    public var body: some View {
        Text(label)
            .font(.stSpec)
            .foregroundStyle(Theme.local)
            .padding(.horizontal, 6)
            .frame(minHeight: 20)
            .background(Theme.surface2, in: RoundedRectangle(cornerRadius: Metrics.radiusXS, style: .continuous))
    }
}

public struct ProviderBadge: View {
    let kind: ProviderKind
    public init(_ kind: ProviderKind) { self.kind = kind }

    public var body: some View {
        Label(kind.label, systemImage: kind.systemImage)
            .labelStyle(.titleAndIcon)
            .font(.stSpec)
            .foregroundStyle(kind.color)
            .padding(.horizontal, 6)
            .frame(minHeight: 20)
            .background(Theme.surface2, in: RoundedRectangle(cornerRadius: Metrics.radiusXS, style: .continuous))
    }
}

/// Whether something can play, in plain words with a symbol (never color alone).
public enum Availability: Equatable, Sendable {
    case ready, instant, downloading(Double), download, unavailable, watched

    public var title: String {
        switch self {
        case .ready: String(localized: "Ready", bundle: .module)
        case .instant: String(localized: "Instant", bundle: .module)
        case .downloading(let p): String(localized: "Downloading \(Int(p * 100))%", bundle: .module)
        case .download: String(localized: "Download", bundle: .module)
        case .unavailable: String(localized: "Unavailable", bundle: .module)
        case .watched: String(localized: "Watched", bundle: .module)
        }
    }

    public var systemImage: String {
        switch self {
        case .ready: "play.circle.fill"
        case .watched: "checkmark.circle.fill"
        case .instant: "bolt.fill"
        case .downloading, .download: "arrow.down.circle"
        case .unavailable: "minus.circle"
        }
    }

    public var color: Color {
        switch self {
        case .ready, .instant, .watched: Theme.success
        case .downloading, .download: Theme.warning
        case .unavailable: Theme.ink3
        }
    }
}

public struct AvailabilityLabel: View {
    let availability: Availability
    public init(_ availability: Availability) { self.availability = availability }

    public var body: some View {
        Label(availability.title, systemImage: availability.systemImage)
            .font(.stFootnote.weight(.medium))
            .foregroundStyle(availability.color)
    }
}

/// Profile disc: the profile's picture from its server, or the name's initial on a fill
/// chosen stably per profile (also while the picture loads).
public struct ProfileAvatar: View {
    let name: String
    let seed: String
    let size: CGFloat
    let imageURL: URL?

    public init(name: String, seed: String, size: CGFloat = 96, imageURL: URL? = nil) {
        self.name = name
        self.seed = seed
        self.size = size
        self.imageURL = imageURL
    }

    public var body: some View {
        Circle()
            .fill(Theme.avatarFills[StrataPlaceholder.index(for: seed, count: Theme.avatarFills.count)])
            .frame(width: size, height: size)
            .overlay {
                Text(name.prefix(1).uppercased())
                    .font(.system(size: size * 0.38, weight: .bold))
                    .foregroundStyle(Theme.onAccent)
            }
            .overlay {
                if let imageURL {
                    RemoteImage(url: imageURL, maxPixel: Int(size * 3)) { Color.clear }
                    .frame(width: size, height: size)
                    .clipShape(Circle())
                }
            }
            .accessibilityLabel(name)
    }
}

#if canImport(UIKit)
public extension ProfileAvatar {
    /// The same disc as an image, for places that take only an image: a sidebar tab's
    /// label on the TV draws its icon from an `Image`, not a view. The picture comes
    /// through the shared image cache; without one (or while it fails) it's the initial.
    @MainActor
    static func image(name: String, seed: String, size: CGFloat, imageURL: URL?, scale: CGFloat = 2) async -> UIImage? {
        var picture: UIImage?
        if let imageURL { picture = await ImagePipeline.shared.image(imageURL, maxPixel: Int(size * scale), priority: .userInitiated) }
        let disc = Circle()
            .fill(Theme.avatarFills[StrataPlaceholder.index(for: seed, count: Theme.avatarFills.count)])
            .overlay {
                if let picture {
                    Image(uiImage: picture).resizable().scaledToFill()
                } else {
                    Text(name.prefix(1).uppercased())
                        .font(.system(size: size * 0.42, weight: .bold))
                        .foregroundStyle(Theme.onAccent)
                }
            }
            .frame(width: size, height: size)
            .clipShape(Circle())
        let renderer = ImageRenderer(content: disc)
        renderer.scale = scale
        return renderer.uiImage?.withRenderingMode(.alwaysOriginal)
    }
}
#endif

/// The app's mark: three bands that stack into a play triangle, each one the system's
/// Liquid Glass tinted with the logo's sand, orange and rust, like the app icon (the one
/// place the orange stays: the interface itself is neutral).
public struct StrataMark: View {
    public init() {}

    private static let tints: [Color] = [Color(hex: 0xF7C873), Color(hex: 0xF39256), Color(hex: 0xD2603F)]

    public var body: some View {
        ZStack {
            ForEach(0..<3, id: \.self) { band in
                Color.clear
                    .glassEffect(.regular.tint(Self.tints[band]), in: MarkBand(band: band))
            }
        }
        .aspectRatio(460 / 500, contentMode: .fit)
        .accessibilityHidden(true)
    }
}

/// One band of the mark, in the app icon's geometry (460 × 500 design units from
/// (300, 262)) fitted to the frame, with the icon's rounded corners.
private struct MarkBand: Shape {
    let band: Int

    func path(in rect: CGRect) -> Path {
        let s = min(rect.width / 460, rect.height / 500)
        let origin = CGPoint(x: rect.midX - 230 * s, y: rect.midY - 250 * s)
        func p(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: origin.x + (x - 300) * s, y: origin.y + (y - 262) * s) }
        let points = [
            [p(300, 262), p(552, 399), p(300, 399)],
            [p(300, 443), p(633, 443), p(760, 512), p(633, 581), p(300, 581)],
            [p(300, 625), p(552, 625), p(300, 762)],
        ][band]
        var path = Path()
        path.addLines(points)
        path.closeSubpath()
        return path.strokedPath(StrokeStyle(lineWidth: 16 * s, lineJoin: .round)).union(path)
    }
}
