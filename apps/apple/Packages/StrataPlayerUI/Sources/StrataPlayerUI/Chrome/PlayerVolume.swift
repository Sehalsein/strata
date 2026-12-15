#if os(iOS)
import SwiftUI
import AVFoundation
import MediaPlayer
import StrataDesign

/// The device's volume in a glass capsule, as the TV app's player has it on iPhone and iPad:
/// a slider with no knob, then a speaker that shows the level and mutes the player.
struct PlayerVolume: View {
    let engine: PlayerEngine
    @State private var level = AVAudioSession.sharedInstance().outputVolume

    private var symbol: String {
        if engine.isMuted || level == 0 { return "speaker.slash.fill" }
        if level < 0.34 { return "speaker.wave.1.fill" }
        return level < 0.67 ? "speaker.wave.2.fill" : "speaker.wave.3.fill"
    }

    var body: some View {
        HStack(spacing: Metrics.space2) {
            SystemVolumeSlider()
                .frame(width: 132, height: 30)
                .opacity(engine.isMuted ? 0.4 : 1)
            Button { engine.toggleMute() } label: {
                PlayerIcon(systemImage: symbol, size: .regular)
            }
            .buttonStyle(GroupedIconButtonStyle())
            .accessibilityLabel(engine.isMuted ? Text("Unmute", bundle: .module) : Text("Mute", bundle: .module))
        }
        .padding(.leading, Metrics.space4)
        .padding(.trailing, Metrics.space1)
        .glassEffect(.regular.interactive(), in: .capsule)
        .onReceive(AVAudioSession.sharedInstance().publisher(for: \.outputVolume)) { level = $0 }
    }
}

/// The system's volume slider (the only way an app sets the device's volume), drawn as a thin
/// white bar on a faint track, without the knob.
private struct SystemVolumeSlider: UIViewRepresentable {
    func makeUIView(context: Context) -> MPVolumeView {
        let view = MPVolumeView(frame: .zero)
        view.setVolumeThumbImage(Self.bar(.clear, width: 2), for: .normal)
        view.setMinimumVolumeSliderImage(Self.bar(.white), for: .normal)
        view.setMaximumVolumeSliderImage(Self.bar(UIColor.white.withAlphaComponent(0.3)), for: .normal)
        return view
    }

    func updateUIView(_ uiView: MPVolumeView, context: Context) {}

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
#endif
