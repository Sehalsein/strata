import SwiftUI

/// A synopsis cut to a few lines, as the TV app's title pages have it. When it runs longer,
/// "MORE" sits at the end of the last line (iPhone and iPad), or the text can be selected
/// (Apple TV), and either shows all of it in a sheet.
public struct ExpandableText: View {
    let text: String
    /// What the sheet is headed with: the title the text is about.
    let title: String
    let lineLimit: Int
    let font: Font
    let color: Color
    let alignment: TextAlignment

    @State private var truncated = false
    @State private var expanded = false
    /// One line's height and "MORE"'s width, for the fade under "MORE".
    @State private var lineHeight: CGFloat = 0
    @State private var moreWidth: CGFloat = 0

    public init(_ text: String, title: String, lineLimit: Int, font: Font = .stCallout, color: Color = Theme.ink2,
                alignment: TextAlignment = .leading) {
        self.text = text
        self.title = title
        self.lineLimit = lineLimit
        self.font = font
        self.color = color
        self.alignment = alignment
    }

    public var body: some View {
        #if os(tvOS)
        // Over the whole screen, as the TV app shows a description; Menu goes back.
        content
            .fullScreenCover(isPresented: $expanded) { FullTextSheet(title: title, text: text) }
        #else
        content
            .sheet(isPresented: $expanded) { FullTextSheet(title: title, text: text) }
        #endif
    }

    @ViewBuilder private var content: some View {
        #if os(tvOS)
        // Focusable only when there's more to read; otherwise the remote passes over it.
        if truncated {
            Button { expanded = true } label: { label }
                .buttonStyle(SynopsisButtonStyle())
                .accessibilityHint(Text("Shows the whole description", bundle: .module))
        } else {
            label
        }
        #else
        label
            .overlay(alignment: .bottomTrailing) {
                if truncated {
                    Button { expanded = true } label: { more }
                        .buttonStyle(.plain)
                        .accessibilityLabel(Text("More", bundle: .module))
                        .accessibilityHint(Text("Shows the whole description", bundle: .module))
                }
            }
        #endif
    }

    private var more: some View {
        Text("MORE", bundle: .module)
            .font(font)
            .bold()
            .foregroundStyle(color)
            .lineLimit(1)
            .fixedSize()
            .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { moreWidth = $0 }
    }

    private var label: some View {
        Text(text)
            .font(font)
            .foregroundStyle(color)
            .multilineTextAlignment(alignment)
            .lineLimit(lineLimit)
            #if !os(tvOS)
            // The end of the last line fades out under "MORE".
            .mask { fade }
            #endif
            .background {
                // Whether the whole text would fit in the lines it has: the full text is the
                // first choice when it does, so which one shows says if it was cut.
                ViewThatFits(in: .vertical) {
                    Text(text).font(font).multilineTextAlignment(alignment)
                        .fixedSize(horizontal: false, vertical: true)
                        .hidden()
                        .onAppear { truncated = false }
                    Color.clear.onAppear { truncated = true }
                }
                .accessibilityHidden(true)
            }
            .background(alignment: .topLeading) {
                Text(verbatim: "A").font(font).lineLimit(1).hidden()
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { lineHeight = $0 }
                    .accessibilityHidden(true)
            }
    }

    @ViewBuilder private var fade: some View {
        if truncated, lineHeight > 0 {
            VStack(spacing: 0) {
                Rectangle()
                HStack(spacing: 0) {
                    Rectangle()
                    LinearGradient(colors: [.black, .clear], startPoint: .leading, endPoint: .trailing)
                        .frame(width: 28)
                    Color.clear.frame(width: moreWidth + 4)
                }
                .frame(height: lineHeight)
            }
        } else {
            Rectangle()
        }
    }
}

/// The whole of a description, in a sheet over the page.
private struct FullTextSheet: View {
    let title: String
    let text: String
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        #if os(tvOS)
        GeometryReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: Metrics.space6) {
                    Text(title).font(.system(size: 48, weight: .bold)).foregroundStyle(Theme.ink)
                    Text(text).font(.system(size: 34)).foregroundStyle(Theme.ink2)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: 1300, alignment: .leading)
                // In the middle of the screen when it's short.
                .frame(maxWidth: .infinity, minHeight: proxy.size.height)
                // Focusable, so a long one scrolls with the remote.
                .focusable()
                .focusEffectDisabled()
            }
        }
        .background(.ultraThinMaterial)
        .background(Color.black.opacity(0.5))
        .ignoresSafeArea()
        #else
        NavigationStack {
            ScrollView {
                Text(text)
                    .font(.body)
                    .foregroundStyle(Theme.ink)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(Metrics.gutter)
                    .textSelection(.enabled)
            }
            .navigationTitle(title)
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button { dismiss() } label: { Text("Done", bundle: .module) }
                }
            }
        }
        .presentationDetents([.medium, .large])
        #endif
    }
}

#if os(tvOS)
/// The synopsis as a button: a soft platter behind the text when it's focused, as the TV
/// app lifts its description.
private struct SynopsisButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View { Lifted(configuration: configuration) }

    private struct Lifted: View {
        let configuration: Configuration
        @Environment(\.isFocused) private var focused

        var body: some View {
            configuration.label
                .padding(.horizontal, Metrics.space4)
                .padding(.vertical, Metrics.space3)
                .background {
                    RoundedRectangle(cornerRadius: Metrics.radiusMD, style: .continuous)
                        .fill(.white.opacity(focused ? 0.16 : 0))
                }
                .padding(.horizontal, -Metrics.space4)
                .padding(.vertical, -Metrics.space3)
                .scaleEffect(focused ? (configuration.isPressed ? 1 : 1.03) : 1)
                .animation(.easeOut(duration: 0.15), value: focused)
        }
    }
}
#endif
