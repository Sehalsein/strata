import SwiftUI
import AVFoundation
import StrataKit
import StrataDesign
import StrataPlayerUI
#if os(iOS)
import UIKit
#endif

/// Full-screen player: video, subtitles, glass chrome that hides after 3s,
/// the server's "getting it ready" state, errors, and Up Next for episodes.
struct WatchView: View {
    @Environment(AppServices.self) private var services
    @Environment(\.dismiss) private var dismiss
    let request: WatchRequest

    @State private var chromeVisible = true
    @State private var hideTask: Task<Void, Never>?
    @State private var showDetails = false
    /// "Choose Source" after a source failed to play.
    @State private var showSources = false
    /// Apple TV: swipe down brings the controls up with focus on the track buttons.
    @State private var focusTracks = false
    /// Apple TV: the controls come back with focus on Info, as its card closes.
    @State private var focusInfo = false
    /// The season's episode list.
    @State private var showEpisodes = false
    #if !os(tvOS)
    /// "−10s" / "+10s" after a double tap on either side, adding up while the taps keep coming.
    @State private var skipFlash: SkipFlash?
    @State private var flashTask: Task<Void, Never>?
    /// A vertical drag down the left edge sets the screen's brightness.
    @State private var dragMode: DragMode?
    @State private var brightnessShown: CGFloat?
    @State private var brightnessTask: Task<Void, Never>?
    private struct SkipFlash { var forward: Bool; var seconds: Int }
    private enum DragMode { case brightness(base: CGFloat), ignored }
    #endif
    @State private var upNextDismissed = false
    /// Dismissed over the credits: Up Next waits for the end of the file, as when there are no credit times.
    @State private var watchingCredits = false
    /// Seconds the current load has taken, for saying what's happening when it's slow.
    @State private var loadingSeconds = 0
    @State private var pip = PiPController()
    /// With VoiceOver or Switch Control the controls stay up: hidden, there'd be nothing
    /// to move to but the video.
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOver
    @Environment(\.accessibilitySwitchControlEnabled) private var switchControl
    #if os(tvOS)
    @FocusState private var surfaceFocused: Bool
    /// The skip button or Up Next, which take focus as they come up so a press of select acts on them.
    @FocusState private var promptFocused: Bool
    #endif
    /// Apple TV: a track menu (subtitles, audio…) is open over the controls, which stay up
    /// until it closes: hiding them would close it too.
    @State private var menuOpen = false

    private var engine: PlayerEngine { services.engine }

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            PlayerSurface(engine: engine, pip: pip)
                .ignoresSafeArea()
                .allowsHitTesting(false)

            // The title's artwork while it starts, rather than a black screen.
            if isStarting {
                // Blurred, so a small image does (as the hero's blurred posters). Laid over a
                // screen-sized colour rather than in the stack itself: an image that fills
                // keeps its own proportions, and a wide one would stretch the whole player
                // (and its controls) past the screen's edges.
                Color.black
                    .overlay {
                        RemoteImage(url: (engine.meta ?? request.meta).artworkURL, maxPixel: 320, blur: 12, priority: .userInitiated) { Color.black }
                            .overlay(Color.black.opacity(0.55))
                    }
                    .clipped()
                    .ignoresSafeArea()
                    .allowsHitTesting(false)
                    .transition(.opacity)
            }

            #if !os(tvOS)
            // The video's UIView swallows touches, so taps land on this layer instead.
            GeometryReader { geo in
                Color.clear
                    .contentShape(Rectangle())
                    // Double tap: back 10s on the left third, on 10s on the right, fit / fill in the middle.
                    .gesture(
                        SpatialTapGesture(count: 2).onEnded { doubleTap(atX: $0.location.x, width: geo.size.width) }
                            .exclusively(before: TapGesture().onEnded { toggleChrome() })
                    )
                    // The one thing left on screen when the controls hide: say what it does.
                    .accessibilityElement()
                    .accessibilityLabel(chromeVisible ? Text("Hide controls", bundle: .module) : Text("Show controls", bundle: .module))
                    .accessibilityAddTraits(.isButton)
                    .accessibilityAction { toggleChrome() }
                    // Pinch out to fill the screen, in to see the whole picture (as in Apple's player).
                    .simultaneousGesture(
                        MagnifyGesture().onEnded { value in
                            if value.magnification > 1.1 { engine.videoGravity = .resizeAspectFill }
                            else if value.magnification < 0.9 { engine.videoGravity = .resizeAspect }
                        }
                    )
                    #if os(iOS)
                    // Drag up or down the left edge for brightness. (Volume is left to the
                    // hardware buttons: a drag here would fight the system's own volume HUD.)
                    .simultaneousGesture(
                        DragGesture(minimumDistance: 14)
                            .onChanged { brightnessDrag($0, height: geo.size.height, width: geo.size.width) }
                            .onEnded { _ in endBrightnessDrag() }
                    )
                    #endif
            }
            .ignoresSafeArea()
            gestureFeedback
            #else
            // Remote presses go to the focused view; with the controls hidden this
            // full-screen surface holds focus so select / play-pause / swipes still land.
            // Removed while the controls show, so focus moves to their default (play/pause).
            if !chromeVisible {
                Color.clear
                    .ignoresSafeArea()
                    .focusable()
                    .focused($surfaceFocused)
                    .onTapGesture { showChrome() }
                    .onAppear { surfaceFocused = true }
            }
            #endif

            #if os(iOS)
            // Space, arrows, J/L, M and C with a hardware keyboard (iPad).
            PlayerKeyCommands(engine: engine, onToggleCaptions: toggleCaptions,
                              onToggleFullscreen: { engine.toggleVideoGravity() },
                              onTogglePiP: { if pip.isAvailable { pip.toggle() } })
            #endif

            SubtitleOverlay(engine: engine, raised: chromeVisible)

            stateOverlay

            // The error and preparing cards have their own buttons; the transport over them would clash.
            if chromeVisible, !showsStateCard, showsInfoPanel {
                infoPanel.transition(.opacity)
            } else if chromeVisible, !showsStateCard {
                PlayerChrome(engine: engine, onClose: close, onDetails: openInfo,
                             onPiP: pip.isAvailable ? { pip.toggle() } : nil,
                             // Another copy, also while this one is still trying to start.
                             onSources: request.downloadID == nil ? { showSources = true } : nil,
                             onInteraction: { scheduleHide(after: 8) },
                             // Held up while scrubbing: hiding would drop the scrub.
                             onScrubbing: { scrubbing in if scrubbing { hideTask?.cancel() } else { scheduleHide(after: 8) } },
                             onMenu: { open in
                                 guard open != menuOpen else { return }
                                 menuOpen = open
                                 if open { hideTask?.cancel() } else { scheduleHide(after: 8) }
                             },
                             focusTracks: focusTracks, focusInfo: focusInfo,
                             onEpisodes: isEpisode ? { showEpisodes = true } : nil,
                             onNext: engine.nextEpisode?.available == true ? { playNext() } : nil,
                             info: touchInfoPanel,
                             shareURL: URL(string: "strata://title/\((engine.target ?? request.target).title)"),
                             shareTitle: request.meta.title)
                    .transition(.opacity)
            }

            // Reads the position itself, so the ticks re-render it and not the whole player.
            #if os(tvOS)
            // Away while the Info card is up: the card sits where they would, and a skip
            // button would take focus from it as it came up. Back when the card closes.
            if !showsInfoPanel {
                PlaybackPrompts(engine: engine, dismissed: $upNextDismissed, watchingCredits: $watchingCredits, raised: chromeVisible,
                                focus: $promptFocused, onPlay: playNext)
            }
            #else
            // Away while Info is up, where its buttons are.
            if !showDetails {
                PlaybackPrompts(engine: engine, dismissed: $upNextDismissed, watchingCredits: $watchingCredits, raised: chromeVisible, onPlay: playNext)
            }
            #endif
        }
        .animation(.easeOut(duration: 0.35), value: isStarting)
        .preferredColorScheme(.dark)
        #if os(iOS)
        .statusBarHidden(!chromeVisible)
        .persistentSystemOverlays(.hidden)
        #endif
        #if os(tvOS)
        .onPlayPauseCommand { engine.togglePlay(); showChrome() }
        .onExitCommand {
            if showDetails { closeInfo() } else if chromeVisible { setChrome(false) } else { close() }
        }
        .onMoveCommand(perform: move)
        // A prompt that went away leaves focus nowhere: back to the surface, so the remote still works.
        .onChange(of: promptFocused) { _, focused in if !focused, !chromeVisible { surfaceFocused = true } }
        #endif
        // Turned on mid-film: bring the controls back for good.
        .onChange(of: voiceOver || switchControl) { _, on in if on { showChrome(autoHide: false) } }
        .pickerSheet(isPresented: $showSources) {
            let target = engine.target ?? request.target
            let meta = engine.meta ?? request.meta
            SourcePickerSheet(target: target, title: meta.title, current: engine.session?.candidate.id) { candidate in
                // Carries on from where it got to when the copy is picked.
                let at = engine.target == nil ? request.startMs : engine.resumeMs
                Task { await engine.load(target: target, meta: meta, candidateId: candidate.id, startMs: at) }
            }
        }
        .pickerSheet(isPresented: $showEpisodes) {
            EpisodesPanel(engine: engine, client: services.client, onPick: { play(episode: $0) }, onClose: { showEpisodes = false })
        }
        .onChange(of: showEpisodes) { _, open in
            if open { hideTask?.cancel() } else { scheduleHide(after: 8) }
        }
        #if os(iOS)
        .onAppear { PlayerOrientation.enterPlayer() }
        #endif
        .task {
            if let client = services.client { engine.configure(client: client) }
            await start()
            scheduleHide()
        }
        // Counted afresh at each step, and when the player moves on to another copy.
        .task(id: "\(engine.status == .loading)|\(String(describing: engine.loadingStep))|\(engine.fallbackNote ?? "")") {
            loadingSeconds = 0
            while engine.status == .loading, !Task.isCancelled {
                try? await Task.sleep(for: .seconds(1))
                loadingSeconds += 1
            }
        }
        .onChange(of: engine.status) { _, status in
            if status == .ended {
                if engine.nextEpisode?.available == true, !upNextDismissed, Self.autoplayNext { playNext() } else { close() }
            }
            if status == .paused { showChrome(autoHide: false) } else if status == .playing { scheduleHide() }
        }
        .onDisappear {
            #if os(iOS)
            PlayerOrientation.leavePlayer()
            #endif
            hideTask?.cancel()
            let played = engine.target
            // Only what this view was playing: a quick close-and-replay may have started a
            // newer playback by the time this runs.
            let token = engine.loadToken
            Task {
                await engine.unload(ifCurrent: token)
                await services.titles.progressSaved(played)
            }
        }
    }

    // The "getting it ready" and "can't play" cards: roomier on the TV, where the text is
    // read from across the room and the buttons need space for the focus lift.
    #if os(tvOS)
    private static let cardTextWidth: CGFloat = 640
    private static let cardPadding: CGFloat = Metrics.space10
    private static let cardSpacing: CGFloat = Metrics.space4
    private static let buttonGap: CGFloat = Metrics.space5
    private static let cardTitleFont = Font.system(size: 40, weight: .semibold)
    private static let cardTextFont = Font.system(size: 26)
    private static let cardIconSize: CGFloat = 34
    private static let cardButtonSize: ControlSize = .small
    #else
    private static let cardTextWidth: CGFloat = 420
    private static let cardPadding: CGFloat = Metrics.space8
    private static let cardSpacing: CGFloat = Metrics.space4
    private static let buttonGap: CGFloat = Metrics.space2
    private static let cardTitleFont = Font.stTitle2
    private static let cardTextFont = Font.stCallout
    private static let cardIconSize: CGFloat = 40
    private static let cardButtonSize: ControlSize = .large
    #endif

    /// Nothing to show yet: asking the server, or the first frames on their way.
    private var isStarting: Bool {
        switch engine.status {
        case .idle, .loading, .preparing: true
        default: false
        }
    }

    private var showsStateCard: Bool {
        switch engine.status {
        case .failed, .preparing: true
        default: false
        }
    }

    @ViewBuilder private var stateOverlay: some View {
        switch engine.status {
        case .loading:
            VStack(spacing: Metrics.space4) {
                // With the controls up, their play button shows the spinner instead (iOS).
                #if os(tvOS)
                ProgressView().controlSize(.large).tint(.white)
                #else
                if !chromeVisible { ProgressView().controlSize(.large).tint(.white) }
                #endif
                if !chromeVisible {
                    LoadingTitle(meta: engine.meta ?? request.meta)
                }
                if let loadingCaption {
                    Text(loadingCaption)
                        .font(.stCallout)
                        .foregroundStyle(Theme.onArtwork.opacity(0.8))
                        .multilineTextAlignment(.center)
                        .frame(maxWidth: engine.fallbackNote == nil ? 420 : 640)
                        #if !os(tvOS)
                        // Under the centre controls while they're up, not behind them.
                        .padding(.top, chromeVisible ? 160 : 0)
                        #endif
                        .transition(.opacity)
                }
            }
            .animation(.easeOut(duration: 0.25), value: loadingCaption)
        case .preparing(let status):
            VStack(spacing: Self.cardSpacing) {
                Image(systemName: "arrow.down.circle").font(.system(size: Self.cardIconSize + 4)).foregroundStyle(Theme.warning)
                Text(status.title ?? String(localized: "Getting it ready", bundle: .module)).font(Self.cardTitleFont).foregroundStyle(Theme.onArtwork)
                ProgressBar(status.progress, track: .white.opacity(0.2)).frame(width: 280)
                Text([status.percentText, status.etaText].compactMap { $0 }.joined(separator: " · "))
                    .font(.stFootnote).foregroundStyle(Theme.onArtwork.opacity(0.7))
                Text(status.message ?? String(localized: "It will start playing as soon as it's ready.", bundle: .module))
                    .font(Self.cardTextFont).foregroundStyle(Theme.onArtwork.opacity(0.7)).multilineTextAlignment(.center).frame(maxWidth: Self.cardTextWidth)
                // Why it's getting this copy ready: the first one wouldn't play.
                if let note = engine.fallbackNote {
                    Text(note).font(.stFootnote).foregroundStyle(Theme.warning).multilineTextAlignment(.center).frame(maxWidth: Self.cardTextWidth)
                }
                GlassButton(String(localized: "Close", bundle: .module), size: Self.cardButtonSize, action: close)
            }
            .padding(Self.cardPadding)
            .glassEffect(.regular, in: RoundedRectangle(cornerRadius: Metrics.radiusLG, style: .continuous))
        case .failed(let message):
            VStack(spacing: Self.cardSpacing) {
                Image(systemName: "exclamationmark.triangle.fill").font(.system(size: Self.cardIconSize)).foregroundStyle(Theme.danger)
                Text("Can't play this", bundle: .module).font(Self.cardTitleFont).foregroundStyle(Theme.onArtwork)
                Text(message).font(Self.cardTextFont).foregroundStyle(Theme.onArtwork.opacity(0.75)).multilineTextAlignment(.center).frame(maxWidth: Self.cardTextWidth)
                GlassEffectContainer(spacing: Metrics.space2) {
                    HStack(spacing: Self.buttonGap) {
                        PlayButton(String(localized: "Try Again", bundle: .module), systemImage: "arrow.clockwise", size: Self.cardButtonSize) {
                            Task { await retry() }
                        }
                        // The message often says to pick another source: offer the list here.
                        if request.downloadID == nil {
                            GlassButton(String(localized: "Choose Source", bundle: .module), systemImage: "rectangle.stack", size: Self.cardButtonSize) { showSources = true }
                        }
                        GlassButton(String(localized: "Close", bundle: .module), size: Self.cardButtonSize, action: close)
                    }
                }
                .padding(.top, Self.cardSpacing)
            }
            .padding(Self.cardPadding)
            .glassEffect(.regular, in: RoundedRectangle(cornerRadius: Metrics.radiusLG, style: .continuous))
        default:
            EmptyView()
        }
    }

    /// What a start is doing, as the engine reports each step it goes through (asking the
    /// server, reading the file, connecting, the server's stream, buffering); after a while
    /// on one step, that it's still at it and why. Nothing for the first second, since most
    /// starts are quicker than that. Switching to another copy is said straight away, with why.
    private var loadingCaption: String? {
        if let note = engine.fallbackNote {
            guard loadingSeconds >= 8, let step = engine.loadingStep else { return note }
            return note + " " + step.label
        }
        guard loadingSeconds >= 1, let step = engine.loadingStep else { return nil }
        return loadingSeconds >= 10 ? step.slowLabel : step.label
    }

    /// Try Again: what was playing (by now maybe a later episode or another copy), from where it got to.
    private func retry() async {
        if request.downloadID == nil, engine.target != nil { await engine.retry() } else { await start(resumeMs: engine.resumeMs) }
    }

    /// Streams the title, or plays its download from the device (from `resumeMs`, when trying again).
    private func start(resumeMs: Int? = nil) async {
        #if os(iOS)
        if let id = request.downloadID {
            let downloads = DownloadStore.shared
            guard let item = downloads.item(id: id), let file = downloads.fileURL(for: item) else { close(); return }
            await engine.load(offline: item.playResponse(fileURL: file, resumeMs: resumeMs ?? request.startMs ?? item.positionMs),
                              target: request.target, meta: request.meta)
            return
        }
        #endif
        await engine.load(target: request.target, meta: request.meta, candidateId: request.candidateId, startMs: request.startMs)
    }

    /// "Play next episode automatically" (Settings); on unless turned off.
    static var autoplayNext: Bool { UserDefaults.standard.object(forKey: "strata.autoplayNext") as? Bool ?? true }

    /// A show's episode, as opposed to a movie.
    private var isEpisode: Bool { (engine.target ?? request.target).mediaType == .episode && services.client != nil }

    /// Plays an episode picked from the list, from the start.
    private func play(episode: EpisodeItem) {
        showEpisodes = false
        upNextDismissed = false
        watchingCredits = false
        let target = engine.target ?? request.target
        let meta = PlaybackMeta(title: request.meta.title, subtitle: String(localized: "S\(episode.season) · E\(episode.episode) · \(episode.name)", bundle: .module), artworkURL: episode.stillUrl ?? request.meta.artworkURL, logoURL: request.meta.logoURL)
        Task { await engine.load(target: episode.target(show: target.title), meta: meta, candidateId: nil, startMs: 0) }
    }

    private func playNext() {
        upNextDismissed = false
        watchingCredits = false
        guard let next = engine.nextEpisode else { return }
        let meta = PlaybackMeta(title: request.meta.title, subtitle: String(localized: "S\(next.season) · E\(next.episode) · \(next.name)", bundle: .module), artworkURL: next.stillUrl ?? request.meta.artworkURL, logoURL: request.meta.logoURL)
        Task { await engine.playNext(meta: meta) }
    }

    /// Info: on the TV its card in place of the controls; on iPhone and iPad in the place of
    /// the play buttons and the bar below, under the controls' top bar.
    private func openInfo() {
        hideTask?.cancel()
        withAnimation(.easeOut(duration: 0.25)) { showDetails = true }
    }

    private var showsInfoPanel: Bool {
        #if os(tvOS)
        showDetails
        #else
        false
        #endif
    }

    private func makeInfoPanel() -> PlayerInfoPanel {
        PlayerInfoPanel(engine: engine, client: services.client,
                        onFromBeginning: playFromBeginning,
                        onGoToTitle: goToTitle,
                        onSources: request.downloadID == nil ? { closeInfo(); showSources = true } : nil,
                        onDone: closeInfo,
                        onOpenPerson: { id in open(.person(id)) },
                        onPlayEpisode: { episode in closeInfo(); play(episode: episode) },
                        onOpenTitle: { card in open(card.route) })
    }

    #if os(tvOS)
    @ViewBuilder private var infoPanel: some View { makeInfoPanel() }
    private var touchInfoPanel: PlayerInfoPanel? { nil }
    #else
    @ViewBuilder private var infoPanel: some View { EmptyView() }
    private var touchInfoPanel: PlayerInfoPanel? { showDetails ? makeInfoPanel() : nil }
    #endif

    /// Back to the controls, which then hide as usual.
    private func closeInfo() {
        focusTracks = false
        focusInfo = true
        withAnimation(.easeOut(duration: 0.2)) { showDetails = false }
        scheduleHide(after: 8)
    }

    private func playFromBeginning() {
        upNextDismissed = false
        watchingCredits = false
        withAnimation(.easeOut(duration: 0.2)) { showDetails = false }
        setChrome(false)
        Task { await engine.seek(to: 0, thenPlay: true) }
    }

    /// The movie's or the show's page, in place of the player.
    private func goToTitle() {
        open(.title((engine.target ?? request.target).title))
    }

    /// Leaves the player for a page (the title's, a person's from Cast).
    private func open(_ route: Route) {
        services.coordinator.pendingRoute = route
        close()
    }

    private func close() {
        hideTask?.cancel()
        services.watching = nil
        dismiss()
    }

    /// C: off, or on with the first track that can show.
    private func toggleCaptions() {
        let track = engine.captionsEnabled ? nil : engine.subtitleTracks.first(where: \.isShowable)
        Task { await engine.selectSubtitle(track) }
    }

    #if os(tvOS)
    /// Like the TV app's player: with the controls hidden, left and right skip back and
    /// on 10 seconds (and show where that landed; right twice quickly starts the scrubber's
    /// auto-scrub), down brings up the controls on Audio, up shows
    /// the controls. With them up, moving around them keeps them up a while longer.
    private func move(_ direction: MoveCommandDirection) {
        if chromeVisible { scheduleHide(after: 8); return }
        // The error and preparing cards' buttons take left and right for themselves.
        guard !showsStateCard else { return }
        switch direction {
        case .left, .right:
            if engine.duration > 0 { Task { await engine.skip(direction == .left ? -10 : 10) } }
            // A second click right on the bar this brings up starts the auto-scrub.
            if direction == .right { Scrubber.skippedForward = .now }
            showChrome()
        case .down: focusTracks = true; showChrome()
        default: showChrome()
        }
    }
    #endif

    #if !os(tvOS)
    private func doubleTap(atX x: CGFloat, width: CGFloat) {
        guard width > 0 else { return }
        if x < width / 3 || x > width * 2 / 3 {
            let forward = x > width / 2
            guard engine.duration > 0 else { return }
            Task { await engine.skip(forward ? 10 : -10) }
            // Taps in a row on one side add up, as in the big players.
            let total = (skipFlash?.forward == forward ? skipFlash?.seconds ?? 0 : 0) + 10
            skipFlash = SkipFlash(forward: forward, seconds: total)
            flashTask?.cancel()
            flashTask = Task {
                try? await Task.sleep(for: .milliseconds(900))
                if !Task.isCancelled { withAnimation(.easeOut(duration: 0.2)) { skipFlash = nil } }
            }
        } else {
            engine.toggleVideoGravity()
        }
    }

    /// The "+10s" / brightness readouts, over the picture and under the controls.
    @ViewBuilder private var gestureFeedback: some View {
        ZStack {
            if let flash = skipFlash {
                HStack {
                    if flash.forward { Spacer() }
                    VStack(spacing: Metrics.space1) {
                        Image(systemName: flash.forward ? "goforward" : "gobackward").font(.title)
                        Text(verbatim: "\(flash.forward ? "+" : "−")\(flash.seconds)s").font(.stHeadline).monospacedDigit()
                    }
                    .foregroundStyle(Theme.onArtwork)
                    .padding(Metrics.space5)
                    .background(.black.opacity(0.4), in: Circle())
                    .padding(.horizontal, Metrics.space10)
                    if !flash.forward { Spacer() }
                }
                .transition(.opacity)
            }
            if let level = brightnessShown {
                HStack {
                    VStack(spacing: Metrics.space2) {
                        Image(systemName: "sun.max.fill")
                        Capsule().fill(.white.opacity(0.3)).frame(width: 4, height: 100)
                            .overlay(alignment: .bottom) { Capsule().fill(.white).frame(width: 4, height: 100 * level) }
                    }
                    .foregroundStyle(Theme.onArtwork)
                    .padding(.vertical, Metrics.space3).padding(.horizontal, Metrics.space2)
                    .background(.black.opacity(0.4), in: Capsule())
                    .padding(.leading, Metrics.space6)
                    Spacer()
                }
                .transition(.opacity)
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    #if os(iOS)
    private var screen: UIScreen? {
        (UIApplication.shared.connectedScenes.first { $0 is UIWindowScene } as? UIWindowScene)?.screen
    }

    private func brightnessDrag(_ value: DragGesture.Value, height: CGFloat, width: CGFloat) {
        if dragMode == nil {
            let vertical = abs(value.translation.height) > abs(value.translation.width)
            if vertical, value.startLocation.x < width * 0.15, let screen {
                dragMode = .brightness(base: screen.brightness)
            } else {
                dragMode = .ignored
            }
        }
        guard case .brightness(let base) = dragMode, let screen, height > 0 else { return }
        brightnessTask?.cancel()
        // The whole height of the screen is most of the range, so a short drag nudges it.
        let level = min(1, max(0, base - value.translation.height / (height * 0.7)))
        screen.brightness = level
        brightnessShown = level
    }

    private func endBrightnessDrag() {
        dragMode = nil
        brightnessTask?.cancel()
        brightnessTask = Task {
            try? await Task.sleep(for: .milliseconds(800))
            if !Task.isCancelled { withAnimation(.easeOut(duration: 0.2)) { brightnessShown = nil } }
        }
    }
    #endif
    #endif

    private func toggleChrome() {
        if chromeVisible { setChrome(false) } else { showChrome() }
    }

    /// The controls' fade. Asked for (a tap, a press), it answers quickly both ways; when
    /// they time out on their own it's slower, so the picture doesn't jump while you watch.
    private func setChrome(_ visible: Bool, timedOut: Bool = false) {
        if !visible { focusTracks = false; focusInfo = false }
        guard visible != chromeVisible else { return }
        let fade = Animation.easeOut(duration: timedOut ? 0.4 : visible ? 0.2 : 0.18)
        #if !os(tvOS)
        // Info goes with the controls (a tap on the picture), once they've faded: they come
        // back without it, and Skip Intro and Up Next, which it kept away, come back now.
        if !visible, showDetails {
            withAnimation(fade) { chromeVisible = false } completion: { showDetails = false }
            return
        }
        #endif
        withAnimation(fade) { chromeVisible = visible }
    }

    private func showChrome(autoHide: Bool = true) {
        setChrome(true)
        if autoHide { scheduleHide() } else { hideTask?.cancel() }
    }

    /// A track menu is open, and still has focus (not the skip button or Up Next).
    private var holdsMenu: Bool {
        #if os(tvOS)
        menuOpen && !promptFocused
        #else
        menuOpen
        #endif
    }

    private func scheduleHide(after seconds: Double = 3.5) {
        hideTask?.cancel()
        guard !voiceOver, !switchControl else { return }
        hideTask = Task { @MainActor in
            try? await Task.sleep(for: .seconds(seconds))
            guard !Task.isCancelled, engine.status == .playing, !showDetails, !showEpisodes, !holdsMenu else { return }
            setChrome(false, timedOut: true)
        }
    }
}

/// Over the video, bottom right: "Skip Intro" (recap, credits) while that part plays, and Up
/// Next once the credits start, counting down 10 seconds to the next episode. Credits the
/// story carries on after (a post-credits scene) get "Skip Credits", which lands on the
/// scene, and Up Next waits until it has played. Without credit times, Up Next shows in the
/// last 30 seconds, as before. Its own view because it reads the playhead, which moves
/// several times a second.
private struct PlaybackPrompts: View {
    let engine: PlayerEngine
    /// Up Next turned down: the player closes at the end.
    @Binding var dismissed: Bool
    @Binding var watchingCredits: Bool
    /// Above the controls while they show.
    let raised: Bool
    #if os(tvOS)
    var focus: FocusState<Bool>.Binding
    #endif
    let onPlay: () -> Void

    /// Where in the credits the card came up: the countdown runs from there, in media time,
    /// so pausing holds it.
    @State private var shownAt: TimeInterval?
    /// "Skipped Intro", for a moment after an automatic skip.
    @State private var toast: String?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// In from the side they leave by; a fade alone with Reduce Motion.
    private var promptTransition: AnyTransition { reduceMotion ? .opacity : .move(edge: .trailing).combined(with: .opacity) }

    static let creditsCountdown: TimeInterval = 10
    static let endCardLead: TimeInterval = 30

    private var plan: SkipPlan { engine.skipPlan }
    /// Up Next comes up as the credits start (not when watching them).
    private var outroStart: TimeInterval? { watchingCredits ? nil : plan.outroStart }

    private var showsUpNext: Bool {
        guard !dismissed, engine.nextEpisode?.available == true, engine.duration > 60, engine.status == .playing else { return false }
        if let outroStart { return engine.position >= outroStart }
        return engine.duration - engine.position <= Self.endCardLead
    }

    /// When the next episode starts by itself: 10 seconds after the card came up in the
    /// credits, or the end of the file.
    private var autoPlayAt: TimeInterval {
        guard outroStart != nil, let shownAt else { return engine.duration }
        return min(engine.duration, shownAt + Self.creditsCountdown)
    }

    private var countdown: Int { max(0, Int((autoPlayAt - engine.position).rounded(.up))) }

    /// Up Next's own countdown ran out before the end of the file (the end starts it anyway).
    private var autoPlayDue: Bool { WatchView.autoplayNext && showsUpNext && outroStart != nil && autoPlayAt < engine.duration - 0.5 && engine.position >= autoPlayAt }

    private var skip: SkipPlan.Skip? {
        guard !showsUpNext, engine.status == .playing || engine.status == .paused else { return nil }
        return plan.skip(at: engine.position)
    }

    var body: some View {
        ZStack {
            if let next = engine.nextEpisode, showsUpNext {
                corner {
                    let card = UpNextCard(next: next, countdown: countdown, duringCredits: outroStart != nil, autoplay: WatchView.autoplayNext, onPlay: onPlay) {
                        if outroStart != nil { watchingCredits = true } else { dismissed = true }
                    }
                    #if os(tvOS)
                    card.focusingPlay(focus).onAppear { focus.wrappedValue = true }
                    #else
                    card
                    #endif
                }
                .transition(promptTransition)
            } else if let skip {
                corner {
                    SkipButton(kind: skip.kind) { Task { await engine.seek(to: skip.to) } }
                        #if os(tvOS)
                        .focused(focus)
                        .onAppear { focus.wrappedValue = true }
                        #endif
                }
                .id(skip.from)
                .transition(promptTransition)
            }
        }
        .animation(.smooth(duration: 0.35), value: showsUpNext)
        .animation(.smooth(duration: 0.35), value: skip?.from)
        .onChange(of: showsUpNext) { _, shows in
            if shows, shownAt == nil { shownAt = engine.position }
        }
        // Back after the Info card, which takes these away: Up Next, already due, counts
        // down afresh from here rather than waiting for the end of the file.
        .onAppear {
            if showsUpNext, shownAt == nil { shownAt = engine.position }
        }
        // Back before the credits (a seek, or the next episode): it comes up afresh there.
        .onChange(of: engine.position < (plan.outroStart ?? .infinity)) { _, before in
            if before {
                shownAt = nil
                watchingCredits = false
            }
        }
        .onChange(of: autoPlayDue) { _, due in if due { onPlay() } }
        // "Skip intro automatically": a second after an intro or recap starts (the button shows
        // for that moment), jump past it. Never the credits.
        .task(id: skip?.from) {
            guard let skip, skip.kind == .intro || skip.kind == .recap,
                  UserDefaults.standard.bool(forKey: "strata.autoSkipIntro") else { return }
            try? await Task.sleep(for: .seconds(1))
            guard !Task.isCancelled, engine.status == .playing, let now = self.skip, now.from == skip.from else { return }
            await engine.seek(to: skip.to)
            toast = skip.kind == .intro ? String(localized: "Skipped Intro", bundle: .module) : String(localized: "Skipped Recap", bundle: .module)
            try? await Task.sleep(for: .seconds(2))
            toast = nil
        }
        .overlay(alignment: .topTrailing) {
            if let toast {
                Text(toast)
                    .font(.stCallout.weight(.semibold))
                    .foregroundStyle(Theme.onArtwork)
                    .padding(.horizontal, Metrics.space4).padding(.vertical, Metrics.space2)
                    .glassEffect(.regular, in: .capsule)
                    .padding(Metrics.gutter)
                    .transition(.opacity)
            }
        }
        .animation(.easeOut(duration: 0.2), value: toast)
    }

    private func corner(@ViewBuilder _ content: () -> some View) -> some View {
        VStack {
            Spacer()
            HStack {
                Spacer()
                content()
            }
        }
        .padding(Metrics.gutter)
        .padding(.bottom, raised ? 140 : 0)
    }
}

/// The video, with Picture in Picture attached once a stream is on screen. On Apple TV the
/// engine asks the TV to match the video's frame rate and dynamic range itself.
private struct PlayerSurface: View {
    let engine: PlayerEngine
    let pip: PiPController

    var body: some View {
        #if os(iOS)
        VideoSurface(engine: engine) { layer in pip.attach(playerLayer: layer) }
            .onAppear { pip.onActiveChange = { [engine] active in engine.setPictureInPictureActive(active) } }
        #else
        VideoSurface(engine: engine)
        #endif
    }
}

/// The title on the loading screen: its logo when it has one and the logo loads, else its
/// name. While the logo loads, the name holds its place unseen, so the caption under it
/// doesn't jump.
private struct LoadingTitle: View {
    let meta: PlaybackMeta

    #if os(tvOS)
    private let maxLogo = CGSize(width: 640, height: 200)
    #else
    private let maxLogo = CGSize(width: 320, height: 110)
    #endif

    var body: some View {
        Group {
            if let logoURL = meta.logoURL {
                AsyncImage(url: logoURL, transaction: Transaction(animation: .easeOut(duration: 0.25))) { phase in
                    switch phase {
                    case .success(let image):
                        image.resizable().scaledToFit()
                            .frame(maxWidth: maxLogo.width, maxHeight: maxLogo.height)
                            .shadow(color: .black.opacity(0.35), radius: 12)
                            .transition(.opacity)
                    case .failure: name
                    default: name.hidden()
                    }
                }
            } else {
                name
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(meta.title)
    }

    private var name: some View {
        Text(meta.title)
            .font(.stTitle2)
            .foregroundStyle(Theme.onArtwork)
            .multilineTextAlignment(.center)
            .lineLimit(2)
            .frame(maxWidth: 520)
    }
}
