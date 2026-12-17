import SwiftUI

/// Views side by side, starting a new line when one is full: a row of badges that would
/// otherwise run off a narrow screen. Each line's views are centred on it vertically.
public struct FlowLayout: Layout {
    public var spacing: CGFloat
    public var lineSpacing: CGFloat

    public init(spacing: CGFloat = Metrics.space2, lineSpacing: CGFloat = Metrics.space2) {
        self.spacing = spacing
        self.lineSpacing = lineSpacing
    }

    public func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let sizes = subviews.map { $0.sizeThatFits(.unspecified) }
        let lines = lines(for: sizes, width: proposal.width ?? .infinity)
        let width = lines.map(\.width).max() ?? 0
        let height = lines.map(\.height).reduce(0, +) + lineSpacing * CGFloat(max(lines.count - 1, 0))
        return CGSize(width: width, height: height)
    }

    public func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let sizes = subviews.map { $0.sizeThatFits(.unspecified) }
        var y = bounds.minY
        for line in lines(for: sizes, width: bounds.width) {
            var x = bounds.minX
            for index in line.indices {
                let size = sizes[index]
                subviews[index].place(at: CGPoint(x: x, y: y + (line.height - size.height) / 2),
                                      anchor: .topLeading, proposal: ProposedViewSize(size))
                x += size.width + spacing
            }
            y += line.height + lineSpacing
        }
    }

    private struct Line {
        var indices: Range<Int>
        var width: CGFloat
        var height: CGFloat
    }

    /// Fills each line until the next view wouldn't fit; a view wider than a whole line gets one to itself.
    private func lines(for sizes: [CGSize], width: CGFloat) -> [Line] {
        var lines: [Line] = []
        var start = 0, lineWidth: CGFloat = 0, lineHeight: CGFloat = 0
        for (index, size) in sizes.enumerated() {
            let needed = index == start ? size.width : lineWidth + spacing + size.width
            if index > start, needed > width {
                lines.append(Line(indices: start..<index, width: lineWidth, height: lineHeight))
                start = index
                lineWidth = size.width
                lineHeight = size.height
            } else {
                lineWidth = needed
                lineHeight = max(lineHeight, size.height)
            }
        }
        if start < sizes.count {
            lines.append(Line(indices: start..<sizes.count, width: lineWidth, height: lineHeight))
        }
        return lines
    }
}
