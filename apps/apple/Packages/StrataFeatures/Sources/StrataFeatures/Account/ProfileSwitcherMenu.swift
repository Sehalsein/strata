import SwiftUI
import StrataKit
import StrataDesign

/// The avatar in the navigation bar. On iPhone it opens a glass card like the TV app's,
/// growing out of the avatar: the profiles on this device, each with its picture (the one
/// in use highlighted, with a green tick), Add Profile, then Settings. Switching asks for
/// a PIN where one is set.
public struct ProfileSwitcherMenu: View {
    @Environment(AppServices.self) private var services
    @State private var pinFor: SavedSignIn?
    @State private var showSettings = false
    @State private var showAddProfile = false
    #if os(iOS)
    @Environment(\.openProfileCard) private var openCard
    /// Where the avatar is on screen, for the card to grow out of.
    @State private var avatarFrame: CGRect = .zero
    #endif

    public init() {}

    private var store: ServerStore { services.store }

    private var avatar: some View {
        ProfileAvatar(name: store.active?.name ?? "?", seed: store.activeID ?? "", size: 30,
                      imageURL: store.active.flatMap(store.imageURL(for:)))
    }

    public var body: some View {
        switcher
            .accessibilityLabel(Text("Switch Profile", bundle: .module))
            .sheet(isPresented: $showSettings) { SettingsView() }
            .pickerSheet(isPresented: $showAddProfile) { ConnectView(isAdding: true) }
            .profilePinGate($pinFor) { _ in }
    }

    #if os(iOS)
    private var switcher: some View {
        Button { openCard(ProfileCardRequest(avatar: avatarFrame, choose: choose)) } label: {
            avatar.onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { avatarFrame = $0 }
        }
    }

    /// What was picked on the card, once it has closed.
    private func choose(_ choice: ProfileCard.Choice) {
        switch choice {
        case .profile(let signIn):
            Task { await ProfileSwitch.start(signIn, services: services, ask: { pinFor = $0 }, switched: {}) }
        case .add: showAddProfile = true
        case .settings: showSettings = true
        }
    }
    #else
    private var switcher: some View {
        Menu {
            Section(String(localized: "Switch Profile", bundle: .module)) {
                ForEach(store.signIns) { signIn in
                    Button {
                        Task { await ProfileSwitch.start(signIn, services: services, ask: { pinFor = $0 }, switched: {}) }
                    } label: {
                        if signIn.id == store.activeID {
                            Label(signIn.name, systemImage: "checkmark")
                        } else if signIn.hasPin == true {
                            Label(signIn.name, systemImage: "lock.fill")
                        } else {
                            Text(signIn.name)
                        }
                    }
                }
            }
            Button(String(localized: "Add Profile", bundle: .module), systemImage: "plus") { showAddProfile = true }
            Button(String(localized: "Settings", bundle: .module), systemImage: "gearshape") { showSettings = true }
        } label: {
            avatar
        }
    }
    #endif
}

#if os(iOS)
/// The profile card to open, from the avatar at `avatar` (in the window's coordinates).
struct ProfileCardRequest {
    let avatar: CGRect
    let choose: @MainActor (ProfileCard.Choice) -> Void
}

/// Opens the profile card over the whole app (`MainShell` draws it).
struct OpenProfileCardAction {
    let open: @MainActor (ProfileCardRequest) -> Void
    @MainActor func callAsFunction(_ request: ProfileCardRequest) { open(request) }
}

extension EnvironmentValues {
    @Entry var openProfileCard = OpenProfileCardAction { _ in }
}

/// The profile card over the app, as the TV app's: it grows out of the avatar with a
/// little spring and shrinks back into it when you pick something or tap elsewhere.
/// The page stays as it is behind it.
struct ProfileCardOverlay: View {
    @Environment(AppServices.self) private var services
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let request: ProfileCardRequest
    /// Takes the card away once it has closed.
    let dismiss: () -> Void
    @State private var shown = false

    var body: some View {
        GeometryReader { geo in
            let origin = geo.frame(in: .global).origin
            let avatar = request.avatar.offsetBy(dx: -origin.x, dy: -origin.y)
            // Over the avatar, its right edge a little past it, as the TV app's.
            let x = min(max(avatar.maxX + 6 - ProfileCard.width, Metrics.space2), geo.size.width - ProfileCard.width - Metrics.space2)
            let y = max(avatar.minY - 6, Metrics.space2)
            ZStack(alignment: .topLeading) {
                // A tap anywhere else closes it, as a menu's does.
                Color.clear
                    .contentShape(Rectangle())
                    .onTapGesture { close(nil) }
                    .accessibilityHidden(true)
                ProfileCard(store: services.store) { close($0) }
                    .glassEffect(.regular, in: .rect(cornerRadius: ProfileCard.radius))
                    // Grows from the avatar: from its middle, near the card's top right.
                    .scaleEffect(shown || reduceMotion ? 1 : 0.12,
                                 anchor: UnitPoint(x: (avatar.midX - x) / ProfileCard.width, y: 0.1))
                    .opacity(shown ? 1 : 0)
                    .offset(x: x, y: y)
                    .accessibilityAddTraits(.isModal)
                    .accessibilityAction(.escape) { close(nil) }
            }
        }
        .ignoresSafeArea()
        .onAppear {
            withAnimation(reduceMotion ? .easeOut(duration: 0.2) : .spring(duration: 0.4, bounce: 0.22)) { shown = true }
        }
    }

    /// Shrinks back into the avatar, then acts on the pick: Settings, Add Profile and the
    /// PIN open once the card has gone.
    private func close(_ choice: ProfileCard.Choice?) {
        withAnimation(.easeIn(duration: 0.18)) { shown = false } completion: {
            dismiss()
            if let choice { request.choose(choice) }
        }
    }
}

/// The card the avatar opens, set as the TV app's: 48pt rows with 32pt pictures, the
/// profile in use on a lighter band with a green tick, Add Profile, a rule, then Settings.
struct ProfileCard: View {
    enum Choice {
        case profile(SavedSignIn)
        case add
        case settings
    }

    let store: ServerStore
    let choose: (Choice) -> Void

    /// Each profile's server under its name, when they're on more than one.
    private var showsServers: Bool { Set(store.signIns.map(\.serverID)).count > 1 }

    var body: some View {
        VStack(spacing: Metrics.space1) {
            ForEach(store.signIns) { signIn in
                let current = signIn.id == store.activeID
                Button { choose(.profile(signIn)) } label: {
                    Row {
                        ProfileAvatar(name: signIn.name, seed: signIn.id, size: Self.icon, imageURL: store.imageURL(for: signIn))
                    } title: {
                        VStack(alignment: .leading, spacing: 1) {
                            Text(signIn.name).lineLimit(1)
                            if showsServers, let server = store.server(for: signIn)?.name {
                                Text(server).font(.stFootnote).foregroundStyle(Theme.ink3).lineLimit(1)
                            }
                        }
                    } trailing: {
                        if current {
                            Image(systemName: "checkmark")
                                .font(.system(size: 13, weight: .bold))
                                .foregroundStyle(.white)
                                .frame(width: 24, height: 24)
                                .background(Theme.success, in: Circle())
                        } else if signIn.hasPin == true {
                            Image(systemName: "lock.fill").font(.stFootnote).foregroundStyle(Theme.ink3)
                        }
                    }
                }
                .buttonStyle(ProfileRowStyle(selected: current))
                .accessibilityAddTraits(current ? .isSelected : [])
                .accessibilityHint(current ? Text(verbatim: "") : Text("Switches to this profile", bundle: .module))
            }
            Button { choose(.add) } label: {
                Row { Self.glyph("plus") } title: { Text("Add Profile", bundle: .module) } trailing: { EmptyView() }
            }
            .buttonStyle(ProfileRowStyle(selected: false))
            Divider()
                .padding(.horizontal, Metrics.space3)
                .padding(.vertical, Metrics.space1)
            Button { choose(.settings) } label: {
                Row { Self.glyph("gearshape") } title: { Text("Settings", bundle: .module) } trailing: { EmptyView() }
            }
            .buttonStyle(ProfileRowStyle(selected: false))
        }
        .padding(Metrics.space2)
        .frame(width: Self.width)
    }

    static let width: CGFloat = 280
    /// The rows' half height plus the card's padding, so the bands sit evenly in the corners.
    static let radius: CGFloat = 32
    private static let icon: CGFloat = 32

    /// A symbol in a disc the size of the pictures above it.
    private static func glyph(_ name: String) -> some View {
        Image(systemName: name)
            .font(.system(size: 15, weight: .semibold))
            .foregroundStyle(Theme.ink)
            .frame(width: icon, height: icon)
            .background(Theme.ink.opacity(0.1), in: Circle())
    }

    private struct Row<Icon: View, Title: View, Trailing: View>: View {
        @ViewBuilder let icon: Icon
        @ViewBuilder let title: Title
        @ViewBuilder let trailing: Trailing

        var body: some View {
            HStack(spacing: Metrics.space4) {
                icon
                title
                    .font(.stBody)
                    .foregroundStyle(Theme.ink)
                    .frame(maxWidth: .infinity, alignment: .leading)
                trailing
            }
            .padding(.horizontal, Metrics.space2)
            .frame(minHeight: 48)
            .contentShape(Capsule())
        }
    }
}

/// A row of the profile card: on a lighter band while pressed, and always for the profile in use.
private struct ProfileRowStyle: ButtonStyle {
    let selected: Bool

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background {
                if selected || configuration.isPressed {
                    Capsule().fill(Theme.ink.opacity(configuration.isPressed ? 0.14 : 0.1))
                }
            }
    }
}
#endif
