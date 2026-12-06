import SwiftUI
import StrataKit
import StrataDesign

/// The avatar as a menu: the profiles on this device to switch to directly (asking for a
/// PIN where one is set), then Settings. Meant for the navigation bar in place of a
/// button that only opens Settings.
public struct ProfileSwitcherMenu: View {
    @Environment(AppServices.self) private var services
    @State private var pinFor: SavedSignIn?
    @State private var showSettings = false

    public init() {}

    private var store: ServerStore { services.store }

    public var body: some View {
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
            Button(String(localized: "Settings", bundle: .module), systemImage: "gearshape") { showSettings = true }
        } label: {
            ProfileAvatar(name: store.active?.name ?? "?", seed: store.activeID ?? "", size: 30,
                          imageURL: store.active.flatMap(store.imageURL(for:)))
        }
        .accessibilityLabel(Text("Switch Profile", bundle: .module))
        .sheet(isPresented: $showSettings) { SettingsView() }
        .profilePinGate($pinFor) { _ in }
    }
}
