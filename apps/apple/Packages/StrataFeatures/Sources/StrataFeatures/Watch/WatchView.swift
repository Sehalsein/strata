import SwiftUI
import AVFoundation
import StrataKit
import StrataDesign
import StrataPlayerUI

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
            Color.clear
                .contentShape(Rectangle())
                .ignoresSafeArea()
                .gesture(
                    TapGesture(count: 2).onEnded { engine.toggleVideoGravity() }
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
            if chromeVisible, !showsStateCard {
                PlayerChrome(engine: engine, onClose: close, onDetails: { showDetails = true },
                             onPiP: pip.isAvailable ? { pip.toggle() } : nil,
                             // Another copy, also while this one is still trying to start.
                             onSources: request.downloadID == nil ? { showSources = true } : nil,
                             onInteraction: { scheduleHide(after: 8) },
                             // Held up while scrubbing: hiding would drop the scrub.
                             onScrubbing: { scrubbing in if scrubbing { hideTask?.cancel() } else { scheduleHide(after: 8) } })
                    .transition(.opacity)
            }

            // Reads the position itself, so the ticks re-render it and not the whole player.
            #if os(tvOS)
            PlaybackPrompts(engine: engine, dismissed: $upNextDismissed, watchingCredits: $watchingCredits, raised: chromeVisible,
                            focus: $promptFocused, onPlay: playNext)
            #else
            PlaybackPrompts(engine: engine, dismissed: $upNextDismissed, watchingCredits: $watchingCredits, raised: chromeVisible, onPlay: playNext)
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
            if chromeVisible { setChrome(false) } else { close() }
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
            // Carries on from where it got to, not from where it started.
            let at = engine.position > 0 ? Int(engine.position * 1000) : request.startMs
            SourcePickerSheet(target: target, title: meta.title, current: engine.session?.candidate.id) { candidate in
                Task { await engine.load(target: target, meta: meta, candidateId: candidate.id, startMs: at) }
            }
        }
        .sheet(isPresented: $showDetails) {
            StreamDetailsPanel(session: engine.session).presentationDetents([.medium])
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
                if engine.nextEpisode?.available == true, !upNextDismissed { playNext() } else { close() }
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
                            Task { await start() }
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

    /// Streams the title, or plays its download from the device.
    private func start() async {
        #if os(iOS)
        if let id = request.downloadID {
            let downloads = DownloadStore.shared
            guard let item = downloads.item(id: id), let file = downloads.fileURL(for: item) else { close(); return }
            await engine.load(offline: item.playResponse(fileURL: file, resumeMs: request.startMs ?? item.positionMs),
                              target: request.target, meta: request.meta)
            return
        }
        #endif
        await engine.load(target: request.target, meta: request.meta, candidateId: request.candidateId, startMs: request.startMs)
    }

    private func playNext() {
        upNextDismissed = false
        watchingCredits = false
        guard let next = engine.nextEpisode else { return }
        let meta = PlaybackMeta(title: request.meta.title, subtitle: String(localized: "S\(next.season) · E\(next.episode) · \(next.name)", bundle: .module), artworkURL: next.stillUrl ?? request.meta.artworkURL, logoURL: request.meta.logoURL)
        Task { await engine.playNext(meta: meta) }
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
    /// on 10 seconds (and show where that landed), down opens the info panel, up shows
    /// the controls. With them up, moving around them keeps them up a while longer.
    private func move(_ direction: MoveCommandDirection) {
        if chromeVisible { scheduleHide(after: 8); return }
        // The error and preparing cards' buttons take left and right for themselves.
        guard !showsStateCard else { return }
        switch direction {
        case .left, .right:
            if engine.duration > 0 { Task { await engine.skip(direction == .left ? -10 : 10) } }
            showChrome()
        case .down: showDetails = true
        default: showChrome()
        }
    }
    #endif

    private func toggleChrome() {
        if chromeVisible { setChrome(false) } else { showChrome() }
    }

    /// The controls' fade. Asked for (a tap, a press), it answers quickly both ways; when
    /// they time out on their own it's slower, so the picture doesn't jump while you watch.
    private func setChrome(_ visible: Bool, timedOut: Bool = false) {
        guard visible != chromeVisible else { return }
        withAnimation(.easeOut(duration: timedOut ? 0.4 : visible ? 0.2 : 0.18)) { chromeVisible = visible }
    }

    private func showChrome(autoHide: Bool = true) {
        setChrome(true)
        if autoHide { scheduleHide() } else { hideTask?.cancel() }
    }

    private func scheduleHide(after seconds: Double = 3.5) {
        hideTask?.cancel()
        guard !voiceOver, !switchControl else { return }
        hideTask = Task { @MainActor in
            try? await Task.sleep(for: .seconds(seconds))
            guard !Task.isCancelled, engine.status == .playing, !showDetails else { return }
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
    private var autoPlayDue: Bool { showsUpNext && outroStart != nil && autoPlayAt < engine.duration - 0.5 && engine.position >= autoPlayAt }

    private var skip: SkipPlan.Skip? {
        guard !showsUpNext, engine.status == .playing || engine.status == .paused else { return nil }
        return plan.skip(at: engine.position)
    }

    var body: some View {
        ZStack {
            if let next = engine.nextEpisode, showsUpNext {
                corner {
                    let card = UpNextCard(next: next, countdown: countdown, duringCredits: outroStart != nil, onPlay: onPlay) {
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
        // Back before the credits (a seek, or the next episode): it comes up afresh there.
        .onChange(of: engine.position < (plan.outroStart ?? .infinity)) { _, before in
            if before {
                shownAt = nil
                watchingCredits = false
            }
        }
        .onChange(of: autoPlayDue) { _, due in if due { onPlay() } }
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
