import SwiftUI
import Charts
import StrataKit
import StrataDesign

/// Settings › Watch History: every movie and episode this profile played, newest first, as
/// of its last play. A page at a time; each opens its title.
struct WatchHistoryView: View {
    @Environment(AppServices.self) private var services
    @State private var entries: [HistoryEntry] = []
    @State private var next: Int?
    @State private var state: Loadable<Void> = .loading
    @State private var loadingMore = false

    var body: some View {
        #if os(tvOS)
        TVSettingsPage {
            TVSettingsSide(systemImage: "clock.arrow.circlepath", title: String(localized: "Watch History", bundle: .module),
                           message: String(localized: "What this profile watched, newest first.", bundle: .module))
        } content: { content }
        #else
        content
            .navigationTitle(Text("Watch History", bundle: .module))
            .refreshable { await load(reset: true) }
        #endif
    }

    private var content: some View {
        page.task { if entries.isEmpty { await load(reset: true) } }
    }

    @ViewBuilder private var page: some View {
        switch state {
        case .loading where entries.isEmpty:
            ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
        case .failed(let message) where entries.isEmpty:
            MessageView(systemImage: "exclamationmark.triangle", title: String(localized: "Couldn't load your history", bundle: .module), message: message)
        default:
            // An empty page can still have older ones after it (the server leaves out what
            // this profile can't see after paging), so "Show More" stays reachable.
            if entries.isEmpty, next == nil {
                MessageView(systemImage: "clock", title: String(localized: "Nothing watched yet", bundle: .module),
                            message: String(localized: "Movies and episodes you play show up here.", bundle: .module))
            } else {
                list
            }
        }
    }

    private var list: some View {
        Form {
            ForEach(sections, id: \.title) { section in
                Section {
                    ForEach(section.entries) { entry in
                        NavigationLink(value: entry.card.route) { HistoryRow(entry: entry) }
                    }
                } header: {
                    Text(section.title)
                }
            }
            if next != nil {
                Section {
                    Button {
                        Task { await load(reset: false) }
                    } label: {
                        HStack {
                            Text("Show More", bundle: .module)
                            if loadingMore { Spacer(); ProgressView() }
                        }
                    }
                    .disabled(loadingMore)
                }
            }
        }
    }

    /// Entries by the day they were watched ("Today", "Yesterday", "12 November").
    private var sections: [(title: String, entries: [HistoryEntry])] {
        var out: [(title: String, entries: [HistoryEntry])] = []
        for entry in entries {
            let title = entry.watchedAt.map(Self.dayTitle) ?? String(localized: "Earlier", bundle: .module)
            if out.last?.title == title { out[out.count - 1].entries.append(entry) } else { out.append((title, [entry])) }
        }
        return out
    }

    static func dayTitle(_ date: Date) -> String {
        let calendar = Calendar.current
        if calendar.isDateInToday(date) { return String(localized: "Today", bundle: .module) }
        if calendar.isDateInYesterday(date) { return String(localized: "Yesterday", bundle: .module) }
        let sameYear = calendar.component(.year, from: date) == calendar.component(.year, from: .now)
        return date.formatted(sameYear ? .dateTime.day().month(.wide) : .dateTime.day().month(.wide).year())
    }

    private func load(reset: Bool) async {
        if !reset { loadingMore = true }
        defer { loadingMore = false }
        let before = reset ? nil : next
        let result = await services.load { try await $0.history(before: before) }
        switch result {
        case .loaded(let page):
            entries = reset ? page.items : entries + page.items
            next = page.next
            state = .loaded(())
        case .failed(let message): state = .failed(message)
        case .loading: break
        }
    }
}

/// One movie or episode: its artwork, name, and how far in.
private struct HistoryRow: View {
    let entry: HistoryEntry

    var body: some View {
        HStack(spacing: Metrics.space3) {
            ArtworkImage(url: entry.card.episode?.stillUrl ?? entry.card.backdropUrl ?? entry.card.posterUrl,
                         aspectRatio: 16 / 9, seed: entry.card.id, title: entry.card.title, cornerRadius: 6)
                .frame(width: Metrics.isTV ? 200 : 96)
            VStack(alignment: .leading, spacing: 2) {
                Text(entry.card.title).font(.stHeadline).lineLimit(1)
                if let e = entry.card.episode {
                    Text("\(e.code) · \(e.name)").font(.stFootnote).foregroundStyle(.secondary).lineLimit(1)
                }
                Text(status).font(.stFootnote).foregroundStyle(.secondary)
            }
            Spacer(minLength: 0)
            if entry.completed {
                Image(systemName: "checkmark.circle.fill").foregroundStyle(.secondary).accessibilityHidden(true)
            }
        }
    }

    private var status: String {
        if entry.completed { return String(localized: "Watched", bundle: .module) }
        guard let position = entry.card.positionMs, let duration = entry.card.durationMs, duration > 0 else {
            return String(localized: "Started", bundle: .module)
        }
        let left = max(0, (duration - position) / 60_000)
        return String(localized: "\(left) min left", bundle: .module)
    }
}

/// Settings › Your Year in Strata: time watched, films and episodes finished, the last 12
/// months, the shows watched most and the favourite genres.
struct WatchStatsView: View {
    @Environment(AppServices.self) private var services
    @State private var stats: Loadable<WatchStats> = .loading

    var body: some View {
        #if os(tvOS)
        TVSettingsPage {
            TVSettingsSide(systemImage: "chart.bar", title: String(localized: "Your Year in Strata", bundle: .module),
                           message: String(localized: "A rewatch counts once, in the month it was last played.", bundle: .module))
        } content: { content }
        #else
        content
            .navigationTitle(Text("Your Year in Strata", bundle: .module))
            .refreshable { stats = await services.load { try await $0.stats() } }
        #endif
    }

    @ViewBuilder private var content: some View {
        Group {
            switch stats {
            case .loading: ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            case .failed(let message):
                MessageView(systemImage: "exclamationmark.triangle", title: String(localized: "Couldn't load your stats", bundle: .module), message: message)
            case .loaded(let s): form(s)
            }
        }
        .task { stats = await services.load { try await $0.stats() } }
    }

    private func form(_ s: WatchStats) -> some View {
        Form {
            Section {
                totals(s.thisYear)
            } header: {
                Text(verbatim: s.thisYear.year.map(String.init) ?? String(localized: "This Year", bundle: .module))
            }
            Section {
                Chart(s.byMonth) { m in
                    BarMark(x: .value(String(localized: "Month", bundle: .module), Self.monthLabel(m.month)),
                            y: .value(String(localized: "Hours", bundle: .module), Double(m.minutes) / 60))
                }
                .frame(height: Metrics.isTV ? 280 : 180)
                .accessibilityLabel(Text("Hours watched by month", bundle: .module))
                .readableOnTV()
            } header: {
                Text("Last 12 Months", bundle: .module)
            }
            if !s.topShows.isEmpty {
                Section {
                    ForEach(s.topShows) { show in
                        NavigationLink(value: show.card.route) {
                            LabeledContent {
                                Text(Self.hours(show.minutes))
                            } label: {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(show.card.title)
                                    Text("\(show.episodes) episodes", bundle: .module).font(.stFootnote).foregroundStyle(.secondary)
                                }
                            }
                        }
                    }
                } header: {
                    Text("Most Watched Shows", bundle: .module)
                }
            }
            if !s.topGenres.isEmpty {
                Section {
                    ForEach(s.topGenres) { genre in
                        LabeledContent(genre.name, value: Self.hours(genre.minutes)).readableOnTV()
                    }
                } header: {
                    Text("Favourite Genres", bundle: .module)
                }
            }
            Section {
                totals(s.allTime)
            } header: {
                Text("All Time", bundle: .module)
            } footer: {
                #if os(iOS)
                Text("A rewatch counts once, in the month it was last played.", bundle: .module)
                #endif
            }
        }
    }

    @ViewBuilder private func totals(_ t: WatchStats.Totals) -> some View {
        LabeledContent(String(localized: "Time Watched", bundle: .module), value: Self.hours(t.minutes)).readableOnTV()
        LabeledContent(String(localized: "Movies Finished", bundle: .module), value: t.movies.formatted()).readableOnTV()
        LabeledContent(String(localized: "Episodes Finished", bundle: .module), value: t.episodes.formatted()).readableOnTV()
        LabeledContent(String(localized: "Shows", bundle: .module), value: t.shows.formatted()).readableOnTV()
    }

    static func hours(_ minutes: Int) -> String {
        let units: Set<Duration.UnitsFormatStyle.Unit> = minutes >= 60 ? [.hours, .minutes] : [.minutes]
        return Duration.seconds(minutes * 60).formatted(.units(allowed: units, width: .abbreviated))
    }

    /// "2026-11" → "Nov".
    static func monthLabel(_ month: String) -> String {
        let parts = month.split(separator: "-").compactMap { Int($0) }
        guard parts.count == 2, let date = Calendar(identifier: .gregorian).date(from: DateComponents(year: parts[0], month: parts[1], day: 1)) else { return month }
        return date.formatted(.dateTime.month(.abbreviated))
    }
}

private extension View {
    /// A plain row has nothing for the Apple TV remote to land on, so a page of them can't scroll.
    /// Making each one focusable lets focus step down the list and bring the rest into view.
    @ViewBuilder func readableOnTV() -> some View {
        #if os(tvOS)
        focusable()
        #else
        self
        #endif
    }
}
