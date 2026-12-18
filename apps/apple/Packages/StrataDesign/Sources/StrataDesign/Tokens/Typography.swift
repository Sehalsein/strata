import SwiftUI

/// The type scale, mapped onto Dynamic Type text styles (SF Pro everywhere,
/// SF Mono only for specs and timecodes). tvOS gets the platform's larger sizes
/// for the same styles automatically.
public extension Font {
    /// tvOS hero title. Fixed size by design.
    static let stDisplayTV = Font.system(size: 76, weight: .bold)
    /// Detail-page title.
    static let stDisplay = Font.largeTitle.bold()
    /// Screen title.
    static let stTitle1 = Font.title.bold()
    /// Rail headers on iPad/tvOS, sheet titles.
    static let stTitle2 = Font.title2.weight(.semibold)
    /// Rail headers on iPhone, row titles, buttons.
    static let stHeadline = Font.headline
    static let stBody = Font.body
    /// Metadata rows.
    static let stCallout = Font.callout
    static let stFootnote = Font.footnote
    /// Small uppercase label; pair with `.eyebrowStyle()`.
    static let stEyebrow = Font.caption.weight(.semibold)
    static let stSpec = Font.system(.caption2, design: .monospaced).weight(.semibold)
    static let stTimecode = Font.system(.footnote, design: .monospaced).weight(.medium).monospacedDigit()
}

public extension View {
    /// Tight tracking for display titles.
    func titleTracking() -> some View { tracking(-0.4) }

    /// Uppercase eyebrow label in `ink-3`.
    func eyebrowStyle(_ color: Color = Theme.ink3) -> some View {
        font(.stEyebrow).textCase(.uppercase).tracking(1).foregroundStyle(color)
    }

    /// On tvOS, lets scrolling content run under the side safe area so rails and
    /// hero art bleed to the screen edge; `Metrics.gutter` (80) then provides the inset.
    @ViewBuilder func fullBleedOnTV() -> some View {
        #if os(tvOS)
        ignoresSafeArea(.container, edges: .horizontal)
        #else
        self
        #endif
    }

    /// The rail header style for the current platform.
    @ViewBuilder func railHeaderStyle() -> some View {
        #if os(tvOS)
        // The TV app's size: a quiet label over the cards, not a page title.
        font(.system(size: 34, weight: .semibold)).foregroundStyle(Theme.ink.opacity(0.85))
        #else
        // Bold, as the TV app sets its rail titles: Title 3 on iPhone (20pt), Title 2 on iPad.
        font(Metrics.isPad ? Font.title2.weight(.bold) : Font.title3.weight(.bold)).foregroundStyle(Theme.ink)
        #endif
    }

    /// The "›" after a rail's title: bold, a step smaller than the title, as the TV app's.
    @ViewBuilder func railChevronStyle() -> some View {
        #if os(tvOS)
        font(.stCallout.weight(.bold)).foregroundStyle(Theme.ink3)
        #else
        font(Metrics.isPad ? Font.title3.weight(.bold) : Font.body.weight(.bold)).foregroundStyle(Theme.ink3)
        #endif
    }
}
