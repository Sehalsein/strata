import XCTest
@testable import StrataKit

final class SkipPlanTests: XCTestCase {
    private func seg(_ kind: SkipSegment.Kind, _ start: Double, _ end: Double) -> SkipSegment {
        SkipSegment(kind: kind, startMs: Int(start * 1000), endMs: Int(end * 1000))
    }

    func testIntroAndRecapSkipToTheirEnd() {
        let plan = SkipPlan(segments: [seg(.recap, 0, 40), seg(.intro, 60, 150), seg(.credits, 2500, 2600)], chapters: [], duration: 2600)
        XCTAssertEqual(plan.skip(at: 10)?.kind, .recap)
        XCTAssertEqual(plan.skip(at: 10)?.to, 40)
        XCTAssertNil(plan.skip(at: 50))
        XCTAssertEqual(plan.skip(at: 60)?.kind, .intro)
        XCTAssertEqual(plan.skip(at: 60)?.to, 150)
        // Nothing to gain right at the end of it.
        XCTAssertNil(plan.skip(at: 149))
    }

    func testCreditsToTheEndAreTheOutroNotASkip() {
        let plan = SkipPlan(segments: [seg(.credits, 2500, 2600)], chapters: [], duration: 2602)
        XCTAssertEqual(plan.outroStart, 2500)
        XCTAssertNil(plan.skip(at: 2510))
        XCTAssertFalse(plan.isOutro(at: 2499))
        XCTAssertTrue(plan.isOutro(at: 2500))
    }

    /// Iron Man: credits, Nick Fury, then the last card. Skip Credits lands on the scene, and
    /// the outro is only the card after it.
    func testPostCreditsSceneIsKept() {
        let plan = SkipPlan(segments: [seg(.credits, 7039, 7512), seg(.credits, 7546, 7561)], chapters: [], duration: 7563)
        XCTAssertEqual(plan.outroStart, 7546)
        XCTAssertEqual(plan.skip(at: 7100)?.kind, .credits)
        XCTAssertEqual(plan.skip(at: 7100)?.to, 7512)
        XCTAssertFalse(plan.isOutro(at: 7520))
        XCTAssertNil(plan.skip(at: 7550))
    }

    /// Credits that stop well before the file ends: whatever is left is a scene.
    func testStoryAfterTheLastCreditsMeansNoOutro() {
        let plan = SkipPlan(segments: [seg(.credits, 1300, 1390)], chapters: [], duration: 1440)
        XCTAssertNil(plan.outroStart)
        XCTAssertEqual(plan.skip(at: 1310)?.to, 1390)
    }

    /// Anime: ED, a C-part scene, then the preview. The preview is the outro; the ED skips to the scene.
    func testSceneBetweenEndingAndPreview() {
        let plan = SkipPlan(segments: [seg(.intro, 30, 120), seg(.credits, 1290, 1380), seg(.preview, 1410, 1440)], chapters: [], duration: 1440)
        XCTAssertEqual(plan.outroStart, 1410)
        XCTAssertEqual(plan.skip(at: 1300)?.to, 1380)
    }

    /// ED straight into the preview (or overlapping it), with a second of black between.
    func testEndingThenPreviewIsOneOutro() {
        let plan = SkipPlan(segments: [seg(.credits, 1435, 1525), seg(.preview, 1432, 1547)], chapters: [], duration: 1547)
        XCTAssertEqual(plan.outroStart, 1432)
        let joined = SkipPlan(segments: [seg(.credits, 1290, 1380), seg(.preview, 1382, 1440)], chapters: [], duration: 1442)
        XCTAssertEqual(joined.outroStart, 1290)
    }

    func testAClosingRunInTheFirstHalfIsIgnored() {
        XCTAssertNil(SkipPlan(segments: [seg(.credits, 100, 1000)], chapters: [], duration: 1000).outroStart)
    }

    func testChapterNames() {
        XCTAssertEqual(SkipPlan.kind(ofChapter: "Opening"), .intro)
        XCTAssertEqual(SkipPlan.kind(ofChapter: "OP"), .intro)
        XCTAssertEqual(SkipPlan.kind(ofChapter: "OP2 - Unravel"), .intro)
        XCTAssertEqual(SkipPlan.kind(ofChapter: "Intro"), .intro)
        XCTAssertEqual(SkipPlan.kind(ofChapter: "Opening Credits"), .intro)
        XCTAssertEqual(SkipPlan.kind(ofChapter: "Previously On"), .recap)
        XCTAssertEqual(SkipPlan.kind(ofChapter: "End Credits"), .credits)
        XCTAssertEqual(SkipPlan.kind(ofChapter: "Ending"), .credits)
        XCTAssertEqual(SkipPlan.kind(ofChapter: "ED"), .credits)
        XCTAssertEqual(SkipPlan.kind(ofChapter: "Credits"), .credits)
        XCTAssertEqual(SkipPlan.kind(ofChapter: "Preview"), .preview)
        XCTAssertEqual(SkipPlan.kind(ofChapter: "Next Episode"), .preview)
        for story in ["Post-Credits Scene", "Mid-Credits Scene", "End Credits Scene", "After Credits", "Stinger", "Introduction",
                      "Ed's Story", "Operation", "Part A", "Chapter 3", "The End"] {
            XCTAssertNil(SkipPlan.kind(ofChapter: story), story)
        }
    }

    /// The file's chapters mark this cut exactly: they win over the server's times for the
    /// same kind, and each runs to the next chapter.
    func testChaptersWinForTheirKinds() {
        let chapters = [Chapter(startMs: 0, title: "Part A"), Chapter(startMs: 85_000, title: "Opening"), Chapter(startMs: 175_000, title: "Part B"),
                        Chapter(startMs: 1_300_000, title: "Ending"), Chapter(startMs: 1_390_000, title: "Post-Credits Scene"), Chapter(startMs: 1_420_000, title: "Preview")]
        let plan = SkipPlan(segments: [seg(.intro, 60, 150), seg(.credits, 1250, 1440)], chapters: chapters, duration: 1440)
        XCTAssertEqual(plan.skip(at: 90)?.to, 175)
        XCTAssertNil(plan.skip(at: 70))
        XCTAssertEqual(plan.skip(at: 1310)?.to, 1390)
        XCTAssertEqual(plan.outroStart, 1420)
    }

    func testNothingKnown() {
        let plan = SkipPlan(segments: [], chapters: [Chapter(startMs: 0, title: "Chapter 1")], duration: 1400)
        XCTAssertNil(plan.outroStart)
        XCTAssertNil(plan.skip(at: 100))
        XCTAssertNil(SkipPlan.empty.outroStart)
    }
}
