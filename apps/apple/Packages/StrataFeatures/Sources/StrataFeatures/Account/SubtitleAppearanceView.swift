#if os(iOS)
import SwiftUI
import StrataDesign
import StrataPlayerUI

/// Settings › Subtitle Appearance: a subtitle line as the player will show it, the subtitle
/// style and the size. The styles are Accessibility › Subtitles & Captioning's (apps can't
/// link to that page): picking one here picks it there, for every app. The size is the one
/// Subtitle Size sets in the player's subtitle menu.
struct SubtitleAppearanceView: View {
    @AppStorage(SubtitleSize.storageKey) private var sizeScale = SubtitleSize.standard.rawValue
    @State private var styles = SubtitleAppearance.styles
    @State private var activeStyle = SubtitleAppearance.activeStyleID
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        Form {
            Section {
                SubtitlePreview(String(localized: "I've never seen the sea this still.", bundle: .module), styleID: activeStyle)
                    .listRowInsets(EdgeInsets())
                    .listRowBackground(Color.clear)
            }

            if !styles.isEmpty {
                Section {
                    Picker(selection: Binding(
                        get: { activeStyle },
                        set: { id in
                            SubtitleAppearance.activeStyleID = id
                            activeStyle = id
                        }
                    )) {
                        ForEach(styles) { style in
                            Text(style.name).tag(style.id)
                        }
                    } label: {
                        Text("Style", bundle: .module)
                    }
                    .pickerStyle(.inline)
                    .labelsHidden()
                } header: {
                    Text("Style", bundle: .module)
                } footer: {
                    Text("The same styles as Accessibility › Subtitles & Captioning in the Settings app, where you can also make your own. The style you choose is used in other apps too.", bundle: .module)
                }
            }

            Section {
                Picker(selection: $sizeScale) {
                    ForEach(SubtitleSize.allCases) { size in
                        Text(size.title).tag(size.rawValue)
                    }
                } label: {
                    Text("Size", bundle: .module)
                }
                .pickerStyle(.inline)
                .labelsHidden()
            } header: {
                Text("Size", bundle: .module)
            } footer: {
                Text("You can also change it from the subtitle menu while a video plays.", bundle: .module)
            }
        }
        .scrollContentBackground(.hidden)
        .background(Theme.groupedBg)
        .navigationTitle(Text("Subtitle Appearance", bundle: .module))
        .navigationBarTitleDisplayMode(.inline)
        .onReceive(NotificationCenter.default.publisher(for: SubtitleAppearance.changed)) { _ in refresh() }
        // Back from the Settings app, where a style may have been picked or made.
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { refresh() }
        }
    }

    private func refresh() {
        styles = SubtitleAppearance.styles
        activeStyle = SubtitleAppearance.activeStyleID
    }
}
#endif
