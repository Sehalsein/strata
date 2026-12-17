import XCTest
@testable import StrataDesign

final class ImageSizeTests: XCTestCase {
    func testTMDBArtGetsTheSizeThatCoversTheHero() {
        let art = URL(string: "https://image.tmdb.org/t/p/w780/abc.jpg")!
        XCTAssertEqual(TMDBImage.covering(art, maxPixel: 1000).absoluteString, "https://image.tmdb.org/t/p/w1280/abc.jpg")
        XCTAssertEqual(TMDBImage.covering(art, maxPixel: 2400).absoluteString, "https://image.tmdb.org/t/p/original/abc.jpg")
    }

    /// The catalogue's pictures come from the server, sized in the last path part.
    func testServerArtGetsTheSizeThatCoversTheHero() {
        let art = URL(string: "https://strata.example.com/api/images/01a28666-7450-7a14-aa1e-e0be20f6f7b3/w1280")!
        XCTAssertEqual(TMDBImage.covering(art, maxPixel: 2400).absoluteString, "https://strata.example.com/api/images/01a28666-7450-7a14-aa1e-e0be20f6f7b3/original")
        XCTAssertEqual(TMDBImage.original(art).absoluteString, "https://strata.example.com/api/images/01a28666-7450-7a14-aa1e-e0be20f6f7b3/original")
        let local = URL(string: "http://127.0.0.1:8420/api/images/abc/w780")!
        XCTAssertEqual(TMDBImage.covering(local, maxPixel: 1000).absoluteString, "http://127.0.0.1:8420/api/images/abc/w1280")
    }

    func testOtherArtIsLeftAsItIs() {
        for text in ["https://s4.anilist.co/file/anilistcdn/media/anime/banner/1.jpg", "https://strata.example.com/api/avatars/fox.png"] {
            let url = URL(string: text)!
            XCTAssertEqual(TMDBImage.covering(url, maxPixel: 2400), url)
        }
    }
}
