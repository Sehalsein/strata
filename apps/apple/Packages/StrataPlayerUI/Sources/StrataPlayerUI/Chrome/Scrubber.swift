import SwiftUI
import StrataDesign
import StrataKit
#if os(tvOS)
import UIKit
#endif

/// Seek bar in media time: buffered and played ranges, chapter ticks, and a
/// time/chapter readout while scrubbing. On iPhone/iPad it drags like the system
/// player's bar: no knob, no bubble, the drag moves the playhead relative to where it
/// was (a touch doesn't jump), and the bar only thickens a little; on tvOS
/// it's focusable and scrubs with the remote (a swipe on the touch surface moves in
/// proportion, left/right clicks by 10 seconds, select commits). A quick second click
/// right sets the playhead moving on by itself at 2×; each click right after that goes
/// up to 3× and 4×, and the next one stops it (as does left, a swipe or select).
public struct Scrubber: View {
    let position: TimeInterval
    let duration: TimeInterval
    let chapters: [Chapter]
    let onScrub: (TimeInterval) -> Void
    /// True while someone is dragging or scrubbing, so the controls can stay up.
    let onScrubbing: (Bool) -> Void
    /// Shown as a play / pause glyph by the elapsed time (the TV's player).
    let isPlaying: Bool?
    /// Select on the bar when not scrubbing (tvOS): play or pause.
    let onSelect: (() -> Void)?
    /// A picture of the title near a time, for above the playhead while scrubbing; `nil` when there are none.
    let preview: ((TimeInterval) async -> CGImage?)?

    @State private var scrubValue: TimeInterval?
    /// The time just committed, shown until playback reports it: the seek runs after the
    /// drag ends, and until it lands the position (and its ticks) still says where it was,
    /// which would snap the bar back and then forward again.
    @State private var committed: TimeInterval?
    /// The latest preview frame; kept while the next one loads, cleared when scrubbing ends.
    @State private var previewImage: CGImage?
    #if !os(tvOS)
    /// Where the playhead was when the current drag started.
    @State private var dragBase: TimeInterval?
    #endif
    #if os(tvOS)
    @FocusState private var focused: Bool
    /// Where a swipe on the touch surface started from: the time, and how far the finger
    /// had already moved when it counted as a swipe.
    @State private var swipeBase: TimeInterval?
    @State private var swipeOrigin: CGFloat = 0
    /// How far a finger can move on the touch surface and still be a click (a click moves
    /// it a few points): past it, a swipe.
    private static let clickSlop: CGFloat = 40
    /// A swipe ends in a move command too: that one shouldn't add 10 seconds on top.
    @State private var swipeEnded = Date.distantPast
    /// A swipe the bar's width across moves this share of the title.
    private static let swipeShare: Double = 0.25
    /// The last click right that moved the playhead 10 seconds, for telling a double click.
    @State private var lastRightClick = Date.distantPast
    /// The auto-scrub's speed: 0 when off, else 2, 3 or 4.
    @State private var autoSpeed = 0
    /// Two clicks right this close together start the auto-scrub.
    private static let doubleClick: TimeInterval = 0.4
    private static let fastestAutoSpeed = 4
    /// Seconds of the title the auto-scrub moves on each second at 2×, 3× and 4×. Each is
    /// more than double the last, so a step up is plain to see: a two-hour film takes
    /// 4 minutes, 90 seconds and 40 seconds to cross.
    private static func autoScrubRate(_ speed: Int) -> TimeInterval {
        switch speed {
        case ..<2: 0
        case 2: 30
        case 3: 80
        default: 180
        }
    }
    /// When the player last skipped on with its controls hidden: that click brings up the
    /// bar, so a second one straight after it, which lands here, starts the auto-scrub too.
    @MainActor public static var skippedForward = Date.distantPast
    #endif

    public init(position: TimeInterval, duration: TimeInterval, chapters: [Chapter] = [],
                isPlaying: Bool? = nil, onSelect: (() -> Void)? = nil,
                preview: ((TimeInterval) async -> CGImage?)? = nil,
                onScrubbing: @escaping (Bool) -> Void = { _ in }, onScrub: @escaping (TimeInterval) -> Void) {
        self.position = position
        self.duration = duration
        self.chapters = chapters
        self.isPlaying = isPlaying
        self.onSelect = onSelect
        self.preview = preview
        self.onScrubbing = onScrubbing
        self.onScrub = onScrub
    }

    private var shown: TimeInterval { scrubValue ?? committed ?? position }
    private var fraction: Double { duration > 0 ? min(max(shown / duration, 0), 1) : 0 }
    private var isActive: Bool {
        #if os(tvOS)
        focused || scrubValue != nil
        #else
        scrubValue != nil
        #endif
    }

    #if os(tvOS)
    private let trackHeight: CGFloat = 7
    #else
    /// Thin at rest and only a little thicker under a finger, as the system bar does.
    private var trackHeight: CGFloat { scrubValue != nil ? 9 : 6 }
    #endif

    public var body: some View {
        rows
            .accessibilityElement()
            .accessibilityLabel(Text("Playback position", bundle: .module))
            .accessibilityValue(Text("\(Self.spoken(position)) of \(Self.spoken(duration))", bundle: .module))
            .accessibilityAdjustableAction { direction in
                onScrub(direction == .increment ? min(duration, position + 10) : max(0, position - 10))
            }
    }

    /// The TV's player: the bar, with the times under it. iPhone and iPad, as their TV app's
    /// player: the elapsed time, the bar and the time left on one line.
    @ViewBuilder private var rows: some View {
        #if os(tvOS)
        VStack(alignment: .leading, spacing: Metrics.space2) {
            bar
            timeRow
        }
        #else
        HStack(spacing: Metrics.space3) {
            Text(Self.format(shown))
            bar
            Text(verbatim: "\u{2212}\(Self.format(max(0, duration - shown)))")
        }
        .font(timeFont)
        .foregroundStyle(Theme.onArtwork.opacity(0.8))
        #endif
    }

    private var bar: some View {
        GeometryReader { geo in
            let w = geo.size.width
            // Every shape keeps the track's height, so nothing drawn here can stretch the bar.
            ZStack(alignment: .leading) {
                Capsule().fill(.white.opacity(0.25)).frame(height: trackHeight)
                Capsule().fill(fill).frame(width: max(trackHeight, w * fraction), height: trackHeight)
                ForEach(Array(chapters.enumerated()), id: \.offset) { _, chapter in
                    if duration > 0, chapter.start > 0, chapter.start < duration {
                        Rectangle().fill(.white.opacity(0.6))
                            .frame(width: 2, height: trackHeight + 4)
                            .offset(x: w * chapter.start / duration - 1)
                    }
                }
                #if os(tvOS)
                Circle().fill(Theme.onArtwork)
                    .frame(width: trackHeight * 2.6, height: trackHeight * 2.6)
                    .shadow(color: .black.opacity(0.3), radius: 4)
                    .offset(x: w * fraction - trackHeight * 1.3)
                    .opacity(isActive ? 1 : 0)
                #endif
            }
            .frame(height: trackHeight)
            // Above the bar, centred on the playhead and kept on screen. An overlay, so it
            // can't size the bar: in the stack it stretched the track to its own height.
            .overlay(alignment: .bottomLeading) {
                if let scrubValue, previewImage != nil || Self.alwaysShowsReadout {
                    preview(scrubValue)
                        .fixedSize()
                        .alignmentGuide(.leading) { $0.width / 2 }
                        .offset(x: min(max(Self.previewHalfWidth, w * fraction), max(Self.previewHalfWidth, w - Self.previewHalfWidth)),
                                y: -(trackHeight + Metrics.space3))
                        .allowsHitTesting(false)
                }
            }
            .frame(maxHeight: .infinity)
            // Only the start and end of a drag animate (the bar's thickness); the
            // playhead itself follows the finger without lag.
            .animation(.snappy(duration: 0.2), value: scrubValue != nil)
            .contentShape(Rectangle())
            #if os(tvOS)
            .background(RemotePan(isEnabled: focused && duration > 0) { travel in swiped(travel, width: w) })
            #else
            .gesture(
                DragGesture(minimumDistance: 0)
                    .onChanged { g in
                        guard duration > 0 else { return }
                        let base = dragBase ?? position
                        dragBase = base
                        let moved = Double(g.translation.width / max(w, 1)) * duration
                        scrubValue = min(duration, max(0, base + moved))
                    }
                    .onEnded { g in
                        // A touch that didn't move leaves playback where it was.
                        if let scrubValue, abs(g.translation.width) > 1 { commit(scrubValue) }
                        dragBase = nil
                        scrubValue = nil
                    }
            )
            #endif
        }
        .frame(height: trackHeight * 3)
        #if os(tvOS)
        .focusable()
        .focused($focused)
        .onMoveCommand { direction in
            guard duration > 0, swipeBase == nil, Date.now.timeIntervalSince(swipeEnded) > 0.3 else { return }
            let step: TimeInterval = 10
            let base = scrubValue ?? position
            switch direction {
            case .left:
                // Left stops the auto-scrub where it got to; otherwise back 10 seconds.
                forgetRightClick()
                if autoSpeed > 0 { autoSpeed = 0 } else { scrubValue = max(0, base - step) }
            case .right:
                if autoSpeed > 0 {
                    // 2×, 3×, 4×, then stopped, the preview held there for select.
                    autoSpeed = autoSpeed < Self.fastestAutoSpeed ? autoSpeed + 1 : 0
                } else if Date.now.timeIntervalSince(max(lastRightClick, Self.skippedForward)) < Self.doubleClick {
                    forgetRightClick()
                    scrubValue = base
                    autoSpeed = 2
                } else {
                    lastRightClick = .now
                    scrubValue = min(duration, base + step)
                }
            default: break
            }
        }
        .onTapGesture {
            forgetRightClick()
            autoSpeed = 0
            if let scrubValue { commit(scrubValue) } else { onSelect?() }
            scrubValue = nil
        }
        .onChange(of: focused) { _, isFocused in
            if !isFocused { autoSpeed = 0; scrubValue = nil; swipeBase = nil; forgetRightClick() }
        }
        // Moves the preview on while the auto-scrub runs, by the time that's passed.
        .task(id: autoSpeed) {
            guard autoSpeed > 0 else { return }
            var last = Date.now
            while !Task.isCancelled, autoSpeed > 0 {
                try? await Task.sleep(for: .milliseconds(50))
                guard !Task.isCancelled, let from = scrubValue else { break }
                let now = Date.now
                let next = from + Self.autoScrubRate(autoSpeed) * now.timeIntervalSince(last)
                last = now
                scrubValue = min(duration, next)
                // The end: stop there, for select to take it or left to come back.
                if next >= duration { autoSpeed = 0 }
            }
        }
        #endif

        .onChange(of: scrubValue != nil) { _, scrubbing in
            onScrubbing(scrubbing)
            if !scrubbing { previewImage = nil }
        }
        // The frame for the 5-second stretch the playhead is in, asked for once it rests a
        // moment; a newer time cancels this task, and with it the read.
        .task(id: scrubValue.map { Int($0 / previewStretch) }) {
            guard let preview, let target = scrubValue else { return }
            try? await Task.sleep(for: .milliseconds(60))
            guard !Task.isCancelled else { return }
            if let image = await preview(target), !Task.isCancelled, scrubValue != nil { previewImage = image }
        }
        // Playback has reached the committed time (a seek can land on a keyframe a few
        // seconds off): follow it again.
        .onChange(of: position) { _, now in
            if let committed, abs(now - committed) < 5 { self.committed = nil }
        }
        // A seek that never reports (refused, or the stream restarted elsewhere) lets go.
        .task(id: committed) {
            guard committed != nil else { return }
            try? await Task.sleep(for: .seconds(4))
            if !Task.isCancelled { committed = nil }
        }
    }

    #if os(tvOS)
    /// The elapsed time with the play state, and the time left.
    private var timeRow: some View {
        HStack(spacing: Metrics.space2) {
            Text(Self.format(shown))
            // The play state, and while the auto-scrub runs, fast-forward and its speed
            // ("⏩ 2×"), the way players show a fast-forward.
            HStack(spacing: Metrics.space1) {
                if let stateSymbol {
                    Image(systemName: stateSymbol)
                        .contentTransition(.symbolEffect(.replace))
                }
                if let speed = autoScrubSpeed {
                    Text(verbatim: "\(speed)×")
                        .contentTransition(.numericText())
                }
            }
            .accessibilityHidden(true)
            Spacer()
            // Time left, with a minus sign as Apple's players show it.
            Text(verbatim: "\u{2212}\(Self.format(max(0, duration - shown)))")
        }
        .font(timeFont)
        .foregroundStyle(Theme.onArtwork.opacity(0.8))
    }
    #endif

    /// The stretch of the title one preview frame stands for: wider while the auto-scrub
    /// runs, so each frame has time to come in before the playhead has moved past it.
    private var previewStretch: TimeInterval {
        #if os(tvOS)
        autoSpeed > 0 ? Self.autoScrubRate(autoSpeed) : 5
        #else
        5
        #endif
    }

    /// Seeks there, holding the bar on that time until playback gets there too.
    private func commit(_ value: TimeInterval) {
        committed = value
        onScrub(value)
    }

    #if os(tvOS)
    /// A swipe on the touch surface moves the preview in proportion to how far it went;
    /// the preview stays when the finger lifts, for select to commit (as the clicks do).
    private func swiped(_ travel: CGFloat?, width: CGFloat) {
        guard let travel else {
            if swipeBase != nil { swipeEnded = .now }
            swipeBase = nil
            return
        }
        if swipeBase == nil {
            // A click moves the finger a few points: that's the click (move command), not
            // a swipe, so it neither moves the preview nor holds back the click.
            guard abs(travel) > Self.clickSlop else { return }
            // A real swipe: it stops the auto-scrub, and a click after it starts afresh.
            autoSpeed = 0
            forgetRightClick()
            swipeOrigin = travel
        }
        let base = swipeBase ?? scrubValue ?? position
        swipeBase = base
        // From where it counted as a swipe, so the preview doesn't jump by the slop.
        let seconds = Double((travel - swipeOrigin) / max(width, 1)) * duration * Self.swipeShare
        scrubValue = min(duration, max(0, base + seconds))
    }

    /// Anything but a second click right (left, select, a swipe, leaving the bar) means
    /// the next click right is a single one again, not the second of a double click.
    private func forgetRightClick() {
        lastRightClick = .distantPast
        Self.skippedForward = .distantPast
    }
    #endif

    /// The auto-scrub's speed while it runs, for the time row; nil when it's off.
    private var autoScrubSpeed: Int? {
        #if os(tvOS)
        autoSpeed > 0 ? autoSpeed : nil
        #else
        nil
        #endif
    }

    /// The time row's play-state symbol: fast-forward while the auto-scrub runs, else
    /// play or pause, all in the same ring so one morphs into the other.
    private var stateSymbol: String? {
        if autoScrubSpeed != nil { return "forward.circle" }
        guard let isPlaying else { return nil }
        return isPlaying ? "pause.circle" : "play.circle"
    }

    /// Small and tabular on the TV, like its player's; the footnote timecode elsewhere.
    private var timeFont: Font {
        #if os(tvOS)
        .system(size: 24, weight: .semibold, design: .monospaced).monospacedDigit()
        #else
        .stTimecode
        #endif
    }

    /// The played part: white on the TV, like its player; the neutral accent elsewhere.
    private var fill: Color {
        #if os(tvOS)
        Theme.onArtwork
        #else
        Theme.apricot
        #endif
    }

    #if os(tvOS)
    /// The TV always has its time bubble; elsewhere the bar shows one only with a frame.
    private static let alwaysShowsReadout = true
    private static let frameWidth: CGFloat = 320
    /// Room inside the glass, so both lines sit well clear of the capsule's round ends.
    private static let readoutPadding = EdgeInsets(top: Metrics.space3, leading: Metrics.space6,
                                                   bottom: Metrics.space3, trailing: Metrics.space6)
    #else
    private static let alwaysShowsReadout = false
    private static let frameWidth: CGFloat = 168
    private static let readoutPadding = EdgeInsets(top: Metrics.space2, leading: Metrics.space3,
                                                   bottom: Metrics.space2, trailing: Metrics.space3)
    #endif

    private func preview(_ seconds: TimeInterval) -> some View {
        VStack(spacing: Metrics.space2) {
            if let previewImage {
                Image(decorative: previewImage, scale: 1)
                    .resizable()
                    .aspectRatio(contentMode: .fit)
                    .frame(width: Self.frameWidth)
                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(.white.opacity(0.35), lineWidth: 1))
                    .shadow(color: .black.opacity(0.35), radius: 8, y: 2)
            }
            VStack(spacing: 2) {
                if let title = chapters.last(where: { $0.start <= seconds })?.title {
                    Text(title).font(.stFootnote).lineLimit(1).frame(maxWidth: Self.previewHalfWidth * 2 - Self.readoutPadding.leading - Self.readoutPadding.trailing)
                }
                Text(Self.format(seconds)).font(.stTimecode).lineLimit(1)
            }
            .foregroundStyle(Theme.onArtwork)
            .padding(Self.readoutPadding)
            .modifier(PreviewBackground(onFrame: previewImage != nil))
        }
    }

    /// About half the preview's width, to keep it from running off either end.
    private static var previewHalfWidth: CGFloat { previewImageHalf }
    private static var previewImageHalf: CGFloat { max(110, frameWidth / 2) }

    /// Glass behind the readout; with a frame above it the time sits plain, under the picture.
    private struct PreviewBackground: ViewModifier {
        let onFrame: Bool
        func body(content: Content) -> some View {
            #if os(tvOS)
            content.glassEffect(.regular, in: .capsule)
            #else
            content.shadow(color: .black.opacity(0.5), radius: 3)
            #endif
        }
    }

    /// "1:02:03", or "4:05" under an hour, in the locale's digits and separators.
    public static func format(_ t: TimeInterval) -> String {
        let duration = Duration.seconds(t.isFinite ? max(0, Int(t)) : 0)
        return duration.formatted(.time(pattern: t >= 3600 ? .hourMinuteSecond : .minuteSecond))
    }

    /// "1 hour, 2 minutes, 3 seconds", for VoiceOver.
    static func spoken(_ t: TimeInterval) -> String {
        Duration.seconds(t.isFinite ? max(0, Int(t)) : 0)
            .formatted(.units(allowed: [.hours, .minutes, .seconds], width: .wide))
    }
}

#if os(tvOS)
/// Swipes on the Siri Remote's touch surface, for scrubbing in proportion to the swipe.
/// The remote's touches go to the window, not to SwiftUI's focused view, so the pan
/// sits on the window while this (empty) view is on screen and only acts while enabled.
private struct RemotePan: UIViewRepresentable {
    let isEnabled: Bool
    /// The swipe's horizontal travel so far; `nil` when it ends.
    let onChange: (CGFloat?) -> Void

    func makeUIView(context: Context) -> Host { Host() }

    func updateUIView(_ view: Host, context: Context) {
        view.onChange = onChange
        view.pan.isEnabled = isEnabled
    }

    static func dismantleUIView(_ view: Host, coordinator: ()) {
        view.pan.view?.removeGestureRecognizer(view.pan)
    }

    final class Host: UIView, UIGestureRecognizerDelegate {
        let pan = UIPanGestureRecognizer()
        var onChange: (CGFloat?) -> Void = { _ in }

        init() {
            super.init(frame: .zero)
            isUserInteractionEnabled = false
            pan.allowedTouchTypes = [NSNumber(value: UITouch.TouchType.indirect.rawValue)]
            // Clicks and the focus engine's own swipes carry on as before.
            pan.cancelsTouchesInView = false
            pan.delegate = self
            pan.addTarget(self, action: #selector(panned))
        }

        required init?(coder: NSCoder) { fatalError() }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            pan.view?.removeGestureRecognizer(pan)
            window?.addGestureRecognizer(pan)
        }

        @objc private func panned(_ pan: UIPanGestureRecognizer) {
            switch pan.state {
            case .began, .changed: onChange(pan.translation(in: pan.view).x)
            default: onChange(nil)
            }
        }

        func gestureRecognizer(_ g: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }
    }
}
#endif
