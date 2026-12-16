import SwiftUI
import AVFoundation
import StrataDesign
import StrataKit

/// The overlay on top of playing video: title, glass transport controls,
/// scrubber and track menus. The caller decides when it's visible.
public struct PlayerChrome: View {
    @Bindable var engine: PlayerEngine
    let onClose: () -> Void
    let onDetails: () -> Void
    let onPiP: (() -> Void)?
    /// Opens the list of copies to play from instead; `nil` for a download.
    let onSources: (() -> Void)?
    let onInteraction: () -> Void
    let onScrubbing: (Bool) -> Void
    /// Apple TV: a track menu (subtitles, audio, speed, picture) opened (true) or closed. The
    /// caller keeps the controls up while one is open: hiding them would take the menu too.
    let onMenu: (Bool) -> Void
    /// Apple TV: the controls come up with focus on the Audio button (swipe down on the remote).
    let focusTracks: Bool
    /// Apple TV: the controls come back with focus on Info, as its card closes.
    let focusInfo: Bool
    /// Opens the season's episode list (episodes only).
    let onEpisodes: (() -> Void)?
    /// Plays the next episode, when there is one to play now.
    let onNext: (() -> Void)?
    /// iPhone and iPad: the Info panel, while it's open, in place of the play buttons and the
    /// bar below (the top bar stays).
    let info: PlayerInfoPanel?
    /// iPhone and iPad: a link to what's playing, for Share beside AirPlay, as the TV app's.
    let shareURL: URL?
    let shareTitle: String

    /// `onInteraction` fires on any touch inside the controls, so the caller can keep
    /// them visible while someone is using them (e.g. a track menu is open).
    public init(engine: PlayerEngine, onClose: @escaping () -> Void, onDetails: @escaping () -> Void, onPiP: (() -> Void)? = nil, onSources: (() -> Void)? = nil, onInteraction: @escaping () -> Void = {}, onScrubbing: @escaping (Bool) -> Void = { _ in }, onMenu: @escaping (Bool) -> Void = { _ in },
                focusTracks: Bool = false, focusInfo: Bool = false, onEpisodes: (() -> Void)? = nil, onNext: (() -> Void)? = nil,
                info: PlayerInfoPanel? = nil, shareURL: URL? = nil, shareTitle: String = "") {
        self.engine = engine
        self.onClose = onClose
        self.onDetails = onDetails
        self.onPiP = onPiP
        self.onSources = onSources
        self.onInteraction = onInteraction
        self.onScrubbing = onScrubbing
        self.onMenu = onMenu
        self.focusTracks = focusTracks
        self.focusInfo = focusInfo
        self.onEpisodes = onEpisodes
        self.onNext = onNext
        self.info = info
        self.shareURL = shareURL
        self.shareTitle = shareTitle
    }

    private var isPlaying: Bool { engine.status == .playing }
    #if os(tvOS)
    @Namespace private var focusScope
    /// Where focus is among the controls; nil while it's elsewhere, as in an open menu.
    @FocusState private var focus: TVFocus?
    private enum TVFocus: Hashable { case scrubber, menu(Int), info, sources, episodes, next }
    #elseif os(iOS)
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    #endif
    #if !os(tvOS)
    /// The top bar's width: a narrow window (iPad Split View) leaves Share out, so Close, the
    /// group and the open volume still fit.
    @State private var topBarWidth: CGFloat = 0
    #endif

    public var body: some View {
        #if os(tvOS)
        tvBody
        #else
        touchBody
        #endif
    }

    #if os(tvOS)
    /// Like the TV app's player: what's playing at the bottom left over the scrubber, the
    /// track buttons above its right end, and the elapsed time with a play / pause glyph
    /// under it. Select on the scrubber plays or pauses; left and right scrub.
    private var tvBody: some View {
        ZStack(alignment: .bottom) {
            LinearGradient(stops: [
                .init(color: .clear, location: 0.4),
                .init(color: .black.opacity(0.45), location: 0.7),
                .init(color: .black.opacity(0.8), location: 1),
            ], startPoint: .top, endPoint: .bottom)
            .ignoresSafeArea()
            .allowsHitTesting(false)

            VStack(alignment: .leading, spacing: Metrics.space4) {
                HStack(alignment: .bottom, spacing: Metrics.space8) {
                    VStack(alignment: .leading, spacing: Metrics.space1) {
                        if let subtitle = engine.meta?.subtitle {
                            Text(subtitle).font(.system(size: 26, weight: .semibold)).opacity(0.85).lineLimit(1)
                        }
                        Text(engine.meta?.title ?? "")
                            .font(.system(size: 50, weight: .bold))
                            .titleTracking()
                            .lineLimit(1)
                            .minimumScaleFactor(0.6)
                        ChapterLabel(engine: engine)
                    }
                    .foregroundStyle(Theme.onArtwork)
                    Spacer(minLength: 0)
                    GlassEffectContainer(spacing: Metrics.space2) {
                        HStack(spacing: Metrics.space4) {
                            AudioMenu(engine: engine).focused($focus, equals: .menu(0))
                                .prefersDefaultFocus(focusTracks, in: focusScope)
                            SubtitleMenu(engine: engine).focused($focus, equals: .menu(1))
                            SpeedMenu(engine: engine).focused($focus, equals: .menu(2))
                            AspectMenu(engine: engine).focused($focus, equals: .menu(3))
                        }
                    }
                }
                PlaybackProgress(engine: engine, isPlaying: isPlaying, onSelect: { engine.togglePlay() }, onScrubbing: onScrubbing)
                    .foregroundStyle(Theme.onArtwork)
                    .prefersDefaultFocus(!focusTracks && !focusInfo, in: focusScope)
                    .focused($focus, equals: .scrubber)
                HStack(spacing: Metrics.space4) {
                    Button(action: onDetails) {
                        Text("Info", bundle: .module).font(.system(size: 26, weight: .semibold)).padding(.horizontal, Metrics.space1)
                    }
                    .buttonStyle(.strataGlass)
                    .controlSize(.small)
                    .prefersDefaultFocus(focusInfo, in: focusScope)
                    .focused($focus, equals: .info)
                    if let onSources {
                        Button(action: onSources) {
                            Text("Change Source", bundle: .module).font(.system(size: 26, weight: .semibold)).padding(.horizontal, Metrics.space1)
                        }
                        .buttonStyle(.strataGlass)
                        .controlSize(.small)
                        .focused($focus, equals: .sources)
                    }
                    if let onEpisodes {
                        Button(action: onEpisodes) {
                            Label { Text("Episodes", bundle: .module) } icon: { Image(systemName: "rectangle.stack.badge.play") }
                                .font(.system(size: 26, weight: .semibold)).padding(.horizontal, Metrics.space1)
                        }
                        .buttonStyle(.strataGlass)
                        .controlSize(.small)
                        .focused($focus, equals: .episodes)
                    }
                    if let onNext {
                        Button(action: onNext) {
                            Label { Text("Next Episode", bundle: .module) } icon: { Image(systemName: "forward.end") }
                                .font(.system(size: 26, weight: .semibold)).padding(.horizontal, Metrics.space1)
                        }
                        .buttonStyle(.strataGlass)
                        .controlSize(.small)
                        .focused($focus, equals: .next)
                    }
                }
                .padding(.top, Metrics.space1)
            }
            // Like the TV app's player: nearly edge to edge, not inside the safe area too.
            .padding(.horizontal, Metrics.gutter)
            .padding(.bottom, Metrics.space10)
            .ignoresSafeArea(edges: [.horizontal, .bottom])
        }
        // The text above takes the artwork colour itself. The buttons only take it as their
        // tint: a foreground style set over them would also hold for the focused button, and
        // keep its label light on the bright platter. As a tint, the system turns it dark there.
        .tint(Theme.onArtwork)
        .focusScope(focusScope)
        .onChange(of: focus) { old, new in
            // A menu's options aren't among the controls: focus going from its button to
            // nowhere here is the menu opening, and coming back is it closing.
            if case .menu = old, new == nil {
                onMenu(true)
            } else if old == nil, new != nil {
                onMenu(false)
            } else if old != nil, new != nil {
                // Moving around the controls is using them: they stay up a while longer.
                onInteraction()
            }
        }
        // Back from the Info card: focus where it was before the card opened.
        .onAppear { if focusInfo { focus = .info } }
        .onDisappear { onMenu(false) }
    }
    #endif

    #if !os(tvOS)
    /// As the TV app's player on iPhone and iPad: close, then Picture in Picture and AirPlay at
    /// the top left, the volume across from them; back, play and forward in the middle; what's
    /// playing at the bottom left, the track menus across from it; the scrubber with its times
    /// either side; and under it the buttons that need words.
    private var touchBody: some View {
        ZStack {
            LinearGradient(stops: [
                .init(color: .black.opacity(0.55), location: 0),
                .init(color: .clear, location: 0.25),
                .init(color: .clear, location: 0.55),
                .init(color: .black.opacity(0.75), location: 1),
            ], startPoint: .top, endPoint: .bottom)
            .ignoresSafeArea()
            .allowsHitTesting(false)
            if info != nil {
                // Info's text reads over any picture, as in Apple's player.
                Color.black.opacity(0.45)
                    .ignoresSafeArea()
                    .allowsHitTesting(false)
                    .transition(.opacity)
            }

            ZStack {
                VStack(spacing: 0) {
                    topBar
                    Spacer(minLength: 0)
                    if let info {
                        info
                            .padding(.bottom, Metrics.space2)
                            .transition(.opacity)
                    } else {
                        bottomBar.transition(.opacity)
                    }
                }
                .padding(.horizontal, Metrics.gutter)
                .padding(.vertical, Metrics.space4)
                // In the middle of the screen, where the picture's middle is, whatever the
                // bars above and below hold (a chapter line, a long title, the scrubber).
                if info == nil {
                    centerControls
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .ignoresSafeArea()
                        .transition(.opacity)
                }
            }
            .simultaneousGesture(TapGesture().onEnded { onInteraction() })
        }
        .foregroundStyle(Theme.onArtwork)
    }

    private var topBar: some View {
        HStack(spacing: Metrics.space3) {
            PlayerIconButton(String(localized: "Close", bundle: .module), systemImage: "xmark", action: onClose)
            PlayerControlGroup {
                if let onPiP { PlayerIconButton(String(localized: "Picture in Picture", bundle: .module), systemImage: "pip.enter", action: onPiP) }
                AirPlayRoutePicker()
                    .frame(width: 30, height: 30)
                    .padding(7)
                    .glassEffect(.clear.interactive(), in: .circle)
                if let shareURL, topBarWidth == 0 || topBarWidth >= 440 {
                    ShareLink(item: shareURL, subject: Text(shareTitle), message: Text(shareTitle)) {
                        PlayerIcon(systemImage: "square.and.arrow.up", size: .regular)
                    }
                    .playerIconStyle()
                    .accessibilityLabel(Text("Share", bundle: .module))
                }
            }
            Spacer(minLength: Metrics.space2)
            #if os(iOS)
            // First to the room left, so its bar narrows only when the window is narrow.
            PlayerVolume(engine: engine)
                .layoutPriority(1)
            #endif
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { topBarWidth = $0 }
    }

    private var centerControls: some View {
        GlassEffectContainer(spacing: Metrics.space2) {
            HStack(spacing: Metrics.space8) {
                PlayerIconButton(String(localized: "Back 10 seconds", bundle: .module), systemImage: "gobackward.10", size: .medium) { Task { await engine.skip(-10) } }
                if isWaiting {
                    // One spinner, in the play button's place, while loading or buffering.
                    ProgressView()
                        .controlSize(.large)
                        .tint(.white)
                        .frame(width: 90, height: 90)
                        .glassEffect(.clear, in: .circle)
                        .accessibilityLabel(Text("Loading", bundle: .module))
                } else {
                    PlayerIconButton(isPlaying ? String(localized: "Pause", bundle: .module) : String(localized: "Play", bundle: .module), systemImage: isPlaying ? "pause.fill" : "play.fill", size: .large) { engine.togglePlay() }
                }
                PlayerIconButton(String(localized: "Forward 10 seconds", bundle: .module), systemImage: "goforward.10", size: .medium) { Task { await engine.skip(10) } }
            }
        }
    }

    private var isWaiting: Bool { engine.isBuffering || engine.status == .loading }

    /// The player is landscape on iPhone (`PlayerOrientation`), so one layout: the title
    /// across from the track menus, the scrubber, then the buttons that need words. A narrow
    /// window (iPad Split View) puts the track menus under the title.
    private var bottomBar: some View {
        VStack(alignment: .leading, spacing: Metrics.space3) {
            if isNarrow {
                nowPlaying(titleLines: 2)
                trackMenus
            } else {
                HStack(alignment: .bottom, spacing: Metrics.space4) {
                    // One line on a phone, so the bar can't grow up into the play button.
                    nowPlaying(titleLines: isShort ? 1 : 2)
                    Spacer(minLength: Metrics.space2)
                    trackMenus
                }
            }
            PlaybackProgress(engine: engine, onScrubbing: onScrubbing)
            wordButtons
        }
    }

    /// A narrow window: too little room for the title beside the track menus.
    private var isNarrow: Bool { topBarWidth > 0 && topBarWidth < 500 }

    /// The episode over the title, and the chapter playing.
    private func nowPlaying(titleLines: Int) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            if let subtitle = engine.meta?.subtitle {
                Text(subtitle).font(.stFootnote.weight(.semibold)).opacity(0.85).lineLimit(1)
            }
            Text(engine.meta?.title ?? "")
                .font(.title2.weight(.bold))
                .lineLimit(titleLines)
                .minimumScaleFactor(titleLines == 1 ? 0.8 : 1)
            ChapterLabel(engine: engine)
        }
    }

    /// A phone (always on its side in the player): little height between the bars and the
    /// play button.
    private var isShort: Bool {
        #if os(iOS)
        verticalSizeClass == .compact
        #else
        false
        #endif
    }

    private var trackMenus: some View {
        PlayerControlGroup {
            SpeedMenu(engine: engine)
            AudioMenu(engine: engine)
            SubtitleMenu(engine: engine)
            AspectMenu(engine: engine)
        }
    }

    /// Info, Change Source, Episodes and Next Episode, in words, as on the TV. In a window
    /// too narrow for them all, they scroll sideways rather than break their words.
    private var wordButtons: some View {
        ViewThatFits(in: .horizontal) {
            wordButtonRow
            ScrollView(.horizontal) { wordButtonRow }
                .scrollIndicators(.hidden)
                .scrollClipDisabled()
        }
    }

    private var wordButtonRow: some View {
        HStack(spacing: Metrics.space2) {
            wordButton(String(localized: "Info", bundle: .module), action: onDetails)
            if let onSources { wordButton(String(localized: "Change Source", bundle: .module), action: onSources) }
            if let onEpisodes { wordButton(String(localized: "Episodes", bundle: .module), action: onEpisodes) }
            if let onNext { wordButton(String(localized: "Next Episode", bundle: .module), action: onNext) }
        }
    }

    private func wordButton(_ title: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.body.weight(.semibold))
                .lineLimit(1)
                .fixedSize()
                .padding(.horizontal, Metrics.space1)
                .frame(minHeight: 30)
        }
        .buttonStyle(.mediaGlass)
    }
    #endif
}

/// The scrubber, in its own view: it reads the playhead, which moves several times a
/// second, so only it redraws on each tick rather than the whole chrome.
private struct PlaybackProgress: View {
    let engine: PlayerEngine
    var isPlaying: Bool? = nil
    var onSelect: (() -> Void)? = nil
    let onScrubbing: (Bool) -> Void
    /// Makes the scrub previews on the device, from a second reader of the playing link.
    @State private var previews = ScrubPreviewProvider()

    var body: some View {
        Scrubber(position: engine.position, duration: engine.duration, chapters: engine.chapters,
                 isPlaying: isPlaying, onSelect: onSelect, preview: preview, onScrubbing: onScrubbing) { target in
            Task { await engine.seek(to: target) }
        }
    }
}

extension PlaybackProgress {
    /// The frame near a time from the playing link; none when there's no session or the
    /// link isn't one AVFoundation reads.
    fileprivate var preview: (TimeInterval) async -> CGImage? {
        { [engine, previews] time in
            guard let session = await engine.session else { return nil }
            return await previews.image(at: time, url: session.url, startOffset: session.startOffset, duration: session.duration)
        }
    }
}

/// The chapter playing, if the file has chapters; on its own for the same reason.
private struct ChapterLabel: View {
    let engine: PlayerEngine

    var body: some View {
        if let chapter = engine.currentChapter?.title {
            Text(chapter).eyebrowStyle(Theme.onArtwork.opacity(0.75))
        }
    }
}
