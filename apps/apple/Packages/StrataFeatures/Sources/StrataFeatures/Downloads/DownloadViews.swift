#if os(iOS)
import SwiftUI
import StrataKit
import StrataDesign
import StrataPlayerUI

// Downloads (iPhone and iPad): the Download button on titles, the Downloads page, and
// what the app shows when it's offline.

/// How asking for a download went.
enum DownloadAttempt {
    case started
    /// The server is getting the source ready first (TorBox fetching it): asked again later, it starts.
    case preparing(String)
    case failed(String)
}

extension AppServices {
    /// Asks the server for a title's file and starts downloading it for the profile in
    /// use. Returns a message to show when it can't.
    func download(_ target: PlaybackTarget, candidateId: String?, title: String, subtitle: String?, artworkURL: URL?) async -> String? {
        switch await startDownload(target, candidateId: candidateId, title: title, subtitle: subtitle, artworkURL: artworkURL) {
        case .started: nil
        case .preparing(let message), .failed(let message): message
        }
    }

    /// `download`, telling a source still getting ready apart from a failure.
    func startDownload(_ target: PlaybackTarget, candidateId: String?, title: String, subtitle: String?, artworkURL: URL?) async -> DownloadAttempt {
        guard let client, let signInID = store.activeID else { return .failed(String(localized: "Not connected to a server.", bundle: .module)) }
        var probed = Set<Int>()
        let subtitleLanguage = PlaybackPreferences.preferredSubtitleLanguage
        do {
            while true {
                switch try await client.prepareDownload(target, candidateId: candidateId, subtitleLanguage: subtitleLanguage.isEmpty ? nil : subtitleLanguage) {
                case .ready(let response):
                    if let free = DownloadStore.freeSpace, Int64(response.candidate.size) > free {
                        let need = Formatting.size(bytes: response.candidate.size) ?? String(localized: "more space", bundle: .module)
                        let have = Formatting.size(bytes: Int(free)) ?? String(localized: "less", bundle: .module)
                        return .failed(String(localized: "This needs \(need) and the device has \(have) free. Pick a smaller source, or free up space.", bundle: .module))
                    }
                    DownloadStore.shared.start(signInID: signInID, target: target, title: title, subtitle: subtitle, artworkURL: artworkURL,
                                               response: response, client: client)
                    return .started
                case .preparing(let status):
                    return .preparing(status.message ?? String(localized: "The server is getting this source ready. Try downloading it again in a few minutes.", bundle: .module))
                case .needsProbe(let fileId, let url):
                    // The server can't read files itself: read the file's details here, once.
                    guard probed.insert(fileId).inserted else { return .failed(String(localized: "The server couldn't use what this file holds. Pick another source.", bundle: .module)) }
                    try await FileInfoReader.report(fileId: fileId, url: url, client: client)
                }
            }
        } catch {
            return .failed(StrataError.wrap(error).message)
        }
    }

    /// Plays a finished download from the device.
    func play(_ item: DownloadItem, fromStart: Bool = false) {
        play(WatchRequest(target: item.target, meta: PlaybackMeta(title: item.title, subtitle: item.subtitle, artworkURL: item.artworkURL),
                          startMs: fromStart ? 0 : nil, downloadID: item.id))
    }
}

/// A title's Download button: "Download" (choosing the source, with sizes), its progress
/// while downloading, and a check once it's on the device.
struct DownloadButton: View {
    @Environment(AppServices.self) private var services
    let target: PlaybackTarget
    let title: String
    var subtitle: String?
    var artworkURL: URL?
    /// Sources the page already has.
    var known: [Candidate] = []

    @State private var choosing = false
    @State private var starting = false
    @State private var notice: String?
    @Environment(\.captionedActions) private var captioned
    @Environment(\.inToolbar) private var inToolbar

    private var item: DownloadItem? { DownloadStore.shared.item(signInID: services.store.activeID, target: target) }

    var body: some View {
        Group {
            if inToolbar {
                // Plain: the toolbar's glass is around it already.
                if let item {
                    Menu { DownloadActions(item: item) } label: { DownloadStateLabel(item: item) }
                        .accessibilityLabel(DownloadStateLabel.title(item))
                } else {
                    Button { choosing = true } label: {
                        Label(starting ? String(localized: "Starting…", bundle: .module) : String(localized: "Download", bundle: .module), systemImage: "arrow.down.circle")
                    }
                    .disabled(starting)
                }
            } else if let item {
                if captioned {
                    Menu {
                        DownloadActions(item: item)
                    } label: {
                        ActionCaption(DownloadStateLabel.title(item)) { DownloadStateLabel(item: item) }
                    }
                    .buttonStyle(CaptionButtonStyle())
                } else {
                    Menu {
                        DownloadActions(item: item)
                    } label: {
                        DownloadStateLabel(item: item).font(.stHeadline).frame(minHeight: 30)
                    }
                    .buttonStyle(.strataGlass)
                    .buttonBorderShape(.circle)
                    .controlSize(Metrics.heroControlSize)
                    .tint(Theme.ink)
                }
            } else {
                GlassButton(starting ? "Starting…" : String(localized: "Download", bundle: .module), systemImage: "arrow.down.circle", iconOnly: true) { choosing = true }
                    .disabled(starting)
            }
        }
        .sheet(isPresented: $choosing) {
            SourcePickerSheet(target: target, title: title, known: known, purpose: .download) { candidate in
                start(candidate.id)
            }
        }
        .alert(notice ?? "", isPresented: Binding(get: { notice != nil }, set: { if !$0 { notice = nil } })) {
            Button(String(localized: "OK", bundle: .module), role: .cancel) { notice = nil }
        }
    }

    private func start(_ candidateId: String) {
        starting = true
        Task {
            notice = await services.download(target, candidateId: candidateId, title: title, subtitle: subtitle, artworkURL: artworkURL)
            starting = false
        }
    }
}

/// A download's state as a small icon: a ring while downloading, a check when done.
struct DownloadStateLabel: View {
    let item: DownloadItem

    /// The state in words, for a caption under the icon.
    static func title(_ item: DownloadItem) -> String {
        switch item.state {
        case .done: String(localized: "Downloaded", bundle: .module)
        case .downloading: "\(Int(item.progress * 100))%"
        case .paused: String(localized: "Paused", bundle: .module)
        case .failed: String(localized: "Failed", bundle: .module)
        }
    }

    var body: some View {
        switch item.state {
        case .done:
            Label(String(localized: "Downloaded", bundle: .module), systemImage: "checkmark.circle.fill").labelStyle(.iconOnly)
        case .downloading:
            ProgressRing(fraction: item.progress).frame(width: 20, height: 20).accessibilityLabel(Text("Downloading, \(Int(item.progress * 100))%", bundle: .module))
        case .paused:
            Label(String(localized: "Paused", bundle: .module), systemImage: "pause.circle").labelStyle(.iconOnly)
        case .failed:
            Label(String(localized: "Download failed", bundle: .module), systemImage: "exclamationmark.circle").labelStyle(.iconOnly).foregroundStyle(Theme.danger)
        }
    }
}

/// What can be done with a download: play, pause or resume, try again, remove.
struct DownloadActions: View {
    @Environment(AppServices.self) private var services
    let item: DownloadItem

    var body: some View {
        let store = DownloadStore.shared
        switch item.state {
        case .done:
            Button { services.play(item) } label: { Label(String(localized: "Play Download", bundle: .module), systemImage: "play.fill") }
            if item.positionMs ?? 0 > 0 {
                Button { services.play(item, fromStart: true) } label: { Label(String(localized: "Play from Beginning", bundle: .module), systemImage: "arrow.counterclockwise") }
            }
        case .downloading:
            Button { store.pause(item) } label: { Label(String(localized: "Pause Download", bundle: .module), systemImage: "pause") }
        case .paused, .failed:
            Button { store.resume(item) } label: { Label(String(localized: "Resume Download", bundle: .module), systemImage: "arrow.down.circle") }
        }
        Button(role: .destructive) { store.remove(item) } label: {
            Label(item.isDone ? "Remove Download" : "Cancel Download", systemImage: "trash")
        }
    }
}

/// Downloaded and downloading titles for the profile in use: tap to play, swipe to delete.
/// The profile's downloads, as the TV app lists them: films one to a row, a show's
/// episodes together under the show (how many, how much space, how many still coming),
/// opening to its episodes.
struct DownloadsView: View {
    @Environment(AppServices.self) private var services

    private var items: [DownloadItem] { DownloadStore.shared.items(for: services.store.activeID) }

    var body: some View {
        let groups = DownloadGroup.groups(items)
        Group {
            if items.isEmpty {
                MessageView(systemImage: "arrow.down.circle", title: String(localized: "No downloads", bundle: .module),
                            message: String(localized: "Download movies and episodes from their page to watch them without a connection.", bundle: .module))
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                List {
                    ForEach(groups) { group in
                        switch group {
                        case .single(let item):
                            itemRow(item)
                        case .show(let ref, let episodes):
                            NavigationLink {
                                DownloadedEpisodesView(show: ref, title: episodes[0].title)
                            } label: {
                                DownloadShowRow(episodes: episodes)
                            }
                            .contextMenu {
                                Button(role: .destructive) {
                                    episodes.forEach(DownloadStore.shared.remove)
                                } label: {
                                    Label(String(localized: "Delete All Episodes", bundle: .module), systemImage: "trash")
                                }
                            }
                            .listRowBackground(Theme.surface1)
                        }
                    }
                    .onDelete { offsets in
                        for i in offsets { groups[i].items.forEach(DownloadStore.shared.remove) }
                    }
                }
                .scrollContentBackground(.hidden)
            }
        }
        .background(Theme.bg.ignoresSafeArea())
        .navigationTitle(Text("Downloads", bundle: .module))
        #if os(iOS)
        .toolbar {
            if !items.isEmpty { ToolbarItem(placement: .primaryAction) { EditButton() } }
        }
        #endif
    }

    private func itemRow(_ item: DownloadItem) -> some View {
        Button {
            if item.isDone { services.play(item) }
        } label: {
            DownloadRow(item: item)
        }
        .buttonStyle(.plain)
        .contextMenu { DownloadActions(item: item) }
        .listRowBackground(Theme.surface1)
    }
}

/// One row of Downloads: a film, or every downloaded episode of a show.
enum DownloadGroup: Identifiable {
    case single(DownloadItem)
    case show(TitleRef, [DownloadItem])

    var id: String {
        switch self {
        case .single(let item): item.id
        case .show(let ref, _): "show-\(ref)"
        }
    }

    var items: [DownloadItem] {
        switch self {
        case .single(let item): [item]
        case .show(_, let episodes): episodes
        }
    }

    /// In the order the newest of each came, a show's episodes by season and number.
    static func groups(_ items: [DownloadItem]) -> [DownloadGroup] {
        var order: [TitleRef] = []
        var episodes: [TitleRef: [DownloadItem]] = [:]
        var groups: [DownloadGroup] = []
        for item in items {
            guard item.target.mediaType == .episode else { groups.append(.single(item)); continue }
            let ref = item.target.title
            if episodes[ref] == nil {
                order.append(ref)
                groups.append(.show(ref, []))
            }
            episodes[ref, default: []].append(item)
        }
        return groups.map { group in
            guard case .show(let ref, _) = group else { return group }
            let sorted = (episodes[ref] ?? []).sorted { ($0.target.season ?? 0, $0.target.episode ?? 0) < ($1.target.season ?? 0, $1.target.episode ?? 0) }
            return .show(ref, sorted)
        }
    }
}

/// A show in Downloads: its art, how many episodes and how much space, and how many are
/// still downloading.
struct DownloadShowRow: View {
    let episodes: [DownloadItem]

    private var downloading: Int { episodes.filter { if case .downloading = $0.state { true } else { false } }.count }
    private var bytes: Int64 { episodes.reduce(0) { $0 + ($1.isDone ? $1.bytesExpected : $1.bytesWritten) } }

    var body: some View {
        HStack(spacing: Metrics.space3) {
            ArtworkImage(url: episodes.first?.artworkURL, aspectRatio: 16 / 9, seed: episodes.first?.id ?? "",
                         title: episodes.first?.title, cornerRadius: Metrics.radiusSM)
                .frame(width: 120)
            VStack(alignment: .leading, spacing: Metrics.space1) {
                Text(episodes.first?.title ?? "").font(.stHeadline).foregroundStyle(Theme.ink).lineLimit(2)
                Text([String(localized: "\(episodes.count) Episodes", bundle: .module), Formatting.size(bytes: Int(bytes))]
                    .compactMap { $0 }.joined(separator: " · "))
                    .font(.stFootnote).foregroundStyle(Theme.ink2).lineLimit(1)
                if downloading > 0 {
                    Text("Downloading \(downloading)", bundle: .module)
                        .font(.stFootnote).foregroundStyle(Theme.accentText).lineLimit(1)
                }
            }
            Spacer(minLength: 0)
        }
        .padding(.vertical, Metrics.space1)
        .contentShape(Rectangle())
    }
}

/// A show's downloaded episodes, by season and number.
struct DownloadedEpisodesView: View {
    let show: TitleRef
    let title: String
    @Environment(AppServices.self) private var services
    @Environment(\.dismiss) private var dismiss

    private var items: [DownloadItem] {
        DownloadGroup.groups(DownloadStore.shared.items(for: services.store.activeID).filter { $0.target.title == show && $0.target.mediaType == .episode })
            .first?.items ?? []
    }

    var body: some View {
        List {
            ForEach(items) { item in
                Button {
                    if item.isDone { services.play(item) }
                } label: {
                    DownloadRow(item: item, episodeOnly: true)
                }
                .buttonStyle(.plain)
                .contextMenu { DownloadActions(item: item) }
                .listRowBackground(Theme.surface1)
            }
            .onDelete { offsets in
                let current = items
                for i in offsets { DownloadStore.shared.remove(current[i]) }
            }
        }
        .scrollContentBackground(.hidden)
        .background(Theme.bg.ignoresSafeArea())
        .navigationTitle(title)
        #if os(iOS)
        .toolbar { ToolbarItem(placement: .primaryAction) { EditButton() } }
        #endif
        // The last one deleted: back to Downloads.
        .onChange(of: items.isEmpty) { _, empty in if empty { dismiss() } }
    }
}

struct DownloadRow: View {
    let item: DownloadItem
    /// Under its show: the episode's code and name lead, without the show's title.
    var episodeOnly = false

    var body: some View {
        HStack(spacing: Metrics.space3) {
            ArtworkImage(url: item.artworkURL, aspectRatio: 16 / 9, seed: item.id, title: item.title, cornerRadius: Metrics.radiusSM)
                .frame(width: 120)
            VStack(alignment: .leading, spacing: Metrics.space1) {
                if episodeOnly, let subtitle = item.subtitle {
                    Text(subtitle).font(.stHeadline).foregroundStyle(Theme.ink).lineLimit(2)
                } else {
                    Text(item.title).font(.stHeadline).foregroundStyle(Theme.ink).lineLimit(2)
                    if let subtitle = item.subtitle { Text(subtitle).font(.stFootnote).foregroundStyle(Theme.ink2).lineLimit(1) }
                }
                Group {
                    switch item.state {
                    case .done:
                        Text([Formatting.size(bytes: Int(item.bytesExpected)), item.response.candidate.resolutionLabel].compactMap { $0 }.joined(separator: " · "))
                    case .downloading:
                        ProgressBar(item.progress).frame(maxWidth: 200)
                        Text("\(Formatting.size(bytes: Int(item.bytesWritten)) ?? "0") of \(Formatting.size(bytes: Int(item.bytesExpected)) ?? "?")", bundle: .module)
                    case .paused:
                        Text("Paused · \(Int(item.progress * 100))%", bundle: .module)
                    case .failed(let message):
                        Text(message).foregroundStyle(Theme.danger).lineLimit(2)
                    }
                }
                .font(.stFootnote).foregroundStyle(Theme.ink3)
            }
            Spacer(minLength: 0)
            if item.isDone { Image(systemName: "play.circle").font(.title2).foregroundStyle(Theme.ink2) }
        }
        .padding(.vertical, Metrics.space1)
        .contentShape(Rectangle())
    }
}

/// What the app shows with no connection, when the profile has downloads to watch.
struct OfflineDownloadsView: View {
    var body: some View {
        NavigationStack {
            DownloadsView()
                .safeAreaInset(edge: .top) {
                    Label(String(localized: "You're offline. Your downloads still play.", bundle: .module), systemImage: "wifi.slash")
                        .font(.stFootnote).foregroundStyle(Theme.ink2)
                        .padding(.vertical, Metrics.space2)
                }
        }
    }
}

/// A circular progress indicator for a download.
struct ProgressRing: View {
    let fraction: Double

    var body: some View {
        ZStack {
            Circle().stroke(Theme.ink3.opacity(0.35), lineWidth: 2.5)
            Circle().trim(from: 0, to: max(0.02, fraction)).stroke(Theme.ink, style: StrokeStyle(lineWidth: 2.5, lineCap: .round)).rotationEffect(.degrees(-90))
        }
    }
}
#endif
