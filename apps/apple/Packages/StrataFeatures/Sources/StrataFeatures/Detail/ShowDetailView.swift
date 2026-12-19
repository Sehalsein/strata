import SwiftUI
import StrataKit
import StrataDesign
import StrataPlayerUI

struct ShowDetailView: View {
    @Environment(AppServices.self) private var services
    @Environment(\.dismiss) private var dismiss
    let ref: TitleRef
    @State private var detail: Loadable<ShowDetail> = .loading
    @State private var selectedSeason: Int?
    @State private var season: Loadable<SeasonDetail> = .loading
    @State private var inWatchlist = false
    /// Counts your My List taps, for the haptic (not the page loading it).
    @State private var listTaps = 0
    /// What Play does (Up Next), and the sources behind it; nil until the server answers.
    @State private var playOptions: PlayOptions?
    @State private var sourcesFor: EpisodeItem?
    /// The episode whose source is being chosen to download.
    @State private var downloadFor: EpisodeItem?
    @State private var showUpNextSources = false
    /// "Not in your library" after asking the server about an episode it has nothing for.
    @State private var notice: String?
    /// The episode whose source is being looked up (a few seconds when it isn't in the library).
    @State private var resolving: String?
    /// Watch progress of the episodes loaded so far (by episode id), so the Play button can show
    /// how far into the Up Next episode you are even after you browse another season.
    @State private var episodeProgress: [String: WatchProgress] = [:]
    #if os(iOS)
    @State private var queueingSeason = false
    #endif
    #if os(tvOS)
    @FocusState private var heroFocus: HeroFocus?
    enum HeroFocus: Hashable { case play, list }
    /// Play is on the page (the library has it, or the server found a source).
    private var hasPlay: Bool { detail.value.flatMap { (playOptions ?? TitleActions.libraryPlay($0)).choice } != nil }
    #endif

    var body: some View {
        ScrollView {
            switch detail {
            case .loading:
                DetailSkeleton()
            case .failed(let message):
                MessageView(systemImage: "exclamationmark.triangle", title: String(localized: "Couldn't load this show", bundle: .module), message: message, actionTitle: String(localized: "Try Again", bundle: .module)) {
                    Task { await load() }
                }
                .frame(minHeight: 500)
            case .loaded(let show):
                content(show)
            }
        }
        .heroUnderBar()
        .background(Theme.bg.ignoresSafeArea())
        .fullBleedOnTV()
        #if os(tvOS)
        .toolbar(.hidden, for: .tabBar)
        // Content loads after the page appears, so focus Play once it's there.
        .onChange(of: detail.value?.ref) { _, id in if id != nil { heroFocus = hasPlay ? .play : .list } }
        // For a title the server looks up, Play arrives after the page: move to it then.
        .onChange(of: hasPlay) { _, hasPlay in if hasPlay, heroFocus != .play { heroFocus = .play } }
        // Whenever focus is placed afresh (Play's button redrawn as the sources come in),
        // Play, not the synopsis above it, which the focus engine would pick being higher.
        .defaultFocus($heroFocus, hasPlay ? .play : .list)
        #endif
        #if os(iOS)
        .navigationBarTitleDisplayMode(.inline)
        #endif
        #if !os(tvOS)
        .refreshable { await load(force: true); await loadSeason(quietly: true, force: true) }
        #endif
        .onAppear { if case .loading = detail, case .show(let show) = services.readyPage(ref) { loaded(.loaded(show)) } }
        .task { await load() }
        .onChange(of: services.progressRevision) { Task { await load(); await loadSeason(quietly: true) } }
        .task(id: selectedSeason) { await loadSeason() }
    }

    @ViewBuilder private func content(_ show: ShowDetail) -> some View {
        VStack(alignment: .leading, spacing: Metrics.railGap) {
            HeroBillboard(id: show.id,
                          backdropURL: show.backdropUrl,
                          fallbackURL: show.posterUrl,
                          title: show.title,
                          logoURL: show.logoUrl,
                          // The age rating is a badge, with the picture and sound of Up Next's copy.
                          meta: [show.genres.first, show.yearRangeText, seasonCount(show), show.ratings.tmdbStar(show.ratingText)].compactMap { $0 },
                          ratings: show.ratings.badges,
                          specs: titleBadges(certification: show.certification, file: playOptions?.playCandidate),
                          overview: show.overview, featured: Metrics.isTV,
                          credits: [HeroCredit(String(localized: "Starring", bundle: .module), show.cast.prefix(3).map(\.name))].filter { !$0.names.isEmpty }) {
                HeroActions {
                    // Plays when it's in the library or the server lists a source for it.
                    if let choice = (playOptions ?? TitleActions.libraryPlay(show)).choice {
                        // Resuming the Up Next episode: its progress rides in the button, like a movie's.
                        let resume = resumeProgress(show)
                        PlayButton(choice.label, maxWidth: Metrics.heroPlayWidth, size: Metrics.heroControlSize,
                                   progress: resume?.fraction, progressLabel: resume.flatMap { Formatting.remaining(ms: $0.remainingMs) }) {
                            services.play(choice, title: show.title, artworkURL: show.backdropUrl, logoURL: show.logoUrl)
                        }
                        #if os(tvOS)
                        .focused($heroFocus, equals: .play)
                        #endif
                    }
                } rest: {
                    GlassButton(inWatchlist ? String(localized: "In My List", bundle: .module) : String(localized: "My List", bundle: .module), systemImage: inWatchlist ? "checkmark" : "plus", iconOnly: true, size: Metrics.heroControlSize) {
                        Task { await toggleWatchlist(show) }
                    }
                    .sensoryFeedback(.selection, trigger: listTaps)
                    #if os(tvOS)
                    .focused($heroFocus, equals: .list)
                    #endif
                    RateButton(ref: show.ref, rating: show.myRating)
                    if let remind = show.remind { RemindButton(ref: show.ref, reminder: remind) }
                    #if os(iOS)
                    // The hero keeps to Play and a few buttons, as the TV app does: Share is
                    // in the toolbar, Sources and the trailer under "More".
                    TitleMoreMenu(onSources: hasSources ? { showUpNextSources = true } : nil, trailer: show.trailer?.youtubeURL)
                    #else
                    sourcesButton
                    if let trailer = show.trailer?.youtubeURL { TrailerButton(url: trailer) }
                    #endif
                }
            }
            #if os(tvOS)
            // Part of the hero, so it scrolls away with it instead of floating over the page.
            .overlay(alignment: .topLeading) { TVBackButton { dismiss() } }
            #endif

            // No source for Up Next. With no Up Next (all watched), nothing is said.
            if show.upNext != nil, let playOptions, playOptions.asked, playOptions.choice == nil {
                AvailabilityLabel(.unavailable).padding(.horizontal, Metrics.gutter)
            }

            seasonSection(show)

            CastRail(people: castAndCrew(cast: show.cast, crew: show.crew), withCrew: show.crew?.isEmpty == false)

            VideosRail(videos: show.videos ?? [])

            RelatedRail(titles: show.related)

            if !show.recommendations.isEmpty {
                Rail(String(localized: "More Like This", bundle: .module)) {
                    ForEach(show.recommendations) { card in
                        NavigationLink(value: card.route) { PosterCardLabel(card: card) }.cardButtonStyle().zoomSource(card.route)
                    }
                }
            }

            InfoSections(sections: [
                InfoSection(title: String(localized: "Information", bundle: .module), rows: [
                    (String(localized: "Original Title", bundle: .module), show.anime?.originalTitle ?? ""),
                    (String(localized: "Studio", bundle: .module), show.anime?.studios.joined(separator: ", ") ?? ""),
                    (String(localized: "Created by", bundle: .module), (show.crew ?? []).filter { $0.character?.contains("Creator") == true }.map(\.name).joined(separator: ", ")),
                    (String(localized: "Status", bundle: .module), show.status ?? ""),
                    (String(localized: "Genres", bundle: .module), show.genres.joined(separator: ", ")),
                    (String(localized: "First Aired", bundle: .module), Formatting.date(show.firstAirDate)?.formatted(date: .abbreviated, time: .omitted) ?? ""),
                    (String(localized: "Rated", bundle: .module), show.certification ?? ""),
                    (String(localized: "Regions of Origin", bundle: .module), InfoSection.regions(show.regions)),
                    (String(localized: "Rating", bundle: .module), show.ratingText.map { "\($0) / 10" } ?? ""),
                    (String(localized: "AniList score", bundle: .module), show.anime?.scoreText ?? ""),
                    (String(localized: "Next Episode", bundle: .module), show.anime?.nextEpisodeText ?? ""),
                ]),
                .languages(original: show.originalLanguage, spoken: show.spokenLanguages, file: playOptions?.playCandidate),
            ])
        }
        .padding(.bottom, Metrics.space12)
        #if os(iOS)
        .toolbar {
            ToolbarItem(placement: .primaryAction) { ShareTitleToolbarButton(ref: show.ref, title: show.title) }
        }
        #endif
        .pickerSheet(item: $sourcesFor) { episode in
            SourcePickerSheet(target: episode.target(show: show.ref), title: "\(show.title) · \(episode.code)") { candidate in
                play(show, episode.target(show: show.ref), name: episode.name, still: episode.stillUrl, candidateId: candidate.id)
            }
        }
        #if os(iOS)
        .pickerSheet(item: $downloadFor) { episode in
            SourcePickerSheet(target: episode.target(show: show.ref), title: "\(show.title) · \(episode.code)", purpose: .download) { candidate in
                Task {
                    notice = await services.download(episode.target(show: show.ref), candidateId: candidate.id, title: show.title,
                                                     subtitle: "\(episode.code) · \(episode.name)", artworkURL: episode.stillUrl ?? show.backdropUrl)
                }
            }
        }
        #endif
        .pickerSheet(isPresented: $showUpNextSources) {
            if let upNext = show.upNext, let target = show.upNextTarget {
                SourcePickerSheet(target: target,
                                  title: "\(show.title) · \(code(upNext.season, upNext.episode))", known: playOptions?.sources ?? [], lookFurther: playOptions?.lookedFurther == false) { candidate in
                    play(show, target, name: nil, still: nil, candidateId: candidate.id)
                }
            }
        }
        .alert(notice ?? "", isPresented: Binding(get: { notice != nil }, set: { if !$0 { notice = nil } })) {
            Button(String(localized: "OK", bundle: .module), role: .cancel) { notice = nil }
        }
        // Asked again when Up Next moves on, or Play's answer for it could change.
        .task(id: show.upNext.map { "\($0.season)x\($0.episode)|\($0.isAvailable)|\($0.isResume)" }) {
            playOptions = nil
            playOptions = await services.titles.play(show)
        }
    }

    /// The server has sources for Up Next to choose from.
    private var hasSources: Bool { !(playOptions?.sources.isEmpty ?? true) }

    @ViewBuilder private var sourcesButton: some View {
        if hasSources {
            GlassButton(String(localized: "Sources", bundle: .module), systemImage: "rectangle.stack", iconOnly: true, size: Metrics.heroControlSize) { showUpNextSources = true }
        }
    }

    @ViewBuilder private func seasonSection(_ show: ShowDetail) -> some View {
        VStack(alignment: .leading, spacing: Metrics.space4) {
            HStack {
                Picker(String(localized: "Season", bundle: .module), selection: Binding(get: { selectedSeason ?? show.orderedSeasons.first?.season ?? 1 }, set: { selectedSeason = $0 })) {
                    ForEach(show.orderedSeasons) { s in
                        Text(s.name).tag(s.season)
                    }
                }
                .pickerStyle(.menu)
                .buttonStyle(.strataGlass)
                .tint(Theme.ink)
                Spacer()
                #if os(iOS)
                if season.value?.episodes.contains(where: { !$0.isUpcoming }) == true {
                    Menu {
                        Button { Task { await downloadSeason(show) } } label: {
                            Label(String(localized: "Download Season", bundle: .module), systemImage: "arrow.down.circle")
                        }
                        .disabled(queueingSeason)
                    } label: {
                        // Each episode's source is a search, so a season takes a while to queue.
                        Group {
                            if queueingSeason {
                                ProgressView().accessibilityLabel(Text("Finding sources", bundle: .module))
                            } else {
                                Image(systemName: "ellipsis.circle").font(.stHeadline).foregroundStyle(Theme.ink2)
                            }
                        }
                        .frame(width: 36, height: 36).contentShape(Rectangle())
                    }
                    .accessibilityLabel(Text("Season options", bundle: .module))
                }
                #endif
            }
            .padding(.horizontal, Metrics.gutter)

            switch season {
            case .loading:
                SkeletonEpisodeRows()
            case .failed(let message):
                Text(message).font(.stCallout).foregroundStyle(Theme.danger).padding(.horizontal, Metrics.gutter)
            case .loaded(let seasonDetail):
                episodeList(show, seasonDetail)
            }
        }
    }

    @ViewBuilder private func episodeList(_ show: ShowDetail, _ seasonDetail: SeasonDetail) -> some View {
        #if os(tvOS)
        // A horizontal rail of 16:9 cards, so a long season isn't a long page to scroll.
        ScrollView(.horizontal, showsIndicators: false) {
            LazyHStack(alignment: .top, spacing: Metrics.cardGap) {
                ForEach(seasonDetail.episodes) { episode in tvEpisodeCard(show, episode) }
            }
            .padding(.horizontal, Metrics.gutter)
            .padding(.vertical, Metrics.space8) // room for the focus lift
        }
        .scrollClipDisabled()
        .focusSection()
        #else
        if Metrics.isPad {
            // A horizontal shelf of 16:9 cards, like the TV app's, so a long season isn't a long page.
            ScrollView(.horizontal, showsIndicators: false) {
                LazyHStack(alignment: .top, spacing: Metrics.space4) {
                    ForEach(seasonDetail.episodes) { episode in padEpisodeCard(show, episode) }
                }
                .padding(.horizontal, Metrics.gutter)
            }
            .scrollClipDisabled()
        } else {
            LazyVStack(spacing: 0) {
                ForEach(seasonDetail.episodes) { episode in
                    episodeRow(show, episode)
                    if episode.id != seasonDetail.episodes.last?.id { Divider().overlay(Theme.hairline).padding(.leading, Metrics.space4) }
                }
            }
            .background(Theme.surface1, in: RoundedRectangle(cornerRadius: Metrics.radiusMD, style: .continuous))
            .padding(.horizontal, Metrics.gutter)
        }
        #endif
    }

    #if os(iOS)
    /// An iPad episode card: the still with progress, its download and "..." buttons on the picture, number and title below.
    private func padEpisodeCard(_ show: ShowDetail, _ episode: EpisodeItem) -> some View {
        VStack(alignment: .leading, spacing: Metrics.space2) {
            Button {
                Task { await playEpisode(show, episode) }
            } label: {
                ArtworkImage(url: episode.stillUrl, aspectRatio: 16 / 9, seed: "\(show.ref)-\(episode.id)", cornerRadius: Metrics.radiusMD)
                    .overlay(alignment: .bottom) {
                        if let progress = episode.progressFraction { ProgressBar(progress, track: .white.opacity(0.25)).padding(10) }
                    }
                    .overlay(alignment: .topLeading) {
                        if resolving == episode.id {
                            ProgressView().padding(8).background(.black.opacity(0.55), in: Circle()).padding(8)
                        } else if episode.isWatched {
                            Image(systemName: "checkmark")
                                .font(.caption.weight(.bold))
                                .foregroundStyle(.white)
                                .frame(width: 26, height: 26)
                                .background(.black.opacity(0.55), in: Circle())
                                .padding(8)
                                .accessibilityLabel(Text("Watched", bundle: .module))
                        }
                    }
            }
            .buttonStyle(FocusLiftStyle())
            .overlay(alignment: .topTrailing) {
                HStack(spacing: 2) {
                    episodeDownloadButton(show, episode)
                    Menu {
                        episodeMenu(show, episode)
                    } label: {
                        Image(systemName: "ellipsis").font(.stHeadline).foregroundStyle(.white).frame(width: 40, height: 40).contentShape(Rectangle())
                    }
                    .accessibilityLabel(Text("More", bundle: .module))
                }
                .environment(\.colorScheme, .dark)
                .background(.black.opacity(0.5), in: Capsule())
                .padding(6)
            }
            .contextMenu { episodeMenu(show, episode) }
            VStack(alignment: .leading, spacing: 3) {
                if isUpNext(show, episode) { Text("Up Next", bundle: .module).eyebrowStyle(Theme.accentText) }
                Text(verbatim: "\(episode.episode). \(episode.name)").font(.stCallout.weight(.semibold)).foregroundStyle(Theme.ink).lineLimit(2)
                Text(foot(episode)).font(.stFootnote).foregroundStyle(Theme.ink3).lineLimit(1)
                if !episode.overview.isEmpty {
                    Text(episode.overview).font(.stFootnote).foregroundStyle(Theme.ink2).lineLimit(3)
                }
            }
            .frame(maxWidth: .infinity, alignment: .topLeading)
        }
        .frame(width: 340)
    }
    #endif

    #if !os(tvOS)
    /// An episode: tap to play, a download button and a "..." menu beside it (the long-press menu's actions, in view).
    @ViewBuilder private func episodeRow(_ show: ShowDetail, _ episode: EpisodeItem) -> some View {
        #if os(iOS)
        SwipeToMark(isWatched: episode.isWatched, enabled: !episode.isUpcoming) {
            Task { await setWatched(show, episode, !episode.isWatched) }
        } content: {
            episodeRowContent(show, episode)
        }
        #else
        episodeRowContent(show, episode)
        #endif
    }

    @ViewBuilder private func episodeRowContent(_ show: ShowDetail, _ episode: EpisodeItem) -> some View {
        HStack(spacing: 0) {
            Button {
                Task { await playEpisode(show, episode) }
            } label: {
                EpisodeRow(id: "\(show.ref)-\(episode.id)",
                           number: episode.episode,
                           title: episode.name,
                           overview: episode.overview,
                           foot: foot(episode),
                           imdbRating: episode.imdbRating,
                           stillURL: episode.stillUrl,
                           progress: episode.progressFraction,
                           isCurrent: isUpNext(show, episode)) {
                    // Playable is the default, so only exceptions get an icon.
                    if resolving == episode.id {
                        ProgressView().accessibilityLabel(Text("Finding a source", bundle: .module))
                    } else if let state = rowState(episode), showsStateGlyph(state) {
                        Image(systemName: state.systemImage)
                            .font(.stHeadline)
                            .foregroundStyle(Theme.ink3)
                            .frame(width: 40, height: 40)
                            .accessibilityLabel(state.title)
                    }
                }
            }
            .buttonStyle(FocusLiftStyle())
            // Upcoming rows stay enabled so their menu is in reach.
            .contextMenu { episodeMenu(show, episode) }
            #if os(iOS)
            VStack(spacing: 0) {
                // Same column, same x, for every icon: watched check, download, "...".
                Group {
                    if episode.isWatched {
                        Image(systemName: "checkmark.circle.fill")
                            .font(.stHeadline)
                            .foregroundStyle(Theme.ink3)
                            .accessibilityLabel(Text("Watched", bundle: .module))
                    } else {
                        Color.clear
                    }
                }
                .frame(width: 40, height: 40)
                episodeDownloadButton(show, episode)
                Menu {
                    episodeMenu(show, episode)
                } label: {
                    Image(systemName: "ellipsis").font(.stHeadline).foregroundStyle(Theme.ink2).frame(width: 40, height: 40).contentShape(Rectangle())
                }
                .accessibilityLabel(Text("More", bundle: .module))
            }
            .padding(.trailing, Metrics.space2)
            #endif
        }
    }
    #endif

    private func isUpNext(_ show: ShowDetail, _ episode: EpisodeItem) -> Bool {
        show.upNext.map { $0.season == episode.season && $0.episode == episode.episode } ?? false
    }

    /// What the long-press menu and the "..." menu offer.
    @ViewBuilder private func episodeMenu(_ show: ShowDetail, _ episode: EpisodeItem) -> some View {
        Button { Task { await setWatched(show, episode, !episode.isWatched) } } label: {
            Label(episode.isWatched ? String(localized: "Mark as Unwatched", bundle: .module) : String(localized: "Mark as Watched", bundle: .module), systemImage: episode.isWatched ? "eye.slash" : "eye")
        }
        if episode.isAvailable {
            Button { play(show, episode.target(show: show.ref), name: episode.name, still: episode.stillUrl, startMs: 0) } label: {
                Label(String(localized: "Play from Beginning", bundle: .module), systemImage: "arrow.counterclockwise")
            }
        }
        if !episode.isUpcoming {
            Button { sourcesFor = episode } label: { Label(String(localized: "Choose Source", bundle: .module), systemImage: "rectangle.stack") }
        }
        #if os(iOS)
        if !episode.isUpcoming {
            if let item = DownloadStore.shared.item(signInID: services.store.activeID, target: episode.target(show: show.ref)) {
                DownloadActions(item: item)
            } else {
                Button { downloadFor = episode } label: { Label(String(localized: "Download Episode", bundle: .module), systemImage: "arrow.down.circle") }
            }
        }
        #endif
    }

    #if os(iOS)
    /// Download, its progress, or a check once it's on the device; a menu when there's something to do with it.
    @ViewBuilder private func episodeDownloadButton(_ show: ShowDetail, _ episode: EpisodeItem) -> some View {
        if episode.isUpcoming {
            Color.clear.frame(width: 40, height: 40)
        } else if let item = DownloadStore.shared.item(signInID: services.store.activeID, target: episode.target(show: show.ref)) {
            Menu {
                DownloadActions(item: item)
            } label: {
                DownloadStateLabel(item: item).font(.stHeadline).foregroundStyle(Theme.ink2).frame(width: 40, height: 40).contentShape(Rectangle())
            }
        } else {
            Button { downloadFor = episode } label: {
                Image(systemName: "arrow.down.circle").font(.stHeadline).foregroundStyle(Theme.ink2).frame(width: 40, height: 40).contentShape(Rectangle())
            }
            .accessibilityLabel(Text("Download Episode", bundle: .module))
        }
    }
    #endif

    #if os(tvOS)
    private func tvEpisodeCard(_ show: ShowDetail, _ episode: EpisodeItem) -> some View {
        Button {
            Task { await playEpisode(show, episode) }
        } label: {
            VStack(alignment: .leading, spacing: Metrics.space3) {
                ArtworkImage(url: episode.stillUrl, aspectRatio: 16 / 9, seed: "\(show.ref)-\(episode.id)", cornerRadius: Metrics.radiusSM)
                    .hoverEffectDisabled()
                    .overlay(alignment: .bottom) {
                        if let progress = episode.progressFraction { ProgressBar(progress, track: .white.opacity(0.25)).padding(10) }
                    }
                    .overlay(alignment: .topTrailing) {
                        if resolving == episode.id {
                            ProgressView().padding(10)
                        } else if let state = rowState(episode) {
                            Image(systemName: state.systemImage)
                                .font(.system(size: 22, weight: .semibold))
                                .foregroundStyle(.white)
                                .padding(10)
                                .background(.black.opacity(0.55), in: Circle())
                                .padding(10)
                                .accessibilityLabel(state.title)
                        }
                    }
                VStack(alignment: .leading, spacing: 6) {
                    if isUpNext(show, episode) { Text("Up Next", bundle: .module).eyebrowStyle(Theme.accentText) }
                    Text(verbatim: "\(episode.episode). \(episode.name)").font(.system(size: 28, weight: .semibold)).foregroundStyle(Theme.ink).lineLimit(2)
                    Text(foot(episode)).font(.system(size: 22)).foregroundStyle(Theme.ink3, focused: Theme.ink2).lineLimit(1)
                }
                .frame(maxWidth: .infinity, minHeight: 130, alignment: .topLeading)
            }
            .frame(width: 400)
            .padding(Metrics.space4)
        }
        // A native TV card per episode, which lifts on focus.
        .buttonStyle(.card)
        // Upcoming episodes stay enabled: a disabled card can't take focus, so the rest of the season would be out of reach.
        .contextMenu { episodeMenu(show, episode) }
    }
    #endif

    /// Separate cards on the TV; one panel with dividers elsewhere.
    private static var episodeGap: CGFloat { Metrics.isTV ? Metrics.space5 : 0 }

    /// On iOS the buttons sit in their own column, so the watched check moves there too.
    private func showsStateGlyph(_ state: Availability) -> Bool {
        #if os(iOS)
        return false
        #else
        return true
        #endif
    }

    private func rowState(_ e: EpisodeItem) -> Availability? {
        if e.isWatched { return .watched }
        // Whether one that's out has a source is only known on a tap (a search each).
        if e.isUpcoming { return .unavailable }
        return nil
    }

    private func foot(_ e: EpisodeItem) -> String {
        var parts: [String] = []
        if let date = e.airDateValue { parts.append(date.formatted(date: .abbreviated, time: .omitted)) }
        if let runtime = e.runtimeText { parts.append(runtime) }
        if let p = e.progress, p.isResumable, let left = Formatting.remaining(ms: p.remainingMs) { parts.append(left) }
        if e.isUpcoming { parts.append(String(localized: "Coming soon", bundle: .module)) }
        return parts.joined(separator: " · ")
    }

    /// How far into the Up Next episode you are, when it's a resume and its season has loaded.
    private func resumeProgress(_ show: ShowDetail) -> WatchProgress? {
        guard let next = show.upNext, next.isResume else { return nil }
        return episodeProgress["s\(next.season)e\(next.episode)"].flatMap { $0.isResumable ? $0 : nil }
    }

    #if os(iOS)
    /// Queues every episode of the season that's out and not on the device yet, each from the
    /// source a tap on it would play (the library's copy, else the first the server finds),
    /// with the device's network settings. Episodes with no source, or whose source TorBox is
    /// still fetching, are passed over and named; any other problem stops it.
    private func downloadSeason(_ show: ShowDetail) async {
        guard !queueingSeason, let episodes = season.value?.episodes else { return }
        queueingSeason = true
        defer { queueingSeason = false }
        let todo = episodes.filter {
            !$0.isUpcoming && DownloadStore.shared.item(signInID: services.store.activeID, target: $0.target(show: show.ref)) == nil
        }
        guard !todo.isEmpty else {
            notice = String(localized: "This season's episodes are already downloaded or downloading.", bundle: .module)
            return
        }
        var queued = 0
        var gettingReady: [String] = []
        var noSource: [String] = []
        var problem: String?
        for episode in todo {
            guard let choice = await services.titles.play(episode, of: show.ref) else {
                noSource.append(episode.code)
                continue
            }
            switch await services.startDownload(choice.target, candidateId: choice.candidateId, title: show.title,
                                                subtitle: "\(episode.code) · \(episode.name)", artworkURL: episode.stillUrl ?? show.backdropUrl) {
            case .started: queued += 1
            case .preparing: gettingReady.append(episode.code)
            case .failed(let message): problem = message
            }
            if problem != nil { break }
        }
        var parts: [String] = []
        if queued > 0 { parts.append(String(localized: "Downloading \(queued) episodes. Follow them in Downloads.", bundle: .module)) }
        if !gettingReady.isEmpty {
            parts.append(String(localized: "TorBox is getting \(gettingReady.formatted(.list(type: .and))) ready first. Download again in a few minutes.", bundle: .module))
        }
        if !noSource.isEmpty { parts.append(String(localized: "No source found for \(noSource.formatted(.list(type: .and))).", bundle: .module)) }
        if let problem { parts.append(problem) }
        notice = parts.joined(separator: " ")
    }
    #endif

    private func code(_ s: Int, _ e: Int) -> String { String(localized: "S\(s) · E\(e)", bundle: .module) }
    private func seasonCount(_ show: ShowDetail) -> String? {
        let n = show.seasons.filter { !$0.isSpecials }.count
        return n > 0 ? String(localized: "\(n) Seasons", bundle: .module) : nil
    }
    private func currentSeason(_ show: ShowDetail) -> Int { selectedSeason ?? show.orderedSeasons.first?.season ?? 1 }

    private func play(_ show: ShowDetail, _ target: PlaybackTarget, name: String?, still: URL?, candidateId: String? = nil, startMs: Int? = nil) {
        let subtitle = [code(target.season ?? 0, target.episode ?? 0), name].compactMap { $0 }.joined(separator: " · ")
        services.play(WatchRequest(target: target,
                                   meta: PlaybackMeta(title: show.title, subtitle: subtitle, artworkURL: still ?? show.backdropUrl, logoURL: show.logoUrl),
                                   candidateId: candidateId, startMs: startMs))
    }

    /// An episode plays from the library, else from the first source the server finds.
    private func playEpisode(_ show: ShowDetail, _ episode: EpisodeItem) async {
        if episode.isUpcoming {
            notice = String(localized: "\(code(episode.season, episode.episode)) hasn't aired yet.", bundle: .module)
            return
        }
        // One lookup at a time: a second tap mustn't open the player twice.
        guard resolving == nil else { return }
        resolving = episode.id
        defer { resolving = nil }
        if let choice = await services.titles.play(episode, of: show.ref) {
            services.play(choice, title: show.title, artworkURL: episode.stillUrl ?? show.backdropUrl, logoURL: show.logoUrl)
        } else {
            notice = String(localized: "No source found for \(code(episode.season, episode.episode)).", bundle: .module)
        }
    }

    private func load(force: Bool = false) async {
        await services.loadCached(force: force, { try await $0.showPage(ref, $1) }) { result in
            // Fades in over the skeleton the first time; later reloads swap in place.
            if case .loading = detail {
                withAnimation(.easeOut(duration: 0.25)) { loaded(result) }
            } else {
                loaded(result)
            }
        }
    }

    private func loaded(_ result: Loadable<ShowDetail>) {
        detail = result
        guard let show = result.value else { return }
        inWatchlist = show.inWatchlist
        if selectedSeason == nil { selectedSeason = show.openingSeason }
    }

    /// `quietly` keeps the current episodes on screen while refreshing their progress.
    private func loadSeason(quietly: Bool = false, force: Bool = false) async {
        guard let n = selectedSeason else { return }
        if !quietly { season = .loading }
        await services.loadCached(force: force, { try await $0.season(show: ref, n, $1) }) { result in
            season = result
            for episode in result.value?.episodes ?? [] {
                if let progress = episode.progress { episodeProgress[episode.id] = progress } else { episodeProgress[episode.id] = nil }
            }
        }
    }

    /// The page reloads (with Up Next) on the change that follows.
    private func setWatched(_ show: ShowDetail, _ episode: EpisodeItem, _ watched: Bool) async {
        try? await services.titles.setWatched(episode.target(show: show.ref), watched)
    }

    private func toggleWatchlist(_ show: ShowDetail) async {
        inWatchlist.toggle()
        listTaps += 1
        let on = inWatchlist
        do { try await services.titles.setOnList(show.ref, on) } catch { inWatchlist = !on }
    }
}


#if os(iOS)
/// Swipe a row left to mark it watched (or unwatched), like Mail's swipe actions: the row
/// follows the finger, an eye shows behind it, and past the threshold it commits on release.
private struct SwipeToMark<Content: View>: View {
    let isWatched: Bool
    let enabled: Bool
    let action: () -> Void
    @ViewBuilder let content: () -> Content

    @State private var offset: CGFloat = 0
    @State private var armed = false
    private let threshold: CGFloat = 90

    var body: some View {
        content()
            .offset(x: offset)
            .background(alignment: .trailing) {
                if offset < -4 {
                    ZStack(alignment: .trailing) {
                        RoundedRectangle(cornerRadius: Metrics.radiusMD, style: .continuous)
                            .fill(armed ? Theme.ink : Theme.surface2)
                        Label(isWatched ? String(localized: "Unwatched", bundle: .module) : String(localized: "Watched", bundle: .module),
                              systemImage: isWatched ? "eye.slash" : "eye")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(armed ? Theme.bg : Theme.ink)
                            .padding(.trailing, Metrics.space5)
                    }
                    .transition(.opacity)
                }
            }
            .simultaneousGesture(
                DragGesture(minimumDistance: 24)
                    .onChanged { value in
                        guard enabled, abs(value.translation.width) > abs(value.translation.height) * 1.5 else { return }
                        offset = min(0, max(value.translation.width, -160))
                        let nowArmed = offset <= -threshold
                        if nowArmed != armed {
                            armed = nowArmed
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        }
                    }
                    .onEnded { _ in
                        let commit = armed
                        withAnimation(.snappy(duration: 0.25)) { offset = 0; armed = false }
                        if commit { action() }
                    }
            )
            .accessibilityAction(named: Text(isWatched ? "Mark as Unwatched" : "Mark as Watched", bundle: .module)) {
                if enabled { action() }
            }
    }
}
#endif
