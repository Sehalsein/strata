#if os(iOS)
import SwiftUI
import AVFoundation
import MediaPlayer
import StrataDesign

/// The volume, as the TV app's player has it on iPhone and iPad: a round glass button with
/// the speaker, that grows into a capsule with the device's volume when tapped. Open, the
/// speaker mutes and unmutes the player, and the bar sets the volume (dragging it also
/// unmutes). It goes back to a circle a few seconds after the last touch.
struct PlayerVolume: View {
    let engine: PlayerEngine
    @State private var level = AVAudioSession.sharedInstance().outputVolume
    @State private var open = false
    @State private var touching = false
    @State private var closeTask: Task<Void, Never>?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var symbol: String {
        if engine.isMuted || level == 0 { return "speaker.slash.fill" }
        if level < 0.34 { return "speaker.wave.1.fill" }
        return level < 0.67 ? "speaker.wave.2.fill" : "speaker.wave.3.fill"
    }

    private var motion: Animation { reduceMotion ? .easeInOut(duration: 0.2) : .bouncy(duration: 0.4, extraBounce: 0.05) }

    var body: some View {
        HStack(spacing: Metrics.space2) {
            if open {
                SystemVolumeSlider { down in
                    touching = down
                    if down {
                        closeTask?.cancel()
                        if engine.isMuted { engine.toggleMute() }
                    } else {
                        closeLater()
                    }
                }
                // Narrower in a narrow window, rather than pushing the bar off the screen.
                .frame(minWidth: 44, maxWidth: 132)
                .frame(height: 30)
                .opacity(engine.isMuted ? 0.4 : 1)
                .transition(.opacity.combined(with: .scale(scale: 0.4, anchor: .trailing)))
            }
            Button {
                if open {
                    engine.toggleMute()
                } else {
                    withAnimation(motion) { open = true }
                }
                closeLater()
            } label: {
                PlayerIcon(systemImage: symbol, size: .regular)
            }
            .buttonStyle(GroupedIconButtonStyle())
            .accessibilityLabel(open
                ? (engine.isMuted ? Text("Unmute", bundle: .module) : Text("Mute", bundle: .module))
                : Text("Volume", bundle: .module))
        }
        // Round while closed: the speaker's own room on every side, as a round glass button.
        .padding(.leading, open ? Metrics.space4 : 0)
        .padding(.trailing, open ? Metrics.space1 : 0)
        .clipShape(.capsule)
        .glassEffect(.clear.interactive(), in: .capsule)
        .onReceive(AVAudioSession.sharedInstance().publisher(for: \.outputVolume)) { new in
            level = new
            // The side buttons keep it open while they change the volume (a finger on the
            // bar already does).
            if open, !touching { closeLater() }
        }
        .onDisappear { closeTask?.cancel() }
    }

    private func closeLater() {
        closeTask?.cancel()
        closeTask = Task { @MainActor in
            try? await Task.sleep(for: .seconds(4))
            guard !Task.isCancelled else { return }
            withAnimation(motion) { open = false }
        }
    }
}

/// The system's volume slider (the only way an app sets the device's volume), drawn as a thin
/// white bar on a faint track without the knob, in the middle of its box. A touch anywhere on
/// it sets the volume there and follows the finger, rather than only a drag that starts on
/// the knob (which this bar doesn't show). `onTouch` says when a touch starts and ends.
private struct SystemVolumeSlider: UIViewRepresentable {
    let onTouch: (Bool) -> Void

    func makeUIView(context: Context) -> VolumeBar {
        let view = VolumeBar(frame: .zero)
        view.setVolumeThumbImage(Self.bar(.clear, width: 2), for: .normal)
        view.setMinimumVolumeSliderImage(Self.bar(.white), for: .normal)
        view.setMaximumVolumeSliderImage(Self.bar(UIColor.white.withAlphaComponent(0.3)), for: .normal)
        view.onTouch = onTouch
        return view
    }

    func updateUIView(_ uiView: VolumeBar, context: Context) {
        uiView.onTouch = onTouch
    }

    /// A rounded bar that stretches between its ends.
    private static func bar(_ color: UIColor, width: CGFloat = 12) -> UIImage {
        let height: CGFloat = 6
        let image = UIGraphicsImageRenderer(size: CGSize(width: width, height: height)).image { _ in
            color.setFill()
            UIBezierPath(roundedRect: CGRect(x: 0, y: 0, width: width, height: height), cornerRadius: height / 2).fill()
        }
        let cap = min(width / 2, height / 2)
        return image.resizableImage(withCapInsets: UIEdgeInsets(top: 0, left: cap, bottom: 0, right: cap))
    }
}

/// `MPVolumeView`, with its slider filling the whole view (so the bar sits in its middle, not
/// at the top), no AirPlay button (the player has its own) and touches taken by the view.
private final class VolumeBar: MPVolumeView {
    var onTouch: ((Bool) -> Void)?

    override init(frame: CGRect) {
        super.init(frame: frame)
        let press = UILongPressGestureRecognizer(target: self, action: #selector(pressed(_:)))
        press.minimumPressDuration = 0
        addGestureRecognizer(press)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    override func volumeSliderRect(forBounds bounds: CGRect) -> CGRect { bounds }
    override func routeButtonRect(forBounds bounds: CGRect) -> CGRect { .zero }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard let slider else { return }
        slider.frame = bounds
        // The press below moves it, from wherever the touch lands.
        slider.isUserInteractionEnabled = false
    }

    private var slider: UISlider? { Self.slider(in: self) }

    private static func slider(in view: UIView) -> UISlider? {
        for sub in view.subviews {
            if let slider = sub as? UISlider { return slider }
            if let slider = slider(in: sub) { return slider }
        }
        return nil
    }

    @objc private func pressed(_ press: UILongPressGestureRecognizer) {
        switch press.state {
        case .began, .changed:
            if press.state == .began { onTouch?(true) }
            guard let slider else { return }
            let track = slider.trackRect(forBounds: slider.bounds)
            guard track.width > 0 else { return }
            let fraction = min(max((press.location(in: slider).x - track.minX) / track.width, 0), 1)
            slider.setValue(slider.minimumValue + Float(fraction) * (slider.maximumValue - slider.minimumValue), animated: false)
            // What the slider sends when dragged: the volume view sets the device's volume.
            slider.sendActions(for: .valueChanged)
        default:
            onTouch?(false)
        }
    }
}
#endif
