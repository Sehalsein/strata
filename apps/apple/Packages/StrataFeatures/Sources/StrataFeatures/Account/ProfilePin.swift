import SwiftUI
import StrataKit
import StrataDesign

/// Switching profiles with PINs: a profile that has one asks for it first. The PIN locks the
/// profile on a shared device (so a kid can't switch to a parent's); the server checks it
/// and locks the device out after five wrong tries.
enum ProfileSwitch {
    /// Switches to `signIn`, or hands it to `ask` when its PIN is needed first.
    @MainActor
    static func start(_ signIn: SavedSignIn, services: AppServices, ask: (SavedSignIn) -> Void, switched: () -> Void) async {
        let store = services.store
        guard signIn.id != store.activeID else { switched(); return }
        if await store.needsPin(signIn.id) {
            ask(signIn)
        } else {
            store.switchTo(signIn.id)
            services.refreshClient()
            switched()
        }
    }
}

extension View {
    /// Asks for `signIn`'s PIN while it's set; `unlocked` runs once the server accepts it
    /// (the switch is done by then).
    func profilePinGate(_ signIn: Binding<SavedSignIn?>, unlocked: @escaping (SavedSignIn) -> Void) -> some View {
        pickerSheet(item: signIn) { target in
            PinEntryView(signIn: target) {
                signIn.wrappedValue = nil
                unlocked(target)
            }
        }
    }
}

/// "Enter the PIN for …": four digits, checked by the profile's own server.
struct PinEntryView: View {
    @Environment(AppServices.self) private var services
    @Environment(\.dismiss) private var dismiss
    let signIn: SavedSignIn
    var onUnlocked: () -> Void

    @State private var pin = ""
    @State private var checking = false
    @State private var error: String?
    @FocusState private var focused: Bool

    var body: some View {
        NavigationStack {
            VStack(spacing: Metrics.space4) {
                ProfileAvatar(name: signIn.name, seed: signIn.id, size: Metrics.isTV ? 140 : 88, imageURL: services.store.imageURL(for: signIn))
                Text("Enter \(signIn.name)'s PIN", bundle: .module)
                    .font(.stTitle2)
                SecureField(String(localized: "PIN", bundle: .module), text: $pin)
                    #if os(iOS)
                    .keyboardType(.numberPad)
                    .textContentType(.oneTimeCode)
                    #endif
                    .multilineTextAlignment(.center)
                    .font(.stTitle2)
                    .frame(maxWidth: Metrics.isTV ? 400 : 200)
                    .focused($focused)
                    .onChange(of: pin) {
                        pin = String(pin.filter(\.isNumber).prefix(4))
                        if pin.count == 4 { Task { await check() } }
                    }
                    .onSubmit { Task { await check() } }
                    .disabled(checking)
                if let error {
                    Text(error).font(.stFootnote).foregroundStyle(.red).multilineTextAlignment(.center)
                }
                if checking { ProgressView() }
            }
            .padding(Metrics.space5)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(String(localized: "Cancel", bundle: .module)) { dismiss() } }
            }
            .onAppear { focused = true }
        }
    }

    private func check() async {
        guard pin.count == 4, !checking, let client = services.store.client(forSignIn: signIn.id) else { return }
        checking = true
        defer { checking = false }
        do {
            try await client.verifyPin(pin)
            services.store.switchTo(signIn.id)
            services.refreshClient()
            onUnlocked()
        } catch {
            let e = StrataError.wrap(error)
            self.error = e.status == 403 ? String(localized: "That's not the PIN. Try again.", bundle: .module) : e.message
            pin = ""
        }
    }
}

/// Settings › Profile PIN: set, change or remove this profile's PIN.
struct ProfilePinView: View {
    @Environment(AppServices.self) private var services
    @Environment(\.dismiss) private var dismiss
    @State private var current = ""
    @State private var new = ""
    @State private var confirm = ""
    @State private var saving = false
    @State private var error: String?

    private var hasPin: Bool { services.store.active?.hasPin == true }

    var body: some View {
        #if os(tvOS)
        TVSettingsPage {
            TVSettingsSide(systemImage: "lock", title: String(localized: "Profile PIN", bundle: .module), message: explanation)
        } content: { form }
        #else
        form.navigationTitle(Text("Profile PIN", bundle: .module))
        #endif
    }

    private var explanation: String {
        String(localized: "A PIN is asked for before anyone switches to this profile on a shared device. A household admin can remove it from the dashboard if it's forgotten.", bundle: .module)
    }

    private var form: some View {
        Form {
            if hasPin {
                Section {
                    pinField(String(localized: "Current PIN", bundle: .module), $current)
                }
            }
            Section {
                pinField(String(localized: "New PIN", bundle: .module), $new)
                pinField(String(localized: "Confirm PIN", bundle: .module), $confirm)
                Button(hasPin ? String(localized: "Change PIN", bundle: .module) : String(localized: "Set PIN", bundle: .module)) {
                    Task { await save(new) }
                }
                .disabled(saving || new.count != 4 || new != confirm || (hasPin && current.count != 4))
            } footer: {
                #if os(iOS)
                Text(explanation)
                #endif
            }
            if hasPin {
                Section {
                    Button(String(localized: "Remove PIN", bundle: .module), role: .destructive) { Task { await save(nil) } }
                        .disabled(saving || current.count != 4)
                }
            }
            if let error {
                Section { Text(error).foregroundStyle(.red) }
            }
        }
    }

    private func pinField(_ title: String, _ text: Binding<String>) -> some View {
        SecureField(title, text: text)
            #if os(iOS)
            .keyboardType(.numberPad)
            #endif
            .onChange(of: text.wrappedValue) { text.wrappedValue = String(text.wrappedValue.filter(\.isNumber).prefix(4)) }
    }

    private func save(_ pin: String?) async {
        guard let id = services.store.activeID, let client = services.store.client else { return }
        saving = true
        defer { saving = false }
        do {
            let on = try await client.setPin(pin, currentPin: hasPin ? current : nil)
            services.store.setHasPin(on, for: id)
            dismiss()
        } catch {
            let e = StrataError.wrap(error)
            self.error = e.status == 403 && hasPin ? String(localized: "The current PIN isn't right.", bundle: .module) : e.message
        }
    }
}
