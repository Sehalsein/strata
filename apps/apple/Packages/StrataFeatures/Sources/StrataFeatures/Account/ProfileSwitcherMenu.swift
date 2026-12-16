import SwiftUI
import StrataKit
import StrataDesign

/// The avatar in the navigation bar. On iPhone it opens a glass card like the TV app's:
/// the profiles on this device, each with its picture (the one in use highlighted, with a
/// green tick), Add Profile, then Settings. Switching asks for a PIN where one is set.
public struct ProfileSwitcherMenu: View {
    @Environment(AppServices.self) private var services
    @State private var pinFor: SavedSignIn?
    @State private var showSettings = false
    @State private var showAddProfile = false
    #if os(iOS)
    @State private var open = false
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
        Button { open = true } label: { avatar }
            .popover(isPresented: $open, arrowEdge: .top) {
                ProfileCard(store: store, choose: choose)
                    // A card under the avatar on iPhone too, not a sheet.
                    .presentationCompactAdaptation(.popover)
            }
    }

    /// Closes the card, then acts once it has gone: a sheet (the PIN, Settings, Add
    /// Profile) can't open while the card is still closing.
    private func choose(_ choice: ProfileCard.Choice) {
        open = false
        Task {
            try? await Task.sleep(for: .milliseconds(350))
            switch choice {
            case .profile(let signIn):
                await ProfileSwitch.start(signIn, services: services, ask: { pinFor = $0 }, switched: {})
            case .add: showAddProfile = true
            case .settings: showSettings = true
            }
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
/// The card the avatar opens, set as the TV app's: 48pt rows with 32pt pictures, the
/// profile in use on a lighter band with a green tick, Add Profile, a rule, then Settings.
private struct ProfileCard: View {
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
        .frame(width: 280)
    }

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
