import SwiftUI
import StrataKit
import StrataDesign

/// "Who's watching?": the profiles signed in on this device, across servers, plus "Add
/// Profile". Each profile is a person's sign-in; picking one switches the whole app to it.
struct WhoIsWatchingView: View {
    @Environment(AppServices.self) private var services
    @Environment(\.dismiss) private var dismiss
    /// Shown over the app rather than in its place.
    var isSheet = false
    /// The TV sidebar's account page: the current profile ringed, and Settings under the
    /// faces (it opens what used to be this page).
    var onSettings: (() -> Void)?
    /// After a profile is picked.
    var onPicked: () -> Void = {}

    @State private var addAccount = false
    /// The home server's members not on this device yet: they join without a password,
    /// as on first sign-in. Empty off the home network (the server says no).
    @State private var members: [HomeJoinChoices.Member] = []
    @State private var joining: String?
    /// A profile with a PIN, waiting for it before the switch.
    @State private var pinFor: SavedSignIn?
    /// tvOS focus starts on the active profile (or the first), not on "Add Profile".
    @FocusState private var focused: String?
    /// Edit mode: each profile shows a minus badge to remove it from this device.
    @State private var isEditing = false
    @State private var removing: SavedSignIn?

    private var store: ServerStore { services.store }
    /// Server names only matter when the profiles span more than one.
    private var showsServers: Bool { Set(store.signIns.map(\.serverID)).count > 1 }
    /// Ring the profile in use when switching from it (not when choosing at launch).
    private var marksCurrent: Bool { isSheet || onSettings != nil }
    private var server: SavedServer? { store.active.flatMap(store.server(for:)) }

    var body: some View {
        VStack(spacing: Metrics.isTV ? Metrics.space12 : Metrics.space8) {
            Text("Who's watching?", bundle: .module).font(.stTitle1).titleTracking().foregroundStyle(Theme.ink)
            if let error = store.lastError {
                Label(error, systemImage: "exclamationmark.triangle.fill").font(.stFootnote).foregroundStyle(Theme.danger)
                    .padding(.horizontal, Metrics.gutter)
            }
            AvatarRow {
                ForEach(store.signIns) { signIn in
                    Button {
                        if isEditing { removing = signIn } else { pick(signIn) }
                    } label: {
                        AvatarTile(name: signIn.name, seed: signIn.id, imageURL: store.imageURL(for: signIn),
                                   detail: showsServers ? store.server(for: signIn)?.name : nil,
                                   isKids: signIn.isKids, isCurrent: marksCurrent && signIn.id == store.activeID,
                                   hasPin: signIn.hasPin == true, isEditing: isEditing)
                    }
                    .accessibilityHint(isEditing ? Text("Removes this profile from this device", bundle: .module) : Text(""))
                    .profileTileStyle()
                    .focused($focused, equals: signIn.id)
                    #if !os(tvOS)
                    .contextMenu {
                        Button(String(localized: "Remove from This Device", bundle: .module), systemImage: "minus.circle", role: .destructive) {
                            store.remove(signIn.id)
                            services.refreshClient()
                        }
                    }
                    #endif
                }
                ForEach(members) { member in
                    Button {
                        Task { await join(member) }
                    } label: {
                        AvatarTile(name: member.name, seed: server.map { SavedSignIn.id(server: $0.id, user: member.id) } ?? member.id,
                                   imageURL: memberImage(member), isKids: member.isKids, isBusy: joining == member.id)
                    }
                    .profileTileStyle()
                    .focused($focused, equals: member.id)
                    .disabled(joining != nil || isEditing)
                }
                if !isEditing {
                    Button {
                        addAccount = true
                    } label: {
                        AvatarTile(name: "Add Profile", seed: "", systemImage: "plus")
                    }
                    .profileTileStyle()
                    .focused($focused, equals: "add")
                }
            }
            HStack(spacing: Metrics.space6) {
                if !store.signIns.isEmpty {
                    Button { withAnimation(.snappy) { isEditing.toggle() } } label: {
                        Label(isEditing ? String(localized: "Done", bundle: .module) : String(localized: "Edit", bundle: .module),
                              systemImage: isEditing ? "checkmark" : "pencil")
                    }
                    .focused($focused, equals: "edit")
                    #if !os(tvOS)
                    .buttonStyle(.plain)
                    .font(.stCallout)
                    .foregroundStyle(Theme.accentText)
                    #endif
                }
                if let onSettings, !isEditing {
                    Button(action: onSettings) {
                        Label(String(localized: "Settings", bundle: .module), systemImage: "gearshape")
                    }
                    .focused($focused, equals: "settings")
                }
            }
        }
        .onChange(of: store.signIns.isEmpty) { _, empty in if empty { isEditing = false } }
        .confirmationDialog(
            removing.map { String(localized: "Remove \($0.name) from this device?", bundle: .module) } ?? "",
            isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }), titleVisibility: .visible
        ) {
            Button(String(localized: "Remove from This Device", bundle: .module), role: .destructive) {
                if let signIn = removing {
                    store.remove(signIn.id)
                    services.refreshClient()
                }
                removing = nil
            }
        } message: {
            Text("The profile and its library stay on the server. You can sign in again later.", bundle: .module)
        }
        #if os(tvOS)
        .padding(.bottom, Metrics.space12)
        #endif
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.bg.ignoresSafeArea())
        .toolbar {
            if isSheet {
                ToolbarItem(placement: .cancellationAction) { Button(String(localized: "Cancel", bundle: .module)) { dismiss() } }
            }
        }
        .onAppear { focused = store.activeID ?? store.signIns.first?.id ?? "add" }
        .task(id: "\(store.active?.serverID ?? "")|\(store.signIns.count)") { await loadMembers() }
        .pickerSheet(isPresented: $addAccount) {
            ConnectView(isAdding: true) { if isSheet { dismiss() } }
        }
        .profilePinGate($pinFor) { _ in picked() }
    }

    private func pick(_ signIn: SavedSignIn) {
        Task {
            await ProfileSwitch.start(signIn, services: services, ask: { pinFor = $0 }, switched: picked)
        }
    }

    private func picked() {
        onPicked()
        if isSheet { dismiss() }
    }

    private func memberImage(_ member: HomeJoinChoices.Member) -> URL? {
        guard let server, let path = member.image else { return nil }
        return URL(string: path, relativeTo: server.url)?.absoluteURL
    }

    private func loadMembers() async {
        guard let server else { members = []; return }
        let onDevice = Set(store.signIns.map(\.id))
        let choices = try? await store.homeJoinChoices(url: server.url)
        members = choices?.members.filter { !onDevice.contains(SavedSignIn.id(server: server.id, user: $0.id)) } ?? []
    }

    private func join(_ member: HomeJoinChoices.Member) async {
        guard let server else { return }
        joining = member.id
        defer { joining = nil }
        guard let probed = try? await store.probeServer(server.url.absoluteString) else { return }
        if await store.join(url: probed.url, info: probed.info, userId: member.id) {
            // A profile with a PIN is saved but not opened: ask for it, as for a saved one.
            let id = SavedSignIn.id(server: probed.info.id, user: member.id)
            if store.activeID != id, let saved = store.signIns.first(where: { $0.id == id }) {
                pinFor = saved
                return
            }
            services.refreshClient()
            onPicked()
            if isSheet { dismiss() }
        }
    }
}

/// Signed in, but the profile can watch more than one library (it was invited to another
/// household on the server) and hasn't picked one: pick it. Also Settings › Library.
/// People only see "libraries": households stay a server and dashboard idea.
struct HouseholdPickerView: View {
    @Environment(AppServices.self) private var services
    @Environment(\.dismiss) private var dismiss
    var isSheet = false

    @State private var households: Loadable<[HouseholdSummary]> = .loading
    @State private var choosing: String?
    @State private var error: String?
    @FocusState private var focused: String?

    var body: some View {
        VStack(spacing: Metrics.space8) {
            VStack(spacing: Metrics.space2) {
                Text("Choose a library", bundle: .module).font(.stTitle1).titleTracking().foregroundStyle(Theme.ink)
                Text("\(services.store.active?.name ?? "This profile") can watch more than one. Each has its own titles and lists.", bundle: .module)
                    .font(.stCallout).foregroundStyle(Theme.ink2).multilineTextAlignment(.center)
            }
            .padding(.horizontal, Metrics.gutter)
            switch households {
            case .loading:
                ProgressView()
            case .failed(let message):
                MessageView(systemImage: "exclamationmark.triangle", title: String(localized: "Couldn't load libraries", bundle: .module), message: message, actionTitle: String(localized: "Try Again", bundle: .module)) {
                    Task { await load() }
                }
            case .loaded(let list):
                VStack(spacing: Metrics.space2) {
                    ForEach(list) { household in
                        Button {
                            Task { await choose(household) }
                        } label: {
                            HStack(spacing: Metrics.space4) {
                                Image(systemName: "play.rectangle.on.rectangle").font(.stHeadline).foregroundStyle(Theme.ink2).frame(width: 32)
                                Text(household.name).font(.stHeadline).foregroundStyle(Theme.ink)
                                Spacer(minLength: Metrics.space2)
                                if choosing == household.id {
                                    ProgressView()
                                } else if household.id == services.store.active?.household?.id {
                                    Image(systemName: "checkmark").foregroundStyle(Theme.accentText)
                                }
                            }
                            .padding(Metrics.space4)
                            .contentShape(Rectangle())
                        }
                        #if os(tvOS)
                        .buttonStyle(.card)
                        #else
                        .buttonStyle(.plain)
                        .background(Theme.surface1, in: RoundedRectangle(cornerRadius: Metrics.radiusMD, style: .continuous))
                        #endif
                        .focused($focused, equals: household.id)
                        .disabled(choosing != nil)
                    }
                }
                .frame(maxWidth: 560)
                .padding(.horizontal, Metrics.gutter)
            }
            if let error {
                Label(error, systemImage: "exclamationmark.triangle.fill").font(.stFootnote).foregroundStyle(Theme.danger)
            }
            if !isSheet {
                Button(String(localized: "Switch Profile", bundle: .module)) { services.store.deactivate() }
                    .font(.stCallout)
                    #if !os(tvOS)
                    .buttonStyle(.plain)
                    .foregroundStyle(Theme.accentText)
                    #endif
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.bg.ignoresSafeArea())
        .toolbar {
            if isSheet {
                ToolbarItem(placement: .cancellationAction) { Button(String(localized: "Cancel", bundle: .module)) { dismiss() } }
            }
        }
        .task { await load() }
        .onChange(of: households.value?.first?.id) { _, first in
            if focused == nil { focused = services.store.active?.household?.id ?? first }
        }
    }

    private func load() async {
        households = .loading
        do {
            households = .loaded(try await services.store.households())
        } catch {
            households = .failed(StrataError.wrap(error).message)
        }
    }

    private func choose(_ household: HouseholdSummary) async {
        choosing = household.id
        error = nil
        defer { choosing = nil }
        do {
            try await services.store.chooseHousehold(household.id)
            services.refreshClient()
            if isSheet { dismiss() }
        } catch {
            self.error = StrataError.wrap(error).message
        }
    }
}

/// On a home server's network: pick who you are, no password. The session can watch but
/// not administer; signing in with the password stays one tap away.
struct JoinMemberPickerView: View {
    @Environment(AppServices.self) private var services
    let target: ServerTarget
    let onSignedIn: () -> Void

    @State private var choices: Loadable<HomeJoinChoices> = .loading
    @State private var joining: String?
    /// A member whose profile has a PIN, asked for before it opens.
    @State private var pinFor: SavedSignIn?
    @State private var usePassword = false
    @FocusState private var focused: String?

    var body: some View {
        VStack(spacing: Metrics.space8) {
            VStack(spacing: Metrics.space2) {
                Text("Who's watching?", bundle: .module).font(.stTitle1).titleTracking().foregroundStyle(Theme.ink)
                Text(target.info.serverName)
                    .font(.stCallout).foregroundStyle(Theme.ink2)
            }
            switch choices {
            case .loading:
                ProgressView()
            case .failed(let message):
                MessageView(systemImage: "person.crop.circle.badge.exclamationmark", title: String(localized: "Couldn't load profiles", bundle: .module), message: message, actionTitle: String(localized: "Try Again", bundle: .module)) {
                    Task { await load() }
                }
            case .loaded(let home):
                AvatarRow {
                    ForEach(home.members) { member in
                        Button {
                            Task { await join(member) }
                        } label: {
                            AvatarTile(name: member.name, seed: SavedSignIn.id(server: target.info.id, user: member.id),
                                       imageURL: member.image.flatMap { URL(string: $0, relativeTo: target.url)?.absoluteURL },
                                       isKids: member.isKids, isBusy: joining == member.id)
                        }
                        .profileTileStyle()
                        .focused($focused, equals: member.id)
                        .disabled(joining != nil)
                    }
                }
            }
            if let error = services.store.lastError, joining == nil, choices.value != nil {
                Label(error, systemImage: "exclamationmark.triangle.fill").font(.stFootnote).foregroundStyle(Theme.danger)
            }
            Button(String(localized: "Sign In with a Password", bundle: .module)) { usePassword = true }
                .font(.stCallout)
                #if !os(tvOS)
                .buttonStyle(.plain)
                .foregroundStyle(Theme.accentText)
                #endif
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.bg.ignoresSafeArea())
        .task { await load() }
        .profilePinGate($pinFor) { _ in onSignedIn() }
        .onChange(of: choices.value?.members.first?.id) { _, first in
            if focused == nil { focused = first }
        }
        .navigationDestination(isPresented: $usePassword) {
            #if os(tvOS)
            // Typing a password with the remote is slow; approving from a phone isn't.
            TVCodeSignInView(target: target, onSignedIn: onSignedIn)
            #else
            SignInView(target: target, onSignedIn: onSignedIn)
            #endif
        }
    }

    private func load() async {
        choices = .loading
        do {
            choices = .loaded(try await services.store.homeJoinChoices(url: target.url))
        } catch {
            choices = .failed(StrataError.wrap(error).message)
        }
    }

    private func join(_ member: HomeJoinChoices.Member) async {
        joining = member.id
        defer { joining = nil }
        let store = services.store
        if await store.join(url: target.url, info: target.info, userId: member.id) {
            // A profile with a PIN is saved but not opened: ask for it first.
            let id = SavedSignIn.id(server: target.info.id, user: member.id)
            if store.activeID != id, let saved = store.signIns.first(where: { $0.id == id }) {
                pinFor = saved
                return
            }
            onSignedIn()
        }
    }
}

// MARK: - Avatar tiles

/// A row of avatar tiles: centred when they fit, scrolling when they don't.
private struct AvatarRow<Content: View>: View {
    @ViewBuilder let content: () -> Content
    @State private var rowWidth: CGFloat = 0

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(alignment: .top, spacing: Metrics.isTV ? 72 : Metrics.isPadOrTV ? Metrics.space8 : Metrics.space6) { // top: a Kids label mustn't lift its avatar
                content()
            }
            // Three accounts fit across an iPhone; more scroll.
            .padding(.vertical, Metrics.space8)
            .padding(.horizontal, Metrics.isPadOrTV ? Metrics.space8 : Metrics.gutter)
            // At least the screen's width, centred; wider scrolls.
            .frame(minWidth: rowWidth)
        }
        .scrollClipDisabled()
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { rowWidth = $0 }
    }
}

/// An account's avatar with its name, and what sets it apart (server, Kids).
private struct AvatarTile: View {
    let name: String
    let seed: String
    var imageURL: URL?
    var detail: String?
    var isKids = false
    var isCurrent = false
    var isBusy = false
    var systemImage: String?
    /// The profile asks for a PIN.
    var hasPin = false
    /// Edit mode: a minus badge on the picture.
    var isEditing = false

    #if os(tvOS)
    private let size: CGFloat = 240
    /// In a button: the picture lifts and the name brightens while it has focus.
    @Environment(\.isFocused) private var focused
    #else
    private let size: CGFloat = 96
    private let focused = false
    #endif

    var body: some View {
        VStack(spacing: Metrics.isTV ? Metrics.space6 : Metrics.space3) {
            ZStack {
                if let systemImage {
                    Circle().fill(Theme.surface2).frame(width: size, height: size)
                        .overlay { Image(systemName: systemImage).font(.system(size: size * 0.32, weight: .medium)).foregroundStyle(Theme.ink2) }
                } else {
                    ProfileAvatar(name: name, seed: seed, size: size, imageURL: imageURL)
                }
                if isBusy { ProgressView() }
            }
            .overlay(alignment: .topLeading) {
                if isEditing {
                    Image(systemName: "minus.circle.fill")
                        .font(.system(size: size * 0.28))
                        .symbolRenderingMode(.palette)
                        .foregroundStyle(.white, Theme.danger)
                        .offset(x: -size * 0.04, y: -size * 0.04)
                        .transition(.scale.combined(with: .opacity))
                }
            }
            .overlay(alignment: .bottomTrailing) {
                if hasPin && !isEditing {
                    Image(systemName: "lock.fill")
                        .font(.system(size: size * 0.16, weight: .semibold))
                        .foregroundStyle(Theme.ink)
                        .padding(size * 0.07)
                        .background(Theme.surface2, in: Circle())
                        .overlay(Circle().stroke(Theme.bg, lineWidth: 2))
                        .accessibilityHidden(true)
                }
            }
            .modifier(Wiggle(active: isEditing))
            .overlay {
                if isCurrent { Circle().stroke(Theme.accentText, lineWidth: 3).frame(width: size + 8, height: size + 8) }
            }
            .scaleEffect(focused ? 1.12 : 1)
            .shadow(color: .black.opacity(focused ? 0.5 : 0), radius: 24, y: 16)
            Text(name)
                .font(.stCallout.weight(focused ? .semibold : .medium))
                .foregroundStyle(focused ? Theme.ink : Theme.ink3)
                .offset(y: focused ? Metrics.space3 : 0)
            if let detail {
                Text(detail).font(.stFootnote).foregroundStyle(Theme.ink3)
            }
            if isKids {
                Text("Kids", bundle: .module).eyebrowStyle(Theme.accentText)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(hasPin ? Text("\(name), PIN protected", bundle: .module) : Text(name))
        .lineLimit(1)
        .fixedSize()
        .animation(.snappy(duration: 0.2), value: focused)
    }
}

/// A slight tilt on the avatar while profiles are being edited.
private struct Wiggle: ViewModifier {
    let active: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var tilt = false

    func body(content: Content) -> some View {
        content
            .rotationEffect(.degrees(active && !reduceMotion ? (tilt ? 1.5 : -1.5) : 0))
            .onChange(of: active) { _, on in
                if on { withAnimation(.easeInOut(duration: 0.14).repeatForever(autoreverses: true)) { tilt = true } }
                else { withAnimation(.default) { tilt = false } }
            }
    }
}

private extension View {
    /// The profile picker's buttons: on the TV the tile shows focus itself (see
    /// `AvatarTile`), as the system's own profile picker does, with no card behind it.
    @ViewBuilder func profileTileStyle() -> some View {
        #if os(tvOS)
        buttonStyle(ProfileTileStyle())
        #else
        cardButtonStyle()
        #endif
    }
}

#if os(tvOS)
private struct ProfileTileStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? 0.95 : 1)
            .animation(.snappy(duration: 0.15), value: configuration.isPressed)
    }
}
#endif
