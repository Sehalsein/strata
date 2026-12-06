import AVFoundation
import CoreGraphics
import Foundation

/// Preview frames for the scrubber, made on the device from the same link the player
/// reads, by a second AVFoundation reader that exists only while someone scrubs.
///
/// What AVFoundation can open gets previews: the server's HLS (remux and transcode) and
/// mp4 / mov files (direct play, downloads). What it can't (MKV and other containers,
/// device links to them) makes no preview: the first failure is remembered for that link
/// and the scrubber keeps its time and chapter readout.
actor ScrubPreviewProvider {
    /// Seconds a cached frame stands for.
    private static let bucketSeconds: TimeInterval = 5
    private static let cacheLimit = 48
    /// Failures in a row before the link is given up on (one can be a cancelled read).
    private static let failureLimit = 3

    private var key: String?
    private var generator: AVAssetImageGenerator?
    private var cache: [Int: CGImage] = [:]
    private var order: [Int] = []
    private var failures = 0
    private var unsupported = false

    /// The frame near `mediaTime`, or `nil` when there's none (unsupported source, no
    /// frame yet, or the read was cancelled by a newer time).
    /// - Parameters:
    ///   - startOffset: where the stream's t=0 sits on the media's timeline (HLS from the resume point).
    func image(at mediaTime: TimeInterval, url: URL, startOffset: TimeInterval, duration: TimeInterval) async -> CGImage? {
        use(url: url, startOffset: startOffset)
        guard !unsupported, mediaTime.isFinite else { return nil }
        let bucket = Int(max(0, mediaTime) / Self.bucketSeconds)
        if let hit = cache[bucket] {
            order.removeAll { $0 == bucket }
            order.append(bucket)
            return hit
        }
        // The middle of the bucket, in the stream's own time; before the stream starts there's nothing.
        var media = (Double(bucket) + 0.5) * Self.bucketSeconds
        if duration > 0 { media = min(media, max(0, duration - 1)) }
        let stream = media - startOffset
        guard stream >= 0, let generator = makeGenerator(url: url) else { return nil }
        do {
            let (image, _) = try await generator.image(at: CMTime(seconds: stream, preferredTimescale: 600))
            failures = 0
            store(image, bucket: bucket)
            return image
        } catch is CancellationError {
            return nil
        } catch {
            if (error as? AVError)?.code == .operationCancelled || Task.isCancelled { return nil }
            failures += 1
            if failures >= Self.failureLimit { unsupported = true; generator.cancelAllCGImageGeneration() }
            return nil
        }
    }

    /// Drops the reader and its frames (playback ended or moved to another title).
    func reset() {
        generator?.cancelAllCGImageGeneration()
        generator = nil
        key = nil
        cache = [:]
        order = []
        failures = 0
        unsupported = false
    }

    private func use(url: URL, startOffset: TimeInterval) {
        let next = "\(url.absoluteString)|\(startOffset)"
        guard next != key else { return }
        reset()
        key = next
    }

    private func makeGenerator(url: URL) -> AVAssetImageGenerator? {
        if let generator { return generator }
        // A separate asset: playback's own reader isn't touched. The link carries its own
        // access (the player passes no headers either); the options are kept minimal.
        let asset = AVURLAsset(url: url, options: [AVURLAssetPreferPreciseDurationAndTimingKey: false])
        let made = AVAssetImageGenerator(asset: asset)
        made.appliesPreferredTrackTransform = true
        made.maximumSize = CGSize(width: 320, height: 180)
        let tolerance = CMTime(seconds: 2, preferredTimescale: 600)
        made.requestedTimeToleranceBefore = tolerance
        made.requestedTimeToleranceAfter = tolerance
        generator = made
        return made
    }

    private func store(_ image: CGImage, bucket: Int) {
        cache[bucket] = image
        order.removeAll { $0 == bucket }
        order.append(bucket)
        while order.count > Self.cacheLimit { cache[order.removeFirst()] = nil }
    }
}
