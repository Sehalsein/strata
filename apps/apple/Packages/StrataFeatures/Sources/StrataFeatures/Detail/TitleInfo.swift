import SwiftUI
import StrataKit
import StrataDesign
import StrataPlayerUI

/// A title page's badges under its facts, as the TV app's: the age rating, then the picture
/// and sound of the copy Play would pick ("4K", Dolby Vision, Atmos, "5.1"). Nil when there's
/// nothing to show.
@MainActor func titleBadges(certification: String?, file: Candidate?) -> AnyView? {
    let badges = MediaBadge.titleBadges(certification: certification, file: file)
    guard !badges.isEmpty else { return nil }
    return AnyView(HStack(spacing: Metrics.space2) {
        ForEach(badges) { MediaBadgeView(badge: $0) }
    })
}

/// One block of facts at the foot of a title page: "Information", "Languages".
struct InfoSection: Identifiable {
    let title: String
    /// Label and value; rows with no value are left out.
    let rows: [(String, String)]
    var id: String { title }
    var filled: [(String, String)] { rows.filter { !$0.1.isEmpty } }
}

/// The facts at the foot of a title page: side by side on iPad and the TV, one under the
/// other on iPhone, like the TV app's Information and Languages.
struct InfoSections: View {
    let sections: [InfoSection]

    var body: some View {
        let filled = sections.filter { !$0.filled.isEmpty }
        if !filled.isEmpty {
            Group {
                if Metrics.isPadOrTV {
                    HStack(alignment: .top, spacing: Metrics.isTV ? Metrics.space20 : Metrics.space12) {
                        ForEach(filled) { block($0) }
                    }
                } else {
                    VStack(alignment: .leading, spacing: Metrics.space8) {
                        ForEach(filled) { block($0) }
                    }
                }
            }
            .padding(.horizontal, Metrics.gutter)
            #if os(tvOS)
            // Focusable so the remote can scroll down to it.
            .frame(maxWidth: .infinity, alignment: .leading)
            .focusable()
            #endif
        }
    }

    private func block(_ section: InfoSection) -> some View {
        VStack(alignment: .leading, spacing: Metrics.space3) {
            Text(section.title).railHeaderStyle().accessibilityAddTraits(.isHeader)
            Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: Metrics.space6, verticalSpacing: Metrics.space2) {
                ForEach(section.filled, id: \.0) { row in
                    GridRow {
                        Text(row.0).font(.stFootnote).foregroundStyle(Theme.ink3)
                        Text(row.1).font(.stCallout).foregroundStyle(Theme.ink2)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
        }
        .frame(maxWidth: Metrics.isTV ? 820 : Metrics.isPadOrTV ? 560 : nil, alignment: .leading)
    }
}

extension InfoSection {
    /// "Languages": the original's, the ones spoken in it, and the copy's audio tracks.
    static func languages(original: String?, spoken: [String]?, file: Candidate?) -> InfoSection {
        let names = { (codes: [String]) in codes.map(Formatting.language).uniqued().joined(separator: ", ") }
        let audio = (file?.audio ?? []).compactMap(\.language).filter { !$0.isEmpty && $0 != "und" }
        return InfoSection(title: String(localized: "Languages", bundle: .module), rows: [
            (String(localized: "Original Audio", bundle: .module), original.map(Formatting.language) ?? ""),
            (String(localized: "Spoken", bundle: .module), names(spoken ?? [])),
            (String(localized: "Audio", bundle: .module), names(audio)),
        ])
    }

    /// Where it was made: "United States, United Kingdom".
    static func regions(_ codes: [String]?) -> String {
        (codes ?? []).map(Formatting.region).joined(separator: ", ")
    }
}

/// The people of a title page's Cast & Crew rail: the cast, then who made it.
func castAndCrew(cast: [CastMember], crew: [CastMember]?) -> [CastMember] {
    let crew = (crew ?? []).filter { member in !cast.prefix(15).contains { $0.id == member.id } }
    return Array(cast.prefix(15)) + crew
}

#if os(iOS)
/// iPad's "…" on a title page: what doesn't earn a button of its own in the hero (Choose
/// Source, the trailer), as the TV app keeps its hero to Play and a button or two.
struct TitleMoreMenu: View {
    var onSources: (() -> Void)?
    var trailer: URL?
    @Environment(\.openURL) private var openURL
    @Environment(\.captionedActions) private var captioned

    var body: some View {
        if onSources != nil || trailer != nil {
            if captioned {
                // iPhone: one of the captioned row under Play.
                Menu { items } label: { ActionCaption(String(localized: "More", bundle: .module), systemImage: "ellipsis") }
                    .buttonStyle(CaptionButtonStyle())
            } else {
                Menu { items } label: {
                    Image(systemName: "ellipsis").font(.stHeadline).frame(minWidth: 30, minHeight: 30)
                }
                .buttonStyle(.strataGlass)
                .buttonBorderShape(.circle)
                .controlSize(Metrics.heroControlSize)
                .tint(Theme.ink)
                .accessibilityLabel(Text("More", bundle: .module))
            }
        }
    }

    @ViewBuilder private var items: some View {
        if let onSources {
            Button(action: onSources) { Label(String(localized: "Choose Source", bundle: .module), systemImage: "rectangle.stack") }
        }
        if let trailer {
            Button { openURL(trailer) } label: { Label(String(localized: "Watch Trailer", bundle: .module), systemImage: "play.rectangle") }
        }
    }
}

/// Shares a title's link from a toolbar (the title pages', beside Download).
struct ShareTitleToolbarButton: View {
    let ref: TitleRef
    let title: String

    var body: some View {
        if let url = URL(string: "strata://title/\(ref)") {
            ShareLink(item: url, subject: Text(title), message: Text(title)) {
                Label(String(localized: "Share", bundle: .module), systemImage: "square.and.arrow.up")
            }
        }
    }
}
#endif

private extension Array where Element: Hashable {
    /// The same, with repeats after the first taken out.
    func uniqued() -> [Element] {
        var seen = Set<Element>()
        return filter { seen.insert($0).inserted }
    }
}
