import Foundation

/// Which title: its id as the server names it, and whether it's a movie or a show.
///
/// Servers name a title by its catalogue id (a UUID); servers from before catalogue ids
/// by a ref like "tmdb:show:1399" or "anilist:show:154587", and the oldest by TMDB's id
/// alone. The app never reads the id: it hands it back to the server as it came, and the
/// server takes any of those. On the wire it's the id alone.
///
/// `description` is the form the app keeps a title in itself (links, Shortcuts, the Top
/// Shelf), with its type: "show:<id>", or an old ref as it is ("tmdb:show:1399", which
/// names its type already). `init(string:)` reads either back.
public struct TitleRef: Codable, Sendable, Hashable, CustomStringConvertible {
    /// The server's id for the title.
    public var id: String
    public var type: TitleType

    public init(id: String, type: TitleType) {
        self.id = id
        self.type = type
    }

    /// A TMDB movie or show, as servers from before catalogue ids name it.
    public static func tmdb(_ type: TitleType, _ id: Int) -> TitleRef {
        TitleRef(id: "tmdb:\(type.rawValue):\(id)", type: type)
    }

    /// Reads `description` back: "<movie|show>:<id>", or an old ref, "<source>:<type>:<id>"
    /// (a lowercase source, `movie` or `show`, and a positive id without leading zeros).
    /// Nil for anything else.
    public init?(string: String) {
        if let legacy = Self.legacy(string) {
            self.init(id: string, type: legacy.type)
            return
        }
        guard let colon = string.firstIndex(of: ":"), let type = TitleType(rawValue: String(string[..<colon])) else { return nil }
        let id = String(string[string.index(after: colon)...])
        guard !id.isEmpty, id.count <= 100, id.allSatisfy({ $0.isASCII && !$0.isWhitespace && $0 != "/" }) else { return nil }
        self.init(id: id, type: type)
    }

    public var description: String { Self.legacy(id) != nil ? id : "\(type.rawValue):\(id)" }

    /// The TMDB id, when the server named the title by it (servers from before catalogue ids).
    public var tmdbId: Int? {
        guard let legacy = Self.legacy(id), legacy.source == "tmdb" else { return nil }
        return legacy.id
    }

    /// An old ref's parts, "<source>:<type>:<id>".
    private static func legacy(_ text: String) -> (source: String, type: TitleType, id: Int)? {
        let parts = text.split(separator: ":", omittingEmptySubsequences: false)
        guard parts.count == 3 else { return nil }
        let source = String(parts[0]), idText = parts[2]
        guard !source.isEmpty, source.allSatisfy({ $0.isASCII && ($0.isLowercase || $0.isNumber) }),
              let type = TitleType(rawValue: String(parts[1])),
              !idText.isEmpty, idText.allSatisfy({ $0.isASCII && $0.isNumber }), idText.first != "0",
              let id = Int32(idText) else { return nil }
        return (source, type, Int(id))
    }

    /// Kept on the device as `description`. A title from the server is read with its type
    /// (`init(id:type:)`), and sent to it as `id`.
    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let text = try container.decode(String.self)
        guard let ref = TitleRef(string: text) else {
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "Not a title ref: \(text)")
        }
        self = ref
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(description)
    }
}

// MARK: - Lists that leave out what this app can't use

/// A list item this app may not be able to use (one that names no title at all).
protocol ListItem {
    var isUsable: Bool { get }
}

/// A list from the server that drops items which don't decode or aren't usable, rather
/// than failing the whole answer. A missing list reads as empty.
@propertyWrapper
public struct LossyList<Element: Codable & Sendable & Hashable>: Codable, Sendable, Hashable {
    public var wrappedValue: [Element]

    public init(wrappedValue: [Element]) { self.wrappedValue = wrappedValue }

    public init(from decoder: Decoder) throws {
        wrappedValue = try Self.decode(from: decoder)
    }

    public func encode(to encoder: Encoder) throws {
        try wrappedValue.encode(to: encoder)
    }

    static func decode(from decoder: Decoder) throws -> [Element] {
        var container = try decoder.unkeyedContainer()
        return container.decodeLossy(Element.self)
    }
}

extension UnkeyedDecodingContainer {
    /// The items that decode and are usable; the rest are stepped past.
    mutating func decodeLossy<Element: Decodable>(_ type: Element.Type) -> [Element] {
        var items: [Element] = []
        while !isAtEnd {
            if let item = try? decode(Element.self) {
                if let listed = item as? ListItem, !listed.isUsable { continue }
                items.append(item)
            } else if (try? decode(Skip.self)) == nil {
                break
            }
        }
        return items
    }
}

/// Decodes from anything, reading nothing: steps an unkeyed container past one item.
private struct Skip: Decodable {
    init(from decoder: Decoder) {}
}

extension KeyedDecodingContainer {
    /// A missing or null list is an empty one.
    func decode<T>(_ type: LossyList<T>.Type, forKey key: Key) throws -> LossyList<T> {
        try decodeIfPresent(type, forKey: key) ?? LossyList(wrappedValue: [])
    }
}
