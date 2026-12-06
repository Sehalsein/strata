import SwiftUI
import StrataDesign
import StrataKit

/// The current season's episodes, with the one playing marked; picking one plays it.
public struct EpisodesPanel: View {
    let engine: PlayerEngine
    let client: StrataClient?
    let onPick: (EpisodeItem) -> Void
    let onClose: () -> Void

    @State private var season: SeasonDetail?
    @State private var failed = false

    public init(engine: PlayerEngine, client: StrataClient?, onPick: @escaping (EpisodeItem) -> Void, onClose: @escaping () -> Void) {
        self.engine = engine
        self.client = client
        self.onPick = onPick
        self.onClose = onClose
    }

    private var target: PlaybackTarget? { engine.target }

    public var body: some View {
        NavigationStack {
            Group {
                if let season {
                    ScrollViewReader { proxy in
                        ScrollView {
                            LazyVStack(spacing: Metrics.isTV ? Metrics.space6 : Metrics.space2) {
                                #if os(tvOS)
                                header(season)
                                #endif
                                ForEach(season.episodes) { episode in
                                    let current = isCurrent(episode)
                                    // The playing episode stays focusable on tvOS (just closes), so focus never gets stuck.
                                    Button { current ? onClose() : onPick(episode) } label: { row(episode, current: current) }
                                        .buttonStyle(EpisodeRowStyle(current: current))
                                        #if os(tvOS)
                                        .focusEffectDisabled() // our own ring; the system lift pushed the thumbnail into the text
                                        #endif
                                        .disabled(episode.isUpcoming)
                                        .accessibilityAddTraits(current ? .isSelected : [])
                                        .id(episode.id)
                                }
                            }
                            .frame(maxWidth: Metrics.isTV ? 1400 : .infinity)
                            .frame(maxWidth: .infinity)
                            .padding(.horizontal, Metrics.isTV ? Metrics.space12 : Metrics.space4)
                            .padding(.vertical, Metrics.isTV ? Metrics.space12 : Metrics.space3)
                        }
                        // Open on the episode that's playing, with a little of the one before it.
                        .onAppear {
                            if let now = season.episodes.first(where: isCurrent) {
                                proxy.scrollTo(now.id, anchor: .top)
                            }
                        }
                    }
                } else if failed {
                    VStack(spacing: Metrics.space3) {
                        Image(systemName: "exclamationmark.triangle").font(.title2).foregroundStyle(.secondary)
                        Text("Couldn't load the episodes.", bundle: .module).foregroundStyle(.secondary)
                        Button { failed = false; Task { await load() } } label: { Text("Try Again", bundle: .module) }
                            .buttonStyle(.bordered)
                    }
                } else {
                    ProgressView()
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            #if os(tvOS)
            // A solid backdrop: the video behind it shouldn't show through the list.
            .background(Color.black.opacity(0.92).ignoresSafeArea())
            #else
            .navigationTitle(title)
            #endif
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(action: onClose) { Text("Done", bundle: .module) }
                }
            }
            #endif
        }
        .preferredColorScheme(.dark)
        #if !os(tvOS)
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationBackground(.regularMaterial)
        #endif
        .task { await load() }
    }

    #if os(tvOS)
    private func header(_ season: SeasonDetail) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text(season.name).font(.stTitle2).foregroundStyle(Theme.ink)
            Text("\(season.episodes.count) episodes", bundle: .module).font(.stCallout).foregroundStyle(.secondary)
            Spacer()
        }
        .padding(.bottom, Metrics.space6)
        .padding(.horizontal, Metrics.space2)
    }
    #endif

    private var title: Text {
        guard let season else { return Text("Episodes", bundle: .module) }
        let count = season.episodes.count
        return Text("\(season.name) · \(count) episodes", bundle: .module)
    }

    private func isCurrent(_ episode: EpisodeItem) -> Bool {
        episode.season == target?.season && episode.episode == target?.episode
    }

    private func row(_ episode: EpisodeItem, current: Bool) -> some View {
        HStack(alignment: .top, spacing: Metrics.isTV ? Metrics.space10 : Metrics.space3) {
            ArtworkImage(url: episode.stillUrl, aspectRatio: 16 / 9, seed: episode.id, cornerRadius: Metrics.radiusSM)
                .frame(width: Metrics.isTV ? 300 : 148)
                #if os(tvOS)
                // The art's own tvOS focus lift enlarged it past the row while the overlays stayed put; the row's ring is the focus cue.
                .hoverEffectDisabled()
                #endif
                .overlay {
                    if current {
                        ZStack {
                            RoundedRectangle(cornerRadius: Metrics.radiusSM, style: .continuous).fill(.black.opacity(0.45))
                            Image(systemName: "waveform").font(.title3.weight(.semibold)).symbolEffect(.variableColor.iterative, isActive: engine.status == .playing)
                        }
                        .foregroundStyle(.white)
                    } else if !episode.isUpcoming {
                        Image(systemName: "play.fill").font(.callout).foregroundStyle(.white.opacity(0.95)).shadow(radius: 4)
                    }
                }
                .overlay(alignment: .bottom) {
                    if let fraction = episode.progressFraction, fraction > 0, fraction < 1 {
                        GeometryReader { geo in
                            ZStack(alignment: .leading) {
                                Rectangle().fill(.white.opacity(0.3))
                                Rectangle().fill(.white).frame(width: geo.size.width * fraction)
                            }
                        }
                        .frame(height: 3)
                        .clipShape(RoundedRectangle(cornerRadius: Metrics.radiusSM, style: .continuous))
                    }
                }
            VStack(alignment: .leading, spacing: Metrics.isTV ? Metrics.space2 : 3) {
                HStack(alignment: .firstTextBaseline, spacing: Metrics.space2) {
                    Text("\(episode.episode). \(episode.name)").font(Metrics.isTV ? .stHeadline : .stCallout.weight(.semibold)).foregroundStyle(Theme.ink).lineLimit(2)
                    Spacer(minLength: 0)
                    if episode.isWatched && !current {
                        Image(systemName: "checkmark.circle.fill").font(.footnote).foregroundStyle(.secondary)
                            .accessibilityLabel(Text("Watched", bundle: .module))
                    }
                }
                Text(detail(episode, current: current)).font(Metrics.isTV ? .stCallout : .stFootnote).foregroundStyle(current ? Theme.accentText : Color.secondary)
                if !episode.overview.isEmpty {
                    Text(episode.overview).font(Metrics.isTV ? .stCallout : .stFootnote).foregroundStyle(.secondary).lineLimit(Metrics.isTV ? 3 : 2)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }

    private func detail(_ episode: EpisodeItem, current: Bool) -> String {
        if current { return String(localized: "Now Playing", bundle: .module) }
        if episode.isUpcoming { return String(localized: "Coming soon", bundle: .module) }
        return episode.runtimeText ?? ""
    }

    private func load() async {
        guard let client, let target, let n = target.season else { failed = true; return }
        do { season = try await client.season(show: target.title, n, .fresh) } catch { failed = true }
    }
}

/// A card per episode: the one that's playing is lifted with a tint, the rest are quiet. On tvOS the focused one lifts.
private struct EpisodeRowStyle: ButtonStyle {
    let current: Bool
    func makeBody(configuration: Configuration) -> some View {
        RowBody(configuration: configuration, current: current)
    }

    private struct RowBody: View {
        let configuration: ButtonStyleConfiguration
        let current: Bool
        @Environment(\.isFocused) private var focused

        var body: some View {
            let shape = RoundedRectangle(cornerRadius: Metrics.radiusMD, style: .continuous)
            configuration.label
                .padding(Metrics.isTV ? Metrics.space5 : Metrics.space2)
                .background(shape.fill(fill))
                .overlay {
                    // Focus is a clear ring; the playing row keeps a quiet outline. Nothing scales, so the artwork never shifts.
                    if focused { shape.strokeBorder(.white, lineWidth: 3) }
                    else if current { shape.strokeBorder(.white.opacity(0.35), lineWidth: 1) }
                }
                .animation(.snappy(duration: 0.2), value: focused)
                .animation(.snappy(duration: 0.15), value: configuration.isPressed)
        }

        private var fill: Color {
            if focused { return .white.opacity(0.22) }
            if current { return .white.opacity(0.12) }
            return .white.opacity(configuration.isPressed ? 0.12 : 0.05)
        }
    }
}
