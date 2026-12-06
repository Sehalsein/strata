import SwiftUI
import StrataDesign
import StrataKit

/// A round glass icon button for player controls.
public struct PlayerIconButton: View {
    let systemImage: String
    let label: String
    let size: Size
    let action: () -> Void

    public enum Size { case regular, large }

    public init(_ label: String, systemImage: String, size: Size = .regular, action: @escaping () -> Void) {
        self.label = label
        self.systemImage = systemImage
        self.size = size
        self.action = action
    }

    public var body: some View {
        Button(action: action) {
            PlayerIcon(systemImage: systemImage, size: size)
        }
        .buttonStyle(.strataGlass)
        .buttonBorderShape(.circle)
        .accessibilityLabel(label)
    }
}

/// A glass button with an icon and a word, for the controls that need saying.
public struct PlayerTextButton: View {
    let title: String
    let systemImage: String
    let action: () -> Void

    public init(_ title: String, systemImage: String, action: @escaping () -> Void) {
        self.title = title
        self.systemImage = systemImage
        self.action = action
    }

    public var body: some View {
        Button(action: action) {
            Label(title, systemImage: systemImage)
                .font(.stCallout.weight(.semibold))
                .padding(.horizontal, Metrics.space1)
                .frame(minHeight: 30)
        }
        .buttonStyle(.strataGlass)
    }
}

struct PlayerIcon: View {
    let systemImage: String
    let size: PlayerIconButton.Size

    var body: some View {
        #if os(tvOS)
        // Small round buttons over the scrubber, like the TV app's player.
        let font: Font = size == .large ? .title : .system(size: 24, weight: .semibold)
        let side: CGFloat = size == .large ? 72 : 36
        #else
        let font: Font = size == .large ? .title.weight(.semibold) : .body.weight(.semibold)
        let side: CGFloat = size == .large ? 52 : 30
        #endif
        Image(systemName: systemImage)
            .font(font)
            .frame(width: side, height: side)
            .contentTransition(.symbolEffect(.replace))
    }
}

/// Audio track picker. Switching re-plans the stream at the current position.
public struct AudioMenu: View {
    @Bindable var engine: PlayerEngine
    public init(engine: PlayerEngine) { self.engine = engine }

    public var body: some View {
        Menu {
            Picker(String(localized: "Audio", bundle: .module), selection: Binding(
                get: { engine.activeAudioIndex ?? -1 },
                set: { index in
                    if let track = engine.audioTracks.first(where: { $0.index == index }) {
                        Task { await engine.selectAudio(track) }
                    }
                }
            )) {
                ForEach(engine.audioTracks) { track in
                    Text(track.displayTitle).tag(track.index)
                }
            }
            .pickerStyle(.inline)
        } label: {
            PlayerIcon(systemImage: "waveform", size: .regular)
        }
        .buttonStyle(.strataGlass)
        .buttonBorderShape(.circle)
        .disabled(engine.audioTracks.count < 2)
        .accessibilityLabel(Text("Audio", bundle: .module))
    }
}

/// Subtitle picker: Off plus every track the player can show (text, and pictures read
/// from the file on the device).
public struct SubtitleMenu: View {
    @Bindable var engine: PlayerEngine
    @AppStorage(CaptionStyle.sizeScaleKey) private var sizeScale = 1.0

    private var delayText: String {
        let d = engine.subtitleDelay
        if d == 0 { return String(localized: "None", bundle: .module) }
        return (d > 0 ? "+" : "−") + abs(d).formatted(.number.precision(.fractionLength(0...2))) + " s"
    }

    private func nudge(_ by: TimeInterval) {
        engine.subtitleDelay = min(5, max(-5, engine.subtitleDelay + by))
    }
    public init(engine: PlayerEngine) { self.engine = engine }

    public var body: some View {
        Menu {
            Picker(String(localized: "Subtitles", bundle: .module), selection: Binding(
                get: { engine.activeSubtitleId ?? "" },
                set: { id in
                    let track = engine.subtitleTracks.first { $0.id == id }
                    Task { await engine.selectSubtitle(track) }
                }
            )) {
                Text("Off", bundle: .module).tag("")
                ForEach(engine.subtitleTracks.filter(\.isShowable)) { track in
                    Text(track.displayTitle).tag(track.id)
                }
            }
            .pickerStyle(.inline)
            if engine.subtitleTracks.contains(where: { !$0.isShowable }) {
                Text("Some picture subtitle tracks only show when the file plays directly on this device.", bundle: .module)
            }
            Picker(String(localized: "Subtitle Size", bundle: .module), selection: $sizeScale) {
                Text("Small", bundle: .module).tag(0.8)
                Text("Default", bundle: .module).tag(1.0)
                Text("Large", bundle: .module).tag(1.25)
                Text("Extra Large", bundle: .module).tag(1.5)
            }
            .pickerStyle(.menu)
            Menu {
                Button { nudge(-0.25) } label: { Label(String(localized: "Earlier (−0.25 s)", bundle: .module), systemImage: "minus") }
                    .disabled(engine.subtitleDelay <= -5)
                Button { nudge(0.25) } label: { Label(String(localized: "Later (+0.25 s)", bundle: .module), systemImage: "plus") }
                    .disabled(engine.subtitleDelay >= 5)
                if engine.subtitleDelay != 0 {
                    Button(String(localized: "Reset", bundle: .module)) { engine.subtitleDelay = 0 }
                }
            } label: {
                Text("Subtitle Delay: \(delayText)", bundle: .module)
            }
        } label: {
            PlayerIcon(systemImage: engine.captionsEnabled ? "captions.bubble.fill" : "captions.bubble", size: .regular)
        }
        .buttonStyle(.strataGlass)
        .buttonBorderShape(.circle)
        .disabled(engine.subtitleTracks.isEmpty)
        .accessibilityLabel(Text("Subtitles", bundle: .module))
    }
}

/// Playback speed picker.
/// Default, Zoomed, or the picture cropped to a film shape.
public struct AspectMenu: View {
    let engine: PlayerEngine
    public init(engine: PlayerEngine) { self.engine = engine }

    public var body: some View {
        Menu {
            Picker(String(localized: "Picture", bundle: .module), selection: Binding(
                get: { engine.pictureMode },
                set: { engine.pictureMode = $0 }
            )) {
                Text("Default", bundle: .module).tag(PictureMode.default)
                Text("Zoomed", bundle: .module).tag(PictureMode.zoomed)
            }
            .pickerStyle(.inline)
            Picker(String(localized: "Aspect Ratio", bundle: .module), selection: Binding(
                get: { engine.pictureMode },
                set: { engine.pictureMode = $0 }
            )) {
                ForEach(AspectRatio.allCases) { ratio in
                    Text(verbatim: "\(ratio.title)  \(ratio.name)").tag(PictureMode.crop(ratio))
                }
            }
            .pickerStyle(.inline)
        } label: {
            PlayerIcon(systemImage: "aspectratio", size: .regular)
        }
        .buttonStyle(.strataGlass)
        .buttonBorderShape(.circle)
        .accessibilityLabel(Text("Aspect Ratio", bundle: .module))
    }
}

public struct SpeedMenu: View {
    @Bindable var engine: PlayerEngine
    public init(engine: PlayerEngine) { self.engine = engine }

    private static let rates: [Float] = [0.75, 1.0, 1.25, 1.5, 2.0]

    public var body: some View {
        Menu {
            Picker(String(localized: "Speed", bundle: .module), selection: $engine.rate) {
                ForEach(Self.rates, id: \.self) { rate in
                    (rate == 1 ? Text("Normal", bundle: .module) : Text("\(Double(rate).formatted())×", bundle: .module)).tag(rate)
                }
            }
            .pickerStyle(.inline)
            Picker(String(localized: "Sleep Timer", bundle: .module), selection: Binding(
                get: { engine.sleepOption },
                set: { engine.setSleepTimer($0) }
            )) {
                ForEach(PlayerEngine.SleepOption.allCases) { option in
                    Text(option.label).tag(option)
                }
            }
            .pickerStyle(.menu)
        } label: {
            PlayerIcon(systemImage: "gauge.with.dots.needle.67percent", size: .regular)
        }
        .buttonStyle(.strataGlass)
        .buttonBorderShape(.circle)
        .accessibilityLabel(Text("Speed", bundle: .module))
    }
}
