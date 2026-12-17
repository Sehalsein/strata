import SwiftUI
import StrataKit
import StrataDesign

/// Chooses between connecting, "Who's watching?", picking a library, and the main app.
public struct RootView: View {
    @Environment(AppServices.self) private var services

    public init() {}

    /// With no connection, the profile's downloads (when it has some) instead of pages
    /// that can't load.
    private var showsOfflineDownloads: Bool {
        #if os(iOS)
        !services.isOnline && DownloadStore.shared.items(for: services.store.activeID).contains(where: \.isDone)
        #else
        false
        #endif
    }

    /// `-StrataWhoIsWatching YES` (debug builds) opens on "Who's watching?" without signing
    /// out, for screenshots; picking a profile carries on into the app as usual.
    @State private var debugWhoIsWatching: Bool = {
        #if DEBUG
        UserDefaults.standard.bool(forKey: "StrataWhoIsWatching")
        #else
        false
        #endif
    }()

    public var body: some View {
        Group {
            if services.store.signIns.isEmpty {
                ConnectView()
            } else if showsOfflineDownloads {
                #if os(iOS)
                OfflineDownloadsView()
                #endif
            } else if !services.store.isSignedIn || debugWhoIsWatching {
                WhoIsWatchingView { debugWhoIsWatching = false }
            } else if services.store.active?.mustChangePassword == true {
                ChooseNewPasswordView()
            } else if services.store.needsHousehold {
                HouseholdPickerView()
            } else {
                // A new account or household starts the app afresh: nothing from the last
                // one's screens or caches carries over.
                MainShell()
                    .id("\(services.store.activeID ?? "")/\(services.store.active?.household?.id ?? "")")
            }
        }
        .background(Theme.bg.ignoresSafeArea())
        #if os(tvOS)
        // Focused tvOS controls turn white; an accent-coloured label on white doesn't read,
        // so tvOS keeps the system's own focus colors.
        .preferredColorScheme(.dark)
        #else
        .tint(Theme.accentText)
        #endif
        // At launch and on every switch: find the server, check the session is still good
        // and refresh the account and household.
        .task(id: services.store.activeID) {
            services.syncTopShelfOwner()
            guard services.store.activeID != nil else { return }
            _ = await services.store.connect()
            services.refreshClient()
        }
        .onChange(of: services.store.activeID) { services.refreshClient() }
        .fullScreenCover(item: Binding(get: { services.watching }, set: { services.watching = $0 })) { request in
            WatchView(request: request)
        }
        // A member's sign-in QR code was scanned: confirm, then sign in as them.
        .sheet(item: Binding(get: { services.coordinator.pendingSignIn }, set: { services.coordinator.pendingSignIn = $0 })) { request in
            SignInCodeView(request: request)
        }
        // An invitation's QR code or link: create the account (or sign in) and join.
        .sheet(item: Binding(get: { services.coordinator.pendingInvite }, set: { services.coordinator.pendingInvite = $0 })) { request in
            InviteView(request: request)
        }
        #if os(iOS)
        // A password-reset email's link: choose a new password, then sign in with it.
        .sheet(item: Binding(get: { services.coordinator.pendingReset }, set: { services.coordinator.pendingReset = $0 })) { request in
            ResetPasswordView(request: request)
        }
        // A TV's sign-in link was opened: confirm and approve it.
        .sheet(item: Binding(get: { services.store.signIns.isEmpty ? nil : services.coordinator.pendingLink },
                             set: { services.coordinator.pendingLink = $0 })) { request in
            ApproveDeviceView(request: request)
        }
        // A TV's "Sign in with your phone" code: send it this phone's server, then approve.
        .sheet(item: Binding(get: { services.store.signIns.isEmpty ? nil : services.coordinator.pendingTVLink },
                             set: { services.coordinator.pendingTVLink = $0 })) { request in
            PhoneLinkTVView(request: request)
        }
        #endif
    }
}

enum AppTab: String, Hashable { case home, movies, shows, anime, calendar, search, myList, downloads, profile }

/// The signed-in app: a floating Liquid Glass tab bar (iPhone), a sidebar
/// that adapts to a tab bar (iPad), or the TV app's sidebar (tvOS).
struct MainShell: View {
    @Environment(AppServices.self) private var services
    @Environment(\.scenePhase) private var scenePhase
    @State private var tab: AppTab = Self.launchTab
    @State private var showSettings = Self.launchSettings
    /// Every tab's pushed pages, so Menu on the TV can go back from anywhere (see below).
    @State private var paths = TabPaths()
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var sizeClass
    /// The profile card, while it's open (from the avatar in a page's toolbar).
    @State private var profileCard: ProfileCardRequest?
    #endif
    #if os(tvOS)
    /// The account's picture (or initial) for the sidebar, as the TV app shows its user.
    @State private var profileIcon: UIImage?
    @State private var showTVSettings = false
    #endif

    /// Whether the iPad sidebar (with My List, Downloads and the profile) is showing. Not
    /// in a narrow window (Split View, Slide Over), where it collapses to the tab bar.
    private var showsSidebar: Bool {
        #if os(iOS)
        Self.sidebar && sizeClass != .compact
        #else
        false
        #endif
    }

    /// DEBUG: `-StrataTab search` opens a tab and `-StrataSettings YES` the Settings
    /// sheet at launch, for screenshots and UI tests.
    private static var launchTab: AppTab {
        #if DEBUG
        UserDefaults.standard.string(forKey: "StrataTab").flatMap(AppTab.init(rawValue:)) ?? .home
        #else
        .home
        #endif
    }

    /// iPad's sidebar also lists My List, Calendar and the profile, like the TV app's
    /// Library and account; the tab bar keeps the same five tabs as iPhone.
    private static var sidebar: Bool {
        #if os(iOS)
        Metrics.isPad
        #else
        false
        #endif
    }

    private static var launchSettings: Bool {
        #if DEBUG && os(iOS)
        UserDefaults.standard.bool(forKey: "StrataSettings")
        #else
        false
        #endif
    }

    var body: some View {
        TabView(selection: $tab) {
            #if os(tvOS)
            // Like the TV app's sidebar: the account first, then Search, the pages, and
            // the library. The account has switching accounts, households and sign-out.
            Tab(value: AppTab.profile) {
                // "Who's watching?", one press from anywhere (Menu, then the account); a
                // pick goes back to Home as the new profile. Settings is under the faces.
                WhoIsWatchingView(onSettings: { showTVSettings = true }, onPicked: { tab = .home })
                    .pickerSheet(isPresented: $showTVSettings) { SettingsView() }
            } label: {
                Label {
                    Text(services.store.active?.name ?? "Profile")
                } icon: {
                    if let profileIcon {
                        Image(uiImage: profileIcon).renderingMode(.original)
                    } else {
                        Image(systemName: "person.crop.circle")
                    }
                }
            }
            Tab(value: AppTab.search, role: .search) {
                SearchTab()
            }
            #endif
            Tab(String(localized: "Home", bundle: .module), systemImage: "house", value: AppTab.home) {
                StackHost(tab: .home) { HomeView() }
            }
            Tab(String(localized: "Movies", bundle: .module), systemImage: "film", value: AppTab.movies) {
                StackHost(tab: .movies) { BrowseView(type: .movie) }
            }
            Tab(String(localized: "Shows", bundle: .module), systemImage: "tv", value: AppTab.shows) {
                StackHost(tab: .shows) { BrowseView(type: .show) }
            }
            Tab(String(localized: "Anime", bundle: .module), image: "StrawHat", value: AppTab.anime) {
                StackHost(tab: .anime) { AnimeView() }
            }
            #if os(tvOS)
            TabSection(String(localized: "Library", bundle: .module)) {
                Tab(String(localized: "My List", bundle: .module), systemImage: "bookmark", value: AppTab.myList) {
                    StackHost(tab: .myList) { MyListView() }
                }
                Tab(String(localized: "Calendar", bundle: .module), systemImage: "calendar", value: AppTab.calendar) {
                    StackHost(tab: .calendar) { CalendarView() }
                }
            }
            #else
            Tab(value: AppTab.search, role: .search) {
                SearchTab()
            }
            #endif
            #if os(iOS)
            if Self.sidebar {
                TabSection(String(localized: "Library", bundle: .module)) {
                    Tab(String(localized: "My List", bundle: .module), systemImage: "bookmark", value: AppTab.myList) {
                        StackHost(tab: .myList) { MyListView() }
                    }
                    Tab(String(localized: "Calendar", bundle: .module), systemImage: "calendar", value: AppTab.calendar) {
                        StackHost(tab: .calendar) { CalendarView() }
                    }
                    Tab(String(localized: "Downloads", bundle: .module), systemImage: "arrow.down.circle", value: AppTab.downloads) {
                        StackHost(tab: .downloads) { DownloadsView() }
                    }
                }
                .tabPlacement(.sidebarOnly)
                Tab(value: AppTab.profile) {
                    SettingsView(embedded: true).tint(Theme.ink)
                } label: {
                    Label(services.store.active?.name ?? "Profile", systemImage: "person.crop.circle")
                }
                .tabPlacement(.sidebarOnly)
            }
            #endif
        }
        #if os(tvOS)
        // The TV app's sidebar: a "‹ Home" button in the corner that opens over the page.
        .tabViewStyle(.sidebarAdaptable)
        // Menu goes back a page whenever the tab has one to go back to. The stack does
        // that itself while focus is on the page, but not once focus has moved into the
        // sidebar (left from a page's first column): there the system took Menu as
        // leaving the app. With nothing pushed, Menu keeps its usual job.
        .onExitCommand(perform: paths[tab].isEmpty ? nil : { paths[tab].removeLast() })
        // Again when the account or its picture changes (switching accounts, Edit Profile).
        .task(id: "\(services.store.activeID ?? "")|\(services.store.active?.image ?? "")|\(services.store.active?.name ?? "")") {
            guard let active = services.store.active else { profileIcon = nil; return }
            profileIcon = await ProfileAvatar.image(name: active.name, seed: active.id, size: 38,
                                                    imageURL: services.store.imageURL(for: active))
        }
        #endif
        .environment(paths)
        #if os(iOS)
        .tabViewStyle(.sidebarAdaptable)
        .tabBarMinimizeBehavior(.onScrollDown)
        // Pages put My List, Downloads and the profile in their toolbars when there's no sidebar.
        .environment(\.showsSidebar, showsSidebar)
        // A sidebar-only tab can't stay selected once the window narrows to a tab bar.
        .onChange(of: showsSidebar) { _, shown in
            if !shown, [.myList, .calendar, .downloads, .profile].contains(tab) { tab = .home }
        }
        .safeAreaInset(edge: .top, spacing: 0) {
            if !services.isOnline {
                OfflineBanner(showDownloads: offlineDownloadsShortcut).tint(Theme.ink)
            }
        }
        // The tab bar's and the sidebar's: the pages set ink for themselves (StackHost). The
        // sidebar fills the selected row with the tint under a white label, so in dark mode
        // ink (near white) would leave that label unreadable; the phone's tab bar keeps ink.
        .tint(showsSidebar ? Theme.sidebarTint : Theme.ink)
        .sheet(isPresented: $showSettings) { SettingsView().tint(Theme.ink) }
        // Over everything, bars included, so it can grow out of the avatar in the toolbar.
        .environment(\.openProfileCard, OpenProfileCardAction { profileCard = $0 })
        .overlay {
            if let profileCard {
                ProfileCardOverlay(request: profileCard) { self.profileCard = nil }
            }
        }
        #endif
        .environment(\.selectedTab, tab)
        // A link (strata://movie/…, a notification) opens in the tab on screen, or Home
        // when that tab has no stack to push onto (Search, the profile).
        .onChange(of: services.coordinator.pendingRoute) { _, route in
            if route != nil, [.search, .profile].contains(tab) { tab = .home }
        }
        // The Top Shelf's Play button, including one that launched the app.
        .onChange(of: services.coordinator.pendingPlay) { playPending() }
        .onAppear { playPending(); resumePending(); searchPending() }
        // Siri and Shortcuts: "Continue watching", "Search Strata for …".
        .onChange(of: services.coordinator.pendingResume) { resumePending() }
        .onChange(of: services.coordinator.pendingSearch) { searchPending() }
        // Episode notifications follow the calendar: on launch, account switches and return.
        .task(id: services.store.active.map { "\($0.id)/\($0.household?.id ?? "")" }) { await services.refreshEpisodeAlerts() }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { Task { await services.refreshEpisodeAlerts() } }
        }
    }
}

extension MainShell {
    #if os(iOS)
    /// A way to the profile's downloads from the offline banner; none when it has none (or on a phone).
    var offlineDownloadsShortcut: (() -> Void)? {
        guard !DownloadStore.shared.items(for: services.store.activeID).isEmpty else { return nil }
        if showsSidebar { return { tab = .downloads } }
        return nil
    }
    #endif

    /// Resumes what Siri asked for, now that someone is signed in.
    func resumePending() {
        guard services.coordinator.pendingResume else { return }
        services.coordinator.pendingResume = false
        Task { await services.resumeLatest() }
    }

    /// Opens Search on what Siri asked for (the Search tab takes the query).
    func searchPending() {
        guard services.coordinator.pendingSearch != nil else { return }
        tab = .search
    }

    /// Plays the Top Shelf item a link asked for, now that someone is signed in.
    func playPending() {
        guard let item = services.coordinator.pendingPlay else { return }
        services.coordinator.pendingPlay = nil
        services.playFromTopShelf(item)
    }
}

/// The pages pushed in each tab, kept by `MainShell` so it can go back in any of them.
@Observable final class TabPaths {
    private var stacks: [AppTab: [Route]] = [:]

    subscript(tab: AppTab) -> [Route] {
        get { stacks[tab] ?? [] }
        set { stacks[tab] = newValue }
    }
}

/// A navigation stack with the app's destinations and deep-link handling.
struct StackHost<Root: View>: View {
    @Environment(AppServices.self) private var services
    @Environment(\.selectedTab) private var selectedTab
    @Environment(TabPaths.self) private var paths
    private var path: [Route] {
        get { paths[tab] }
        nonmutating set { paths[tab] = newValue }
    }
    /// The tab this stack is in: only the selected tab's stack takes a pending link.
    let tab: AppTab
    @ViewBuilder let root: () -> Root
    /// Pages grow out of the cover they're opened from.
    @Namespace private var zoomSpace
    @State private var zoom = TitleZoom()

    var body: some View {
        NavigationStack(path: Binding(get: { paths[tab] }, set: { paths[tab] = $0 })) {
            root().routeDestinations()
        }
        #if os(iOS)
        // Not on tvOS: there the tint also colors focused labels, which sit on white.
        .tint(Theme.ink)
        #endif
        .environment(\.titleZoom, zoom)
        .environment(\.titleZoomSpace, zoomSpace)
        // A second tap while the page is pushing doesn't push it twice.
        .environment(\.pushRoute, PushRouteAction { route, source in
            zoom.open(route, from: source)
            if path.last != route { path.append(route) }
        })
        .onChange(of: services.coordinator.pendingRoute) { openPending() }
        .onChange(of: selectedTab) { openPending() }
        // A link opened before this screen existed (from "Who's watching?" or sign-in).
        .onAppear { openPending() }
    }

    private func openPending() {
        guard selectedTab == tab, services.coordinator.pendingRoute != nil, let next = services.coordinator.consume() else { return }
        zoom.open(next, from: nil)
        if path.last != next { path.append(next) }
    }
}

/// Pushes a page onto the enclosing `StackHost`'s stack, for taps that aren't a
/// NavigationLink (the Home hero's artwork). With `zoomFrom`, the page grows out of the
/// view marked with that id (`zoomSource(id:)`); without, it slides in.
struct PushRouteAction {
    let push: @MainActor @Sendable (Route, UUID?) -> Void
    @MainActor func callAsFunction(_ route: Route, zoomFrom source: UUID? = nil) { push(route, source) }
}

extension EnvironmentValues {
    @Entry var pushRoute = PushRouteAction { _, _ in }
    /// The iPad sidebar is showing (it has My List, Downloads and the profile).
    @Entry var showsSidebar = false
    /// A button drawn in a toolbar: plain, as the bar is glass already (iPad title pages' Download).
    @Entry var inToolbar = false
    /// The main tab on screen, for `StackHost`.
    @Entry var selectedTab: AppTab = .home
}

#if !os(tvOS)
/// The avatar button, after a gap, at the end of a page's toolbar. Not on iPad,
/// where the profile is in the sidebar.
struct ProfileToolbarItems: ToolbarContent {
    @Environment(\.showsSidebar) private var showsSidebar

    var body: some ToolbarContent {
        if showsButton {
            ToolbarSpacer(.fixed, placement: .primaryAction)
            ToolbarItem(placement: .primaryAction) { ProfileSwitcherMenu() }
        }
    }

    private var showsButton: Bool { !showsSidebar }
}
#endif

/// Avatar button that opens Settings, for the navigation bar.
struct ProfileToolbarButton: View {
    @Environment(AppServices.self) private var services
    @State private var showSettings = false

    var body: some View {
        Button {
            showSettings = true
        } label: {
            ProfileAvatar(name: services.store.active?.name ?? "?", seed: services.store.activeID ?? "", size: 30,
                          imageURL: services.store.active.flatMap(services.store.imageURL(for:)))
        }
        .accessibilityLabel(Text("Settings", bundle: .module))
        .sheet(isPresented: $showSettings) { SettingsView() }
    }
}

extension View {
    /// The app's navigation destinations, for any stack that pushes a `Route`.
    func routeDestinations() -> some View {
        navigationDestination(for: Route.self) { route in
            destination(route).zoomDestination(route)
        }
    }

    @ViewBuilder private func destination(_ route: Route) -> some View {
        switch route {
        case .title(let ref):
            switch ref.type {
            case .movie: MovieDetailView(ref: ref)
            case .show: ShowDetailView(ref: ref)
            }
        case .browse(let type, let list): BrowseListView(type: type, list: list)
        case .genre(let type, let genre): BrowseView(type: type, genre: genre)
        case .animeList(let id, let title): AnimeListView(id: id, title: title)
        case .rowList(let path, let title): AnimeListView(id: path, title: title, fullRow: true)
        case .shelf(let shelf): ShelfGridView(shelf: shelf)
        case .person(let id): PersonView(personId: id)
        case .myList: MyListView()
        case .calendar: CalendarView()
        }
    }
}

#if os(iOS)
/// "You're offline", at the top of the app, with a way to the profile's downloads.
private struct OfflineBanner: View {
    let showDownloads: (() -> Void)?

    var body: some View {
        HStack(spacing: Metrics.space3) {
            Image(systemName: "wifi.slash")
            Text("You're offline", bundle: .module).font(.subheadline.weight(.semibold))
            Spacer(minLength: Metrics.space2)
            if let showDownloads {
                Button(action: showDownloads) { Text("Downloads", bundle: .module).font(.subheadline.weight(.semibold)) }
                    .buttonStyle(.strataGlass)
            }
        }
        .foregroundStyle(Theme.ink)
        .padding(.horizontal, Metrics.space4)
        .padding(.vertical, Metrics.space2)
        .frame(maxWidth: .infinity)
        .background(.bar)
        .accessibilityElement(children: .contain)
    }
}
#endif
