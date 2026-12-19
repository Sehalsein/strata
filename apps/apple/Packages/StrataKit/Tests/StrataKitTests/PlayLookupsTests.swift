import XCTest
@testable import StrataKit

@MainActor
final class PlayLookupsTests: XCTestCase {
    private let card = TitleCard(ref: .testShow, title: "Test Show")
    private func options(_ label: String) -> PlayOptions {
        PlayOptions(choice: PlayChoice(label: label, target: .movie(.bunny)), asked: true)
    }

    /// A server that answers when told to.
    @MainActor private final class Server {
        var asked = 0
        private var waiting: [CheckedContinuation<PlayOptions, Never>] = []
        func lookup(_: TitleCard) async -> PlayOptions {
            asked += 1
            return await withCheckedContinuation { waiting.append($0) }
        }
        func answer(_ options: PlayOptions) { waiting.removeFirst().resume(returning: options) }
        func wait(for count: Int) async { while asked < count { await Task.yield() } }
    }

    func testALookupCarriesOnWhenTheCarouselMovesAndIsShared() async {
        let server = Server(), plays = PlayLookups()
        XCTAssertTrue(plays.isEmpty)
        let ahead = Task { await plays.ask(card, server.lookup) }
        await server.wait(for: 1)
        XCTAssertTrue(plays.hasAsked(card))
        ahead.cancel() // the carousel moved on to it
        let onScreen = Task { await plays.ask(card, server.lookup) }
        await Task.yield()
        server.answer(options("Play S1 · E1"))
        await onScreen.value
        XCTAssertEqual(plays.answers[card.id], options("Play S1 · E1"))
        await plays.ask(card, server.lookup)
        XCTAssertEqual(server.asked, 1, "asked once, however often it comes up")
    }

    func testAnAnswerFromBeforeSomethingWasWatchedIsDropped() async {
        let server = Server(), plays = PlayLookups()
        let before = Task { await plays.ask(card, server.lookup) }
        await server.wait(for: 1)
        plays.catchUp(to: 1)
        XCTAssertFalse(plays.hasAsked(card))
        let after = Task { await plays.ask(card, server.lookup) }
        await server.wait(for: 2)
        server.answer(options("Play S1 · E1"))
        await before.value
        XCTAssertNil(plays.answers[card.id])
        XCTAssertTrue(plays.hasAsked(card), "the new lookup is still under way")
        server.answer(options("Play S1 · E2"))
        await after.value
        XCTAssertEqual(plays.answers[card.id], options("Play S1 · E2"))
        plays.catchUp(to: 1)
        XCTAssertNotNil(plays.answers[card.id], "nothing watched since: kept")
    }
}
