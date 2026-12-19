import SwiftUI

/// The page a cover opens grows out of that cover, rather than sliding in from the side,
/// and shrinks back into it on the way back (iPhone and iPad; a swipe down or from the
/// edge takes it back too). Each stack (`StackHost`) keeps one: a cover marks itself as
/// the source as it's tapped, so a title shown on two rails grows out of the one tapped.
/// Pages opened any other way (a link, a menu) slide in as before.
@MainActor final class TitleZoom {
    /// The cover each page was last opened from.
    fileprivate var sources: [Route: UUID] = [:]

    /// The page opens from `source`, or slides in when there's none.
    func open(_ route: Route, from source: UUID?) { sources[route] = source }
}

extension EnvironmentValues {
    @Entry var titleZoom: TitleZoom? = nil
    @Entry var titleZoomSpace: Namespace.ID? = nil
}

extension View {
    /// A cover that opens `route` when tapped: the page grows out of it. On the Apple TV,
    /// where it's highlighted before it's pressed, its page loads meanwhile.
    func zoomSource(_ route: Route) -> some View {
        #if os(tvOS)
        modifier(PreloadOnFocus(route: route))
        #else
        modifier(ZoomSource(route: route, marksOnTap: true))
        #endif
    }

    /// A view a page grows out of, when it's opened with `id` (`pushRoute(_:zoomFrom:)`).
    func zoomSource(id: UUID) -> some View { modifier(ZoomSource(route: nil, id: id, marksOnTap: false)) }

    /// A pushed page: it grows out of the cover it was opened from, if there was one.
    func zoomDestination(_ route: Route) -> some View { modifier(ZoomDestination(route: route)) }
}

private struct ZoomSource: ViewModifier {
    @Environment(\.titleZoom) private var zoom
    @Environment(\.titleZoomSpace) private var space
    let route: Route?
    @State var id = UUID()
    let marksOnTap: Bool

    func body(content: Content) -> some View {
        #if os(iOS)
        if let zoom, let space {
            content
                .matchedTransitionSource(id: id, in: space)
                // Alongside the link's own tap, which pushes the page.
                .simultaneousGesture(TapGesture().onEnded {
                    if marksOnTap, let route { zoom.open(route, from: id) }
                })
        } else {
            content
        }
        #else
        content
        #endif
    }
}

#if os(tvOS)
/// Loads the title's page once the cover has been highlighted for a moment (not while
/// moving past it), so it's there when it's pressed.
private struct PreloadOnFocus: ViewModifier {
    @Environment(AppServices.self) private var services
    let route: Route
    @FocusState private var focused: Bool

    func body(content: Content) -> some View {
        content
            .focused($focused)
            .task(id: focused) {
                guard focused, case .title(let ref) = route else { return }
                try? await Task.sleep(for: .milliseconds(300))
                guard !Task.isCancelled else { return }
                await services.preload(ref)
            }
    }
}
#endif

private struct ZoomDestination: ViewModifier {
    @Environment(\.titleZoom) private var zoom
    @Environment(\.titleZoomSpace) private var space
    let route: Route

    func body(content: Content) -> some View {
        #if os(iOS)
        if let space, let source = zoom?.sources[route] {
            content.navigationTransition(.zoom(sourceID: source, in: space))
        } else {
            content
        }
        #else
        content
        #endif
    }
}
