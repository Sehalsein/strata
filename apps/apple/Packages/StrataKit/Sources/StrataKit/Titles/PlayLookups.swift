import Foundation
import Observation

/// What Play does for the titles a carousel shows, asked one title at a time. A lookup can
/// take the server seconds (it may search for sources), so one under way is shared and
/// carries on when the carousel moves: the title it's for has its answer when it's next up.
@MainActor
@Observable
public final class PlayLookups {
    /// What the server said, by the card's id.
    public private(set) var answers: [String: PlayOptions] = [:]
    @ObservationIgnored private var asking: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var revision = 0

    public init() {}

    /// Nothing asked yet.
    public var isEmpty: Bool { answers.isEmpty && asking.isEmpty }

    /// Whether a title has been asked about, answered or not.
    public func hasAsked(_ card: TitleCard) -> Bool { answers[card.id] != nil || asking[card.id] != nil }

    /// Forgets every answer, and what's being asked, if something's been watched since
    /// (`revision` moved on): a show's Play is then another episode's.
    public func catchUp(to revision: Int) {
        guard revision != self.revision else { return }
        self.revision = revision
        for task in asking.values { task.cancel() }
        asking = [:]
        answers = [:]
    }

    /// Asks about a title, unless it has been already, and returns once it's answered. The
    /// caller being cancelled doesn't stop the lookup. `keep` runs the change that keeps the
    /// answer (in an animation, say).
    public func ask(
        _ card: TitleCard,
        keep: @escaping @MainActor (() -> Void) -> Void = { $0() },
        _ lookup: @escaping @MainActor (TitleCard) async -> PlayOptions
    ) async {
        guard answers[card.id] == nil else { return }
        let task = asking[card.id] ?? Task {
            let options = await lookup(card)
            // Forgotten meanwhile: what's kept now is the next lookup's.
            guard !Task.isCancelled else { return }
            keep { answers[card.id] = options }
            asking[card.id] = nil
        }
        asking[card.id] = task
        await task.value
    }
}
