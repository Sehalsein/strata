import SwiftUI
import StrataKit
import StrataDesign

/// Thumbs down, up or love for a title: what this profile thought of it. The server's
/// "For you" leans on it (a thumbs down takes the title out of their taste).
struct RateButton: View {
    @Environment(AppServices.self) private var services
    let ref: TitleRef
    let rating: UserRating?
    @State private var current: UserRating?
    @State private var choosing = false

    init(ref: TitleRef, rating: UserRating?) {
        self.ref = ref
        self.rating = rating
        _current = State(initialValue: rating)
    }

    var body: some View {
        GlassButton(Self.title(current), systemImage: Self.symbol(current),
                    iconOnly: !Metrics.isPadOrTV || Metrics.isTV, size: Metrics.heroControlSize) {
            choosing = true
        }
        .accessibilityLabel(Text("Rate", bundle: .module))
        .accessibilityValue(Text(Self.title(current)))
        .onChange(of: rating) { current = rating }
        .confirmationDialog(String(localized: "What did you think?", bundle: .module), isPresented: $choosing, titleVisibility: .visible) {
            ForEach([UserRating.love, .up, .down], id: \.self) { choice in
                Button(Self.title(choice) + (choice == current ? " ✓" : "")) { Task { await set(choice) } }
            }
            if current != nil {
                Button(String(localized: "Remove Rating", bundle: .module), role: .destructive) { Task { await set(nil) } }
            }
            Button(String(localized: "Cancel", bundle: .module), role: .cancel) {}
        } message: {
            Text("Your ratings shape the picks on Home.", bundle: .module)
        }
    }

    private func set(_ rating: UserRating?) async {
        let before = current
        current = rating
        do { try await services.titles.setRating(ref, rating) } catch { current = before }
    }

    static func title(_ rating: UserRating?) -> String {
        switch rating {
        case nil: String(localized: "Rate", bundle: .module)
        case .down?: String(localized: "Not for Me", bundle: .module)
        case .up?: String(localized: "I Like This", bundle: .module)
        case .love?: String(localized: "I Love This", bundle: .module)
        }
    }

    static func symbol(_ rating: UserRating?) -> String {
        switch rating {
        case nil: "hand.thumbsup"
        case .down?: "hand.thumbsdown.fill"
        case .up?: "hand.thumbsup.fill"
        case .love?: "heart.fill"
        }
    }
}
