import SwiftUI
import StrataKit
import StrataDesign
import StrataPlayerUI

struct MovieDetailView: View {
    @Environment(AppServices.self) private var services
    @Environment(\.dismiss) private var dismiss
    let ref: TitleRef
    @State private var detail: Loadable<MovieDetail> = .loading
    @State private var inWatchlist = false
    /// Counts your My List taps, for the haptic (not the page loading it).
    @State private var listTaps = 0
    /// What Play does, and the sources behind it; nil until the server answers.
    @State private var playOptions: PlayOptions?
    @State private var showSources = false

    var body: some View {
        ScrollView {
            switch detail {
            case .loading:
                DetailSkeleton()
            case .failed(let message):
                MessageView(systemImage: "exclamationmark.triangle", title: String(localized: "Couldn't load this movie", bundle: .module), message: message, actionTitle: String(localized: "Try Again", bundle: .module)) {
                    Task { await load() }
                }
                .frame(minHeight: 500)
            case .loaded(let movie):
                content(movie)
            }
        }
        .heroUnderBar()
        .background(Theme.bg.ignoresSafeArea())
        .fullBleedOnTV()
        #if os(tvOS)
        .toolbar(.hidden, for: .tabBar)
        // Content loads after the page appears, so focus Play once it's there
        // (otherwise the back button gets it).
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
        .refreshable { await load(force: true) }
        #endif
        .onAppear { if case .loading = detail, case .movie(let movie) = services.readyPage(ref) { loaded(.loaded(movie)) } }
        .task { await load() }
        .onChange(of: services.progressRevision) { Task { await load() } }
    }

    @ViewBuilder private func content(_ movie: MovieDetail) -> some View {
        VStack(alignment: .leading, spacing: Metrics.railGap) {
            HeroBillboard(id: movie.id,
                          backdropURL: movie.backdropUrl,
                          fallbackURL: movie.posterUrl,
                          title: movie.title,
                          logoURL: movie.logoUrl,
                          // The age rating is a badge, with the picture and sound of the copy Play picks.
                          meta: [movie.genres.first, movie.yearText, movie.runtimeText, movie.ratings.tmdbStar(movie.ratingText)].compactMap { $0 },
                          ratings: movie.ratings.badges,
                          specs: titleBadges(certification: movie.certification, file: bestFile(movie)),
                          overview: movie.overview, featured: Metrics.isTV,
                          credits: [HeroCredit(String(localized: "Starring", bundle: .module), movie.cast.prefix(3).map(\.name)), HeroCredit(String(localized: "Director", bundle: .module), movie.directors)].filter { !$0.names.isEmpty }) {
                HeroActions {
                    // Plays when it's in the library or the server lists a source for it.
                    if let choice = playChoice(movie) {
                        // A resume carries its progress in the button.
                        let resume = movie.progress.flatMap { $0.isResumable ? $0 : nil }
                        PlayButton(choice.label, maxWidth: Metrics.heroPlayWidth, size: Metrics.heroControlSize,
                                   progress: resume?.fraction, progressLabel: resume.flatMap { Formatting.remaining(ms: $0.remainingMs) }) {
                            services.play(choice, title: movie.title, artworkURL: movie.backdropUrl ?? movie.posterUrl, logoURL: movie.logoUrl)
                        }
                            .glassEffectID("play", in: namespace)
                            #if os(tvOS)
                            .focused($heroFocus, equals: .play)
                            #endif
                    }
                } rest: {
                    GlassButton(inWatchlist ? String(localized: "In My List", bundle: .module) : String(localized: "My List", bundle: .module), systemImage: inWatchlist ? "checkmark" : "plus", iconOnly: true, size: Metrics.heroControlSize) {
                        Task { await toggleWatchlist(movie) }
                    }
                    .sensoryFeedback(.selection, trigger: listTaps)
                    #if os(tvOS)
                    .focused($heroFocus, equals: .list)
                    #endif
                    RateButton(ref: movie.ref, rating: movie.myRating)
                    if let remind = movie.remind { RemindButton(ref: movie.ref, reminder: remind) }
                    #if os(iOS)
                    // The hero keeps to Play and a few buttons, as the TV app does: Download
                    // and Share are in the toolbar, Sources and the trailer under "More".
                    TitleMoreMenu(onSources: hasSources ? { showSources = true } : nil, trailer: movie.trailer?.youtubeURL)
                    #else
                    sourcesButton
                    if let trailer = movie.trailer?.youtubeURL { TrailerButton(url: trailer) }
                    #endif
                }
            }
            #if os(tvOS)
            // Part of the hero, so it scrolls away with it instead of floating over the page.
            .overlay(alignment: .topLeading) { TVBackButton { dismiss() } }
            #endif

            if let playOptions, playOptions.choice == nil {
                AvailabilityLabel(.unavailable).padding(.horizontal, Metrics.gutter)
            }

            CastRail(people: castAndCrew(cast: movie.cast, crew: movie.crew), withCrew: movie.crew?.isEmpty == false)

            VideosRail(videos: movie.videos ?? [])

            RelatedRail(titles: movie.related)

            if !movie.recommendations.isEmpty {
                Rail(String(localized: "More Like This", bundle: .module)) {
                    ForEach(movie.recommendations) { card in
                        NavigationLink(value: card.route) { PosterCardLabel(card: card) }.cardButtonStyle().zoomSource(card.route)
                    }
                }
            }

            InfoSections(sections: [
                InfoSection(title: String(localized: "Information", bundle: .module), rows: [
                    (String(localized: "Original Title", bundle: .module), movie.anime?.originalTitle ?? ""),
                    (String(localized: "Studio", bundle: .module), movie.anime?.studios.joined(separator: ", ") ?? ""),
                    (String(localized: "Directed by", bundle: .module), movie.directors.joined(separator: ", ")),
                    (String(localized: "Genres", bundle: .module), movie.genres.joined(separator: ", ")),
                    (String(localized: "Released", bundle: .module), Formatting.date(movie.releaseDate)?.formatted(date: .abbreviated, time: .omitted) ?? ""),
                    (String(localized: "Run Time", bundle: .module), movie.runtimeText ?? ""),
                    (String(localized: "Rated", bundle: .module), movie.certification ?? ""),
                    (String(localized: "Regions of Origin", bundle: .module), InfoSection.regions(movie.regions)),
                    (String(localized: "Rating", bundle: .module), movie.ratingText.map { "\($0) / 10" } ?? ""),
                    (String(localized: "AniList score", bundle: .module), movie.anime?.scoreText ?? ""),
                ]),
                .languages(original: movie.originalLanguage, spoken: movie.spokenLanguages, file: bestFile(movie)),
            ])
        }
        .padding(.bottom, Metrics.space12)
        #if os(iOS)
        .toolbar {
            ToolbarItemGroup(placement: .primaryAction) {
                if playChoice(movie) != nil { downloadButton(movie).environment(\.inToolbar, true) }
                ShareTitleToolbarButton(ref: movie.ref, title: movie.title)
            }
        }
        #endif
        .pickerSheet(isPresented: $showSources) {
            // In the library, the page has only library sources: the sheet asks the server for more.
            SourcePickerSheet(target: movie.target, title: movie.title, known: playOptions?.sources ?? [], lookFurther: playOptions?.lookedFurther == false) { candidate in
                play(movie, candidateId: candidate.id)
            }
        }
        // Asked again only when Play's answer could change (it joins the library, or Play becomes Resume).
        .task(id: "\(movie.isAvailable)|\(movie.resumeMs != nil)") {
            playOptions = nil
            playOptions = await services.titles.play(movie)
        }
    }

    @Namespace private var namespace

    /// The copy Play would pick (`PlayOptions.playCandidate`); before the server answers,
    /// the library's, the one you picked last first.
    private func bestFile(_ movie: MovieDetail) -> Candidate? {
        playOptions?.playCandidate ?? movie.sources.first { $0.picked == true } ?? movie.sources.first
    }

    /// The server has sources to choose from.
    private var hasSources: Bool { !(playOptions?.sources.isEmpty ?? true) }

    @ViewBuilder private var sourcesButton: some View {
        if hasSources {
            GlassButton(String(localized: "Sources", bundle: .module), systemImage: "rectangle.stack", iconOnly: true, size: Metrics.heroControlSize) { showSources = true }
        }
    }

    #if os(iOS)
    private func downloadButton(_ movie: MovieDetail) -> some View {
        DownloadButton(target: movie.target, title: movie.title, subtitle: movie.yearText,
                       artworkURL: movie.backdropUrl ?? movie.posterUrl, known: playOptions?.sources ?? [])
    }
    #endif

    /// The server's answer once it's in; until then, the library's.
    private func playChoice(_ movie: MovieDetail) -> PlayChoice? { (playOptions ?? TitleActions.libraryPlay(movie)).choice }
    #if os(tvOS)
    @FocusState private var heroFocus: HeroFocus?
    enum HeroFocus: Hashable { case play, list }
    /// Play is on the page (the library has it, or the server found a source).
    private var hasPlay: Bool { detail.value.flatMap(playChoice) != nil }
    #endif

    private func play(_ movie: MovieDetail, candidateId: String? = nil) {
        services.play(WatchRequest(target: movie.target,
                                   meta: PlaybackMeta(title: movie.title, subtitle: movie.yearText, artworkURL: movie.backdropUrl ?? movie.posterUrl, logoURL: movie.logoUrl),
                                   candidateId: candidateId))
    }

    private func load(force: Bool = false) async {
        await services.loadCached(force: force, { try await $0.movie(ref, $1) }) { result in
            // Fades in over the skeleton the first time; later reloads swap in place.
            if case .loading = detail {
                withAnimation(.easeOut(duration: 0.25)) { loaded(result) }
            } else {
                loaded(result)
            }
        }
    }

    private func loaded(_ result: Loadable<MovieDetail>) {
        detail = result
        if let movie = result.value { inWatchlist = movie.inWatchlist }
    }

    private func toggleWatchlist(_ movie: MovieDetail) async {
        inWatchlist.toggle()
        listTaps += 1
        let on = inWatchlist
        do { try await services.titles.setOnList(movie.ref, on) } catch { inWatchlist = !on }
    }
}

/// "Other Seasons": an anime's sequels and prequels, when the server lists them.
struct RelatedRail: View {
    let titles: [TitleCard]

    var body: some View {
        if !titles.isEmpty {
            Rail(String(localized: "Other Seasons", bundle: .module)) {
                ForEach(titles) { card in
                    NavigationLink(value: card.route) { PosterCardLabel(card: card) }.cardButtonStyle().zoomSource(card.route)
                }
            }
        }
    }
}

/// The cast, then who made it (directors, writers, a show's creators): "Cast & Crew", as in
/// the TV app. A crew member's job stands where an actor's part would.
struct CastRail: View {
    let people: [CastMember]
    var withCrew = false

    init(people: [CastMember], withCrew: Bool = false) {
        self.people = people
        self.withCrew = withCrew
    }

    init(cast: [CastMember]) {
        self.init(people: Array(cast.prefix(15)))
    }

    var body: some View {
        if !people.isEmpty {
            Rail(withCrew ? String(localized: "Cast & Crew", bundle: .module) : String(localized: "Cast", bundle: .module)) {
                ForEach(people) { person in
                    Group {
                        if let id = person.personId {
                            NavigationLink(value: Route.person(id)) { member(person) }
                        } else {
                            // No page for them yet: still a button, so the TV can reach past them.
                            Button {} label: { member(person) }
                        }
                    }
                    .cardButtonStyle()
                    .accessibilityLabel([person.name, person.character].compactMap { $0 }.joined(separator: ", "))
                }
            }
        }
    }

    private func member(_ person: CastMember) -> some View {
        VStack(spacing: Metrics.space2) {
            // Cached and decoded off the main thread, so scrolling the rail back doesn't flash.
            RemoteImage(url: person.profileUrl, maxPixel: Int(avatar * 3)) {
                Theme.surface2.overlay { Text(person.name.prefix(1)).font(.stTitle2).foregroundStyle(Theme.ink3) }
            }
            .frame(width: avatar, height: avatar)
            .clipShape(Circle())
            Text(person.name).font(.stFootnote.weight(.semibold)).foregroundStyle(Theme.ink)
                .lineLimit(Metrics.isTV ? 2 : 1).multilineTextAlignment(.center)
            if let character = person.character { Text(character).font(.caption).foregroundStyle(Theme.ink3).lineLimit(1) }
        }
        .frame(width: avatar + Self.columnExtra)
    }

    /// Room past the photo for the name: on the TV, enough that most names fit.
    #if os(tvOS)
    static let columnExtra: CGFloat = 70
    #else
    static let columnExtra: CGFloat = 16
    #endif

    private var avatar: CGFloat { Self.avatar }

    /// About the TV app's: names fit under them, and the faces read at a glance.
    #if os(tvOS)
    static let avatar: CGFloat = 140
    #else
    @MainActor static var avatar: CGFloat { Metrics.isPad ? 112 : 96 }
    #endif
}

/// A detail page while it loads, laid out like one (hero, then Cast, then a poster
/// rail) so the page doesn't jump when it arrives.
struct DetailSkeleton: View {
    var body: some View {
        VStack(alignment: .leading, spacing: Metrics.railGap) {
            // Title pages use the featured layout on the TV.
            SkeletonHero(featured: Metrics.isTV)
            SkeletonRail(width: CastRail.avatar, circle: true)
            SkeletonRail(width: Metrics.posterWidth)
        }
        .padding(.bottom, Metrics.space12)
        .allowsHitTesting(false)
    }
}

/// Opens the trailer on YouTube: a round glass button, or a captioned icon on iPhone.
/// Not on tvOS, which has no browser to hand YouTube links to.
struct TrailerButton: View {
    let url: URL
    @Environment(\.captionedActions) private var captioned

    var body: some View {
        #if !os(tvOS)
        if captioned {
            Link(destination: url) { ActionCaption(String(localized: "Trailer", bundle: .module), systemImage: "play.rectangle") }
                .buttonStyle(CaptionButtonStyle())
        } else {
            plain
        }
        #endif
    }

    #if !os(tvOS)
    private var plain: some View {
        Link(destination: url) {
            Image(systemName: "play.rectangle").font(.stHeadline).frame(minHeight: 30)
        }
        .buttonStyle(.strataGlass)
        .buttonBorderShape(.circle)
        .controlSize(.large)
        .tint(Theme.ink)
        .accessibilityLabel(Text("Trailer", bundle: .module))
    }
    #endif
}

/// The hero's actions. On iPhone: Play in the middle with a few icon-over-caption buttons
/// under it (My List, Rate, More), centred with room between them. On iPad and the TV: Play
/// and round Liquid Glass buttons in one row, like Home's hero. Download and Share are in
/// the toolbar on iPhone and iPad.
struct HeroActions<Play: View, Rest: View>: View {
    let play: Play
    let rest: Rest

    init(@ViewBuilder play: () -> Play, @ViewBuilder rest: () -> Rest) {
        self.play = play()
        self.rest = rest()
    }

    var body: some View {
        #if os(iOS)
        if Metrics.isPad {
            play
            rest
        } else {
            VStack(spacing: Metrics.space4) {
                play
                HStack(alignment: .top, spacing: Metrics.space2) { rest }
                    .environment(\.captionedActions, true)
            }
            .frame(maxWidth: .infinity)
        }
        #else
        play
        rest
        #endif
    }
}

#if os(iOS)
/// Shares a link to the title (`strata://title/<ref>`, which opens its page in Strata).
struct ShareTitleButton: View {
    let ref: TitleRef
    let title: String
    @Environment(\.captionedActions) private var captioned

    var body: some View {
        if let url = URL(string: "strata://title/\(ref)") {
            if captioned {
                ShareLink(item: url, subject: Text(title), message: Text(title)) {
                    ActionCaption(String(localized: "Share", bundle: .module), systemImage: "square.and.arrow.up")
                }
                .buttonStyle(CaptionButtonStyle())
            } else {
                ShareLink(item: url, subject: Text(title), message: Text(title)) {
                    Image(systemName: "square.and.arrow.up").font(.stHeadline).frame(minHeight: 30)
                }
                .buttonStyle(.strataGlass)
                .buttonBorderShape(.circle)
                .controlSize(.large)
                .tint(Theme.ink)
                .accessibilityLabel(Text("Share", bundle: .module))
            }
        }
    }
}
#endif

/// "Trailers & Extras": YouTube trailers, teasers, clips and featurettes.
struct VideosRail: View {
    let videos: [TitleVideo]

    var body: some View {
        #if !os(tvOS)
        if !videos.isEmpty {
            Rail(String(localized: "Trailers & Extras", bundle: .module)) {
                ForEach(videos.filter { $0.watchURL != nil }) { video in
                    Link(destination: video.watchURL!) {
                        VStack(alignment: .leading, spacing: Metrics.space2) {
                            ArtworkImage(url: video.safeThumbnailURL, aspectRatio: 16 / 9, seed: video.key)
                                .overlay {
                                    Image(systemName: "play.fill")
                                        .font(.stHeadline)
                                        .foregroundStyle(Theme.onArtwork)
                                        .frame(width: 44, height: 44)
                                        .glassEffect(.regular, in: .circle)
                                }
                            VStack(alignment: .leading, spacing: 2) {
                                Text(video.name).font(.subheadline.weight(.semibold)).foregroundStyle(Theme.ink).lineLimit(1)
                                Text(video.type).font(.stFootnote).foregroundStyle(Theme.ink3)
                            }
                        }
                        .frame(width: Metrics.landscapeWidth)
                    }
                    .cardButtonStyle()
                    .accessibilityLabel("\(video.type): \(video.name)" as String)
                }
            }
        }
        #endif
    }
}

#if os(tvOS)
/// tvOS has no navigation bar on full-screen detail pages, so this gives a visible
/// way back alongside the remote's Menu button.
struct TVBackButton: View {
    let action: () -> Void

    var body: some View {
        // Lines up with the title's left edge (the page bleeds under the side safe
        // area, so the gutter alone is the inset) and sits at the top safe margin.
        GlassButton(String(localized: "Back", bundle: .module), systemImage: "chevron.left", iconOnly: true, action: action)
            .padding(.leading, Metrics.gutter)
            .padding(.top, 60)
            .ignoresSafeArea()
    }
}
#endif
