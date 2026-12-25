import SwiftUI
import StrataKit
import StrataDesign
import StrataPlayerUI

/// Settings for playing on this device, as Form sections to place in Settings: the
/// quality on cellular data, and downloads with the space they take (iPhone and iPad).
struct PlaybackSettingsSection: View {
    @AppStorage(PlaybackPreferences.autoplayNextKey) private var autoplayNext = true
    @AppStorage(PlaybackPreferences.autoSkipIntroKey) private var autoSkipIntro = false
    @AppStorage(PlaybackPreferences.preferredAudioLanguageKey) private var audioLanguage = ""
    @AppStorage(PlaybackPreferences.preferredSubtitleLanguageKey) private var subtitleLanguage = ""
    #if os(iOS)
    @State private var cellular = CellularQuality.current
    @State private var confirmDeleteAll = false
    @AppStorage(SubtitleSize.storageKey) private var subtitleSize = SubtitleSize.standard.rawValue
    #endif

    var body: some View {
        Section {
            Toggle(String(localized: "Autoplay Next Episode", bundle: .module), isOn: $autoplayNext)
                .nativeSwitch()
            Toggle(String(localized: "Skip Intro Automatically", bundle: .module), isOn: $autoSkipIntro)
                .nativeSwitch()
            Picker(String(localized: "Audio Language", bundle: .module), selection: $audioLanguage) {
                Text("Server Default", bundle: .module).tag("")
                ForEach(PlaybackPreferences.languages, id: \.self) { Text(PlaybackPreferences.name(of: $0)).tag($0) }
            }
            Picker(String(localized: "Subtitle Language", bundle: .module), selection: $subtitleLanguage) {
                Text("Server Default", bundle: .module).tag("")
                ForEach(PlaybackPreferences.languages, id: \.self) { Text(PlaybackPreferences.name(of: $0)).tag($0) }
            }
            #if os(iOS)
            Picker(String(localized: "Cellular Quality", bundle: .module), selection: $cellular) {
                ForEach(CellularQuality.allCases) { Text($0.label).tag($0) }
            }
            .onChange(of: cellular) { _, value in CellularQuality.current = value }
            NavigationLink { SubtitleAppearanceView() } label: {
                LabeledContent(String(localized: "Subtitle Appearance", bundle: .module), value: SubtitleSize(scale: subtitleSize).title)
            }
            #endif
        } header: {
            Text("Playback", bundle: .module)
        } footer: {
            #if os(iOS)
            Text("Languages are used when a title has them. When Strata chooses the source on cellular data, it picks one no sharper than the Cellular Quality. A source you choose yourself always plays as it is.", bundle: .module)
            #else
            Text("Languages are used when a title has them. Subtitle size and style are under Accessibility in Settings on this Apple TV.", bundle: .module)
            #endif
        }
        #if os(iOS)
        downloads
        #endif
    }

    #if os(iOS)
    @ViewBuilder private var downloads: some View {
        @Bindable var store = DownloadStore.shared
        Section {
            NavigationLink { DownloadsView() } label: {
                LabeledContent(String(localized: "Downloads", bundle: .module), value: Formatting.size(bytes: Int(store.bytesUsed)) ?? String(localized: "None", bundle: .module))
            }
            Toggle(String(localized: "Download on Cellular", bundle: .module), isOn: $store.allowsCellular)
                .nativeSwitch()
            if !store.items.isEmpty {
                Button(String(localized: "Delete All Downloads", bundle: .module), role: .destructive) { confirmDeleteAll = true }
                    .confirmationDialog(String(localized: "Delete all downloads on this device?", bundle: .module), isPresented: $confirmDeleteAll, titleVisibility: .visible) {
                        Button(String(localized: "Delete All", bundle: .module), role: .destructive) { store.removeAll() }
                    } message: {
                        Text("Every profile's downloads on this device are deleted. They can be downloaded again.", bundle: .module)
                    }
            }
        } header: {
            Text("Downloads", bundle: .module)
        } footer: {
            if let free = DownloadStore.freeSpace, let text = Formatting.size(bytes: Int(free)) {
                Text("\(text) free on this device. Downloads use Wi-Fi unless Download on Cellular is on.", bundle: .module)
            }
        }
    }
    #endif
}

private extension View {
    /// A switch in the system's green when on, as Settings has it. The app's tint is near
    /// white in dark mode, which would put the white knob on a white track.
    @ViewBuilder func nativeSwitch() -> some View {
        #if os(iOS)
        tint(.green)
        #else
        self
        #endif
    }
}
