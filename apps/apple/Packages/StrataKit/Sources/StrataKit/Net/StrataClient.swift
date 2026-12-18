import Foundation
import CryptoKit

/// Async client for one Strata server. Cheap to create; immutable (`withToken` returns a copy).
///
/// Errors are always `StrataError`. Relative stream/subtitle URLs in responses are resolved
/// against `baseURL`, so `PlayResponse.url` and `SubtitleTrack.url` are ready for AVPlayer.
public final class StrataClient: Sendable {
    public let baseURL: URL
    public let token: String?
    private let session: URLSession
    private let cache: ResponseCache

    /// - Parameters:
    ///   - baseURL: `http(s)://host:port` (see `ServerAddress.normalize`).
    ///   - cacheTTL: how long a catalog answer stays fresh when the server doesn't say
    ///     (`Cache-Control: max-age`); 0 turns caching off.
    ///   - persistent: keeps catalog answers on disk too, so a cold launch paints at once.
    public init(baseURL: URL, token: String? = nil, session: URLSession = StrataNetworking.apiSession,
                cacheTTL: TimeInterval = 30, persistent: Bool = false) {
        self.baseURL = baseURL
        self.token = token
        self.session = session
        self.cache = ResponseCache(ttl: cacheTTL, directory: persistent && cacheTTL > 0 ? ResponseCache.directory(for: token) : nil)
    }

    private init(baseURL: URL, token: String?, session: URLSession, cache: ResponseCache) {
        self.baseURL = baseURL
        self.token = token
        self.session = session
        self.cache = cache
    }

    /// Same server and cache, different credentials.
    public func withToken(_ token: String?) -> StrataClient {
        StrataClient(baseURL: baseURL, token: token, session: session, cacheTTL: cache.ttl, persistent: cache.isPersistent)
    }

    /// Same token, different address (address fallback).
    public func withBaseURL(_ url: URL) -> StrataClient {
        StrataClient(baseURL: url, token: token, session: session, cache: cache)
    }

    /// Drops every cached answer, on disk too (sign-out, profile switch).
    public func clearCache() async { await cache.clear() }

    /// Drops the kept page of the title `target` belongs to (and its seasons).
    public func forget(_ target: PlaybackTarget) async {
        await cache.remove(Self.titlePaths(target.title))
    }

    /// Erases what was kept on disk for a token that's no longer used (a forgotten server,
    /// a replaced session), without needing a client for it.
    public static func purgeCache(token: String) {
        if let directory = ResponseCache.directory(for: token) { try? FileManager.default.removeItem(at: directory) }
    }

    /// Server-relative URL → absolute.
    public func resolve(_ url: URL) -> URL { ServerAddress.resolve(url, against: baseURL) }

    // MARK: - Server & auth

    public func info() async throws -> ServerInfo {
        try await get("/api/info", cached: false)
    }

    public func isSetupRequired() async throws -> Bool {
        try await info().setupRequired
    }

    /// First-run only: creates the server admin and their household. Returns a token.
    /// Needs `setupCode` (from the server's log) unless asked from the server's own machine.
    public func setupAdmin(username: String, password: String, householdName: String? = nil, setupCode: String? = nil) async throws -> String {
        let body = SetupBody(username: username, password: password, householdName: householdName, setupCode: setupCode)
        let res: TokenResponse = try await send("POST", "/api/setup/admin", body: body)
        return res.token
    }

    /// Signs in with a username, or an email when `login` has an "@". Returns the bearer
    /// token; use `withToken(_:)` for an authenticated client.
    public func signIn(login: String, password: String) async throws -> String {
        let login = login.trimmingCharacters(in: .whitespacesAndNewlines)
        let req: URLRequest
        if login.contains("@") {
            req = try request("POST", "/api/auth/sign-in/email", body: EmailCredentials(email: login, password: password))
        } else {
            req = try request("POST", "/api/auth/sign-in/username", body: Credentials(username: login, password: password))
        }
        let (data, response) = try await performWithResponse(req)
        // The bearer plugin puts the signed token in this header; the body has it too.
        if let token = response.value(forHTTPHeaderField: "set-auth-token"), !token.isEmpty { return token }
        if let token = try decode(SignInResponse.self, from: data).token, !token.isEmpty { return token }
        throw StrataError(kind: .decoding, message: String(localized: "The server signed you in but sent no session. Is the app up to date?", bundle: .module))
    }

    /// "Forgot password?": the server emails the account a link to choose a new one, which
    /// opens the app (`strata://reset-password`). Answers the same whether or not an
    /// account uses `email`; 404 where the server can't send email.
    public func requestPasswordReset(email: String) async throws {
        let body = PasswordResetRequestBody(email: email.trimmingCharacters(in: .whitespacesAndNewlines), redirectTo: "/reset-password")
        let _: OKResponse = try await send("POST", "/api/auth/request-password-reset", body: body)
    }

    /// Chooses a new password with the token from the emailed link. Signs the account out
    /// everywhere; 400 `INVALID_TOKEN` once the link has expired or been used.
    public func resetPassword(token: String, newPassword: String) async throws {
        let _: OKResponse = try await send("POST", "/api/auth/reset-password", body: ResetPasswordBody(newPassword: newPassword, token: token))
    }

    /// Ends this session on the server.
    public func signOut() async throws {
        let _: OKResponse = try await send("POST", "/api/auth/sign-out", body: EmptyBody())
        await cache.clear()
    }

    public func me() async throws -> Me {
        try await get("/api/me", cached: false)
    }

    // MARK: Invitations

    /// An invitation, as whoever holds its link sees it (no account needed): who it's for
    /// and which household. 404 once it's used, canceled or expired.
    public func invitation(id: String) async throws -> Invitation {
        try await get("/api/invitations/\(id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id)", cached: false)
    }

    /// Creates an account from an invitation (the server only allows sign-up with one, for
    /// its email). Returns the session's token, or nil where signing up doesn't sign in
    /// (servers that confirm new accounts' email): sign in with the password then.
    public func signUp(email: String, username: String, name: String, password: String, invitationId: String) async throws -> String? {
        let body = SignUpBody(email: email, username: username, name: name, password: password, invitationId: invitationId)
        let (data, response) = try await performWithResponse(request("POST", "/api/auth/sign-up/email", body: body))
        if let token = response.value(forHTTPHeaderField: "set-auth-token"), !token.isEmpty { return token }
        return (try? JSONDecoder().decode(SignInResponse.self, from: data))?.token.flatMap { $0.isEmpty ? nil : $0 }
    }

    /// Accepts an invitation for this account (its email must be the invitation's), then
    /// makes its household this session's.
    public func acceptInvitation(id: String) async throws {
        let res: AcceptInvitationResponse = try await send("POST", "/api/auth/organization/accept-invitation", body: AcceptInvitationBody(invitationId: id))
        if let household = res.invitation?.organizationId { try await setActiveHousehold(household) }
    }

    // MARK: Profile pictures

    /// The server's profile pictures, grouped.
    public func avatars() async throws -> [AvatarGroup] {
        let res: AvatarsResponse = try await get("/api/avatars", cached: true)
        return res.groups
    }

    /// Changes this account's name, and its picture to one of `avatars()` (its `url`) or
    /// none (nil).
    public func updateProfile(name: String, image: String?) async throws {
        let _: OKResponse = try await send("POST", "/api/auth/update-user", body: UpdateProfileBody(name: name, image: image))
    }

    /// A server path (like a profile's `image`) as a full URL on this server.
    public func absoluteURL(_ path: String) -> URL? { URL(string: path, relativeTo: baseURL)?.absoluteURL }

    // MARK: Households

    /// The households this account belongs to.
    public func households() async throws -> [HouseholdSummary] {
        try await get("/api/auth/organization/list", cached: false)
    }

    /// Makes `id` this session's household: the library, lists and limits it sees.
    public func setActiveHousehold(_ id: String) async throws {
        let _: OKResponse = try await send("POST", "/api/auth/organization/set-active", body: SetActiveBody(organizationId: id))
        await cache.clear()
    }

    /// Changes the account's password and signs it out everywhere else. Returns the new
    /// session's token when the server issued one (the old one stops working).
    public func changePassword(current: String, new: String) async throws -> String? {
        let body = ChangePasswordBody(currentPassword: current, newPassword: new, revokeOtherSessions: true)
        let (data, response) = try await performWithResponse(request("POST", "/api/auth/change-password", body: body))
        if let token = response.value(forHTTPHeaderField: "set-auth-token"), !token.isEmpty { return token }
        return (try? JSONDecoder().decode(SignInResponse.self, from: data))?.token
    }

    // MARK: Home-network join

    /// Who can be picked to join a home server without a password (only when `ServerInfo.localJoin`).
    public func homeJoinChoices() async throws -> HomeJoinChoices {
        try await send("POST", "/api/join", body: JoinBody(userId: nil))
    }

    /// Joins as `userId` without a password. The session can watch but not administer.
    public func join(userId: String) async throws -> String {
        let res: TokenResponse = try await send("POST", "/api/join", body: JoinBody(userId: userId))
        return res.token
    }

    /// Signs in with a member's QR code from the dashboard (Better Auth's magic link):
    /// returns the new session's token. Each code works once, for about a minute.
    public func signIn(code: String) async throws -> String {
        let (data, response) = try await rawData(request("GET", "/api/auth/magic-link/verify", query: [URLQueryItem(name: "token", value: code)]))
        // A used or expired code answers with a redirect to the dashboard, not JSON.
        if (200..<300).contains(response.statusCode), let res = try? JSONDecoder().decode(TokenResponse.self, from: data) { return res.token }
        if response.statusCode >= 400 { throw httpError(response.statusCode, data) }
        throw StrataError(kind: .http, status: 410, message: String(localized: "That code has expired or was already used. Show a new one and scan it again.", bundle: .module))
    }

    // MARK: Sign-in by code (RFC 8628: a TV shows a code; a signed-in phone approves it)

    /// The client id the server accepts for the Apple TV app.
    public static let tvClientID = "strata-apple-tv"

    /// Starts a code for this device. Unauthenticated: the device isn't signed in yet.
    public func startDeviceCode(clientID: String = StrataClient.tvClientID) async throws -> DeviceCode {
        try await send("POST", "/api/auth/device/code", body: DeviceCodeBody(client_id: clientID))
    }

    /// One poll for the code's token. The server answers 400 with an OAuth error while
    /// it waits, so those come back as states, not errors.
    public func pollDeviceCode(_ deviceCode: String, clientID: String = StrataClient.tvClientID) async throws -> DeviceTokenPoll {
        let body = DeviceTokenBody(grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: deviceCode, client_id: clientID)
        let (data, response) = try await rawData(request("POST", "/api/auth/device/token", body: body))
        if (200..<300).contains(response.statusCode) {
            let token = try decode(DeviceAccessToken.self, from: data).access_token
            return .approved(token: token)
        }
        let err = httpError(response.statusCode, data)
        switch err.code {
        case "authorization_pending": return .pending
        case "slow_down": return .slowDown
        case "expired_token": return .expired
        case "access_denied": return .denied
        default: throw err
        }
    }

    /// The phone side: looks a code up, which also claims it for this account (needed
    /// before it can be approved).
    public func deviceCodeStatus(userCode: String) async throws -> DeviceCodeStatus {
        try await get("/api/auth/device", query: [URLQueryItem(name: "user_code", value: DeviceCode.normalize(userCode))], cached: false)
    }

    /// Signs the TV in as this account, in this session's household, able only to watch.
    public func approveDevice(userCode: String) async throws {
        let _: OKResponse = try await send("POST", "/api/auth/device/approve", body: UserCodeBody(userCode: DeviceCode.normalize(userCode)))
    }

    public func denyDevice(userCode: String) async throws {
        let _: OKResponse = try await send("POST", "/api/auth/device/deny", body: UserCodeBody(userCode: DeviceCode.normalize(userCode)))
    }

    // MARK: - Catalog

    /// Home in one answer (the hero, the profile's rails, then the catalog's). Not kept.
    public func home() async throws -> [Shelf] {
        let res: ShelvesResponse = try await get("/api/home", cached: false)
        return res.shelves
    }

    /// Home's rails that are the same for everyone: the hero, new, trending.
    /// A server from before Home came in parts answers with all of Home.
    public func homeCatalog(_ policy: CachePolicy = .fresh) async throws -> [Shelf] {
        do {
            let res: ShelvesResponse = try await get("/api/home/catalog", policy: policy)
            // A kept empty Home (from before the server had its TMDB key, say) isn't one to
            // trust: ask again. Servers now don't let an empty one be kept.
            if res.shelves.isEmpty, policy == .fresh {
                let again: ShelvesResponse = try await get("/api/home/catalog", policy: .reload)
                return again.shelves
            }
            return res.shelves
        } catch let error as StrataError where error.isUnsupportedHere {
            return try await home()
        }
    }

    /// Continue Watching, Up Next and My List. Never kept here: they change as the account
    /// watches (on any device). Empty from a server from before Home came in parts (its
    /// `homeCatalog` has them).
    public func homeProfile() async throws -> [Shelf] {
        do {
            let res: ShelvesResponse = try await get("/api/home/profile", cached: false)
            return res.shelves
        } catch let error as StrataError where error.isUnsupportedHere {
            return []
        }
    }

    /// My List: the titles on this account's list, newest first. A server from before
    /// `GET /api/watchlist` has it only as a shelf on Home.
    public func watchlist() async throws -> [TitleCard] {
        do {
            let res: ItemsResponse<TitleCard> = try await get("/api/watchlist", cached: false)
            return res.items
        } catch let error as StrataError where error.isUnsupportedHere {
            return try await home().first { $0.id == "watchlist" }?.items ?? []
        }
    }

    public func browse(_ type: TitleType, list: BrowseList, _ policy: CachePolicy = .fresh) async throws -> [TitleCard] {
        let res: ItemsResponse<TitleCard> = try await get("/api/browse/\(type.rawValue)/\(list.rawValue)", policy: policy)
        return res.items
    }

    /// TMDB genres for movies or shows, in the server's language.
    public func genres(_ type: TitleType, _ policy: CachePolicy = .fresh) async throws -> [Genre] {
        let res: ItemsResponse<Genre> = try await get("/api/genres/\(type.rawValue)", policy: policy)
        return res.items
    }

    /// Rails for one genre: In Your Library, New, Popular, Top Rated.
    public func genreShelves(_ type: TitleType, genreId: Int, _ policy: CachePolicy = .fresh) async throws -> [Shelf] {
        let res: ShelvesResponse = try await get("/api/browse/\(type.rawValue)/genre/\(genreId)", policy: policy)
        return res.shelves
    }

    /// `GET /api/shows`: the Shows tab's spotlight and rails (servers from 0.1.5).
    public func shows(_ policy: CachePolicy = .fresh) async throws -> [Shelf] {
        let res: ShelvesResponse = try await get("/api/shows", policy: policy)
        return res.shelves
    }

    /// `GET /api/movies`: the Movies tab's spotlight and rails, as the server lays it out (newer servers).
    public func movies(_ policy: CachePolicy = .fresh) async throws -> [Shelf] {
        let res: ShelvesResponse = try await get("/api/movies", policy: policy)
        return res.shelves
    }

    public func animeCategories(_ policy: CachePolicy = .fresh) async throws -> [AnimeCategory] {
        let res: ItemsResponse<AnimeCategory> = try await get("/api/anime/categories", policy: policy)
        return res.items
    }

    /// The Anime tab's rails, for every category or just one.
    public func anime(category: String? = nil, _ policy: CachePolicy = .fresh) async throws -> [Shelf] {
        let res: ShelvesResponse = try await get("/api/anime", query: category.map { [URLQueryItem(name: "category", value: $0)] } ?? [], policy: policy)
        return res.shelves
    }

    /// One of the Anime tab's lists in full, for its rail's "See all".
    /// A row in full, from the path its shelf's `seeAll` names (the rail shows only so many).
    public func rowList(_ path: String, _ policy: CachePolicy = .fresh) async throws -> [TitleCard] {
        let res: ItemsResponse<TitleCard> = try await get(path, policy: policy)
        return res.items
    }

    public func animeList(_ id: String, _ policy: CachePolicy = .fresh) async throws -> [TitleCard] {
        let res: ItemsResponse<TitleCard> = try await get("/api/anime/list/\(id)", policy: policy)
        return res.items
    }

    /// Episodes of the shows on this account's list: the last week and the next month.
    public func calendar(_ policy: CachePolicy = .fresh) async throws -> [CalendarEpisode] {
        let res: ItemsResponse<CalendarEpisode> = try await get("/api/calendar", policy: policy)
        return res.items
    }

    /// The calendar as the server words it (episodes and film releases). Older servers send
    /// episodes only: those are turned into entries the way the app used to word them.
    public func calendarEntries(_ policy: CachePolicy = .fresh) async throws -> [CalendarEntry] {
        let res: CalendarResponse = try await get("/api/calendar", policy: policy)
        if let entries = res.entries { return entries }
        return res.items.map { e in
            let label = [e.code, e.name].compactMap { $0 }.joined(separator: " · ")
            return CalendarEntry(
                id: e.id, kind: "episode", ref: e.ref, title: e.title, posterUrl: e.posterUrl, backdropUrl: e.backdropUrl, label: label,
                date: e.airDate, airsAt: e.airsAt, ready: e.available, play: e.season.map { .init(season: $0, episode: e.episode) },
                alert: .init(title: e.title, body: e.hasTime ? String(localized: "\(label) is out now.", bundle: .module) : String(localized: "\(label) airs today.", bundle: .module))
            )
        }
    }

    public func person(_ id: Int, _ policy: CachePolicy = .fresh) async throws -> PersonDetail {
        try await get("/api/person/\(id)", policy: policy)
    }

    public func search(_ query: String) async throws -> [TitleCard] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { return [] }
        let res: ItemsResponse<TitleCard> = try await get("/api/search", query: [URLQueryItem(name: "q", value: q)])
        return res.items
    }

    /// A movie's page (`ref` names a movie).
    public func movie(_ ref: TitleRef, _ policy: CachePolicy = .fresh) async throws -> MovieDetail {
        try await title(ref, "", policy)
    }

    /// A show's page (`ref` names a show).
    public func show(_ ref: TitleRef, _ policy: CachePolicy = .fresh) async throws -> ShowDetail {
        try await title(ref, "", policy)
    }

    public func season(show ref: TitleRef, _ season: Int, _ policy: CachePolicy = .fresh) async throws -> SeasonDetail {
        try await title(ref, "/seasons/\(season)", policy)
    }

    /// `GET /api/titles/<ref>` (and what's under it). A server from before refs knows a
    /// TMDB title only by type and id.
    private func title<T: Decodable>(_ ref: TitleRef, _ suffix: String, _ policy: CachePolicy) async throws -> T {
        do {
            return try await get(Self.titlePath(ref) + suffix, policy: policy)
        } catch let error as StrataError where error.isNotFound || error.kind == .notCached {
            guard let old = Self.oldTitlePath(ref) else { throw error }
            return try await get(old + suffix, policy: policy)
        }
    }

    static func titlePath(_ ref: TitleRef) -> String { "/api/titles/\(ref.id)" }

    /// Where a server from before refs has a TMDB title.
    static func oldTitlePath(_ ref: TitleRef) -> String? {
        ref.tmdbId.map { "/api/titles/\(ref.type.rawValue)/\($0)" }
    }

    /// Every path a title's page may be kept under (and its seasons, under them).
    static func titlePaths(_ ref: TitleRef) -> [String] {
        [titlePath(ref)] + (oldTitlePath(ref).map { [$0] } ?? [])
    }

    /// What the server can play a title from. `discover` asks it to look further than its
    /// library where it's set up to (takes a few seconds); the list is whatever it returns.
    public func sources(_ target: PlaybackTarget, discover: Bool = false) async throws -> [Candidate] {
        try await sourceList(target, discover: discover).items
    }

    /// The sources with the filters the server offers for them (Choose Source). `refresh`
    /// (with `discover`) has the server search again instead of answering from its last look.
    public func sourceList(_ target: PlaybackTarget, discover: Bool = false, refresh: Bool = false) async throws -> SourceList {
        var query = target.queryItems
        if discover { query.append(URLQueryItem(name: "discover", value: "1")) }
        if discover && refresh { query.append(URLQueryItem(name: "refresh", value: "1")) }
        return try await get("/api/sources", query: query, cached: false)
    }

    // MARK: - Playback

    /// Starts a playback session. `startMs` nil resumes from saved progress. Returns
    /// `.preparing` (HTTP 202) while the server gets the source ready; repeat to follow it.
    /// Returns `.needsProbe` (HTTP 428) when the server needs the file's media info first:
    /// read it, send it with `reportProbe`, then repeat the call.
    public func play(_ target: PlaybackTarget,
                     candidateId: String? = nil,
                     startMs: Int? = nil,
                     audioStreamIndex: Int? = nil,
                     caps: ClientCaps = .current) async throws -> PlayOutcome {
        let body = Targeted(target, PlayBody(candidateId: candidateId, startMs: startMs, audioStreamIndex: audioStreamIndex,
                                             preferMaxHeight: candidateId == nil ? NetworkConditions.shared.preferredMaxHeight : nil, caps: caps))
        let (data, response) = try await rawData(request("POST", "/api/play", body: body))
        let status = response.statusCode
        if status == 428 {
            let probe = try decode(NeedsProbeResponse.self, from: data).needsProbe
            return .needsProbe(fileId: probe.fileId, url: probe.url)
        }
        guard (200..<300).contains(status) else { throw httpError(status, data) }
        // 202: the server is getting the source ready; repeat the call to follow it.
        if response.statusCode == 202 {
            return .preparing(try decode(PreparingStatus.self, from: data))
        }
        var res = try decode(PlayResponse.self, from: data)
        res.url = resolve(res.url)
        for i in res.subtitleTracks.indices {
            res.subtitleTracks[i].url = res.subtitleTracks[i].url.map(resolve)
        }
        return .started(res)
    }

    /// Remembers the copy you played of `target`, for Play to go back to on every device;
    /// nil forgets it (it stopped playing). Servers before this answer 404: ignored.
    public func setPick(_ target: PlaybackTarget, candidateId: String?) async throws {
        do {
            let _: OKResponse = try await send("POST", "/api/play/pick", body: Targeted(target, PickBody(candidateId: candidateId)))
        } catch let error as StrataError where error.status == 404 {
            return
        }
    }

    /// Sends the media info the app read from a file (answering `.needsProbe`). `info` is
    /// in the server's `MediaInfo` shape, as StrataPlayerUI's `MediaInfo` encodes.
    public func reportProbe<Info: Encodable & Sendable>(fileId: Int, info: Info) async throws {
        let _: OKResponse = try await send("POST", "/api/files/\(fileId)/probe", body: info)
    }

    /// A fresh link to a device-mode file whose link stopped working mid-play.
    public func refreshLink(sessionId: String) async throws -> URL {
        let res: LinkResponse = try await send("POST", "/api/play/\(sessionId)/link", body: Empty())
        return resolve(res.url)
    }

    /// Tells the household's admins what went wrong with a play (it failed, or only played
    /// after switching copies or file servers). Best-effort: callers ignore errors.
    public func reportPlay(_ target: PlaybackTarget, _ report: PlayReport) async throws {
        let _: OKResponse = try await send("POST", "/api/play/report", body: Targeted(target, report))
    }

    // MARK: Downloads

    /// A file to download and watch offline: its link and how to play it on the device.
    /// Like `play`, the server may first need the file's media info, or time to get it ready.
    public func prepareDownload(_ target: PlaybackTarget, candidateId: String? = nil, caps: ClientCaps = .current) async throws -> DownloadOutcome {
        let body = Targeted(target, PlayBody(candidateId: candidateId, startMs: nil, audioStreamIndex: nil,
                                             preferMaxHeight: candidateId == nil ? NetworkConditions.shared.preferredMaxHeight : nil, caps: caps))
        let (data, response) = try await rawData(request("POST", "/api/downloads", body: body))
        let status = response.statusCode
        if status == 428 {
            let probe = try decode(NeedsProbeResponse.self, from: data).needsProbe
            return .needsProbe(fileId: probe.fileId, url: probe.url)
        }
        guard (200..<300).contains(status) else { throw httpError(status, data) }
        if status == 202 { return .preparing(try decode(PreparingStatus.self, from: data)) }
        var res = try decode(DownloadResponse.self, from: data)
        res.url = resolve(res.url)
        return .ready(res)
    }

    /// A fresh link for a download whose link stopped working.
    public func fileLink(fileId: Int) async throws -> URL {
        let res: LinkResponse = try await send("POST", "/api/files/\(fileId)/link", body: Empty())
        return resolve(res.url)
    }

    /// A request for a file to download: with this account's token when it's on this
    /// server (a file on the server's disk), never for a link elsewhere (TorBox).
    public func downloadRequest(_ url: URL) -> URLRequest {
        var req = URLRequest(url: url)
        req.httpShouldHandleCookies = false
        if let token, isSameOrigin(url) { req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        return req
    }

    /// Ends a session (stops its ffmpeg job). Best-effort callers can ignore errors.
    public func stopPlayback(sessionId: String) async throws {
        let _: OKResponse = try await send("DELETE", "/api/play/\(sessionId)")
    }

    @discardableResult
    public func reportProgress(_ target: PlaybackTarget, positionMs: Int, durationMs: Int, sessionId: String? = nil) async throws -> WatchProgress {
        let body = Targeted(target, ProgressBody(positionMs: max(0, positionMs), durationMs: max(0, durationMs), sessionId: sessionId))
        let res: WatchProgress = try await send("POST", "/api/progress", body: body)
        await cache.remove(Self.titlePaths(target.title))
        return res
    }

    public func setWatched(_ target: PlaybackTarget, _ watched: Bool) async throws {
        let body = Targeted(target, WatchedBody(watched: watched))
        let _: OKResponse = try await send("POST", "/api/watched", body: body)
        await cache.remove(Self.titlePaths(target.title))
    }

    /// Takes a title off Continue Watching and Next Up (until it's watched again); its
    /// progress is kept.
    public func hideFromContinue(_ ref: TitleRef) async throws {
        let path = ref.tmdbId.map { "/api/continue/\(ref.type.rawValue)/\($0)" } ?? "/api/continue/\(ref.id)"
        let _: OKResponse = try await send("DELETE", path)
    }

    public func setWatchlist(_ ref: TitleRef, _ on: Bool) async throws {
        let body = ref.tmdbId.map { WatchlistBody(type: ref.type, tmdbId: $0, on: on) } ?? WatchlistBody(ref: ref.id, on: on)
        let _: OKResponse = try await send("PUT", "/api/watchlist", body: body)
        await cache.remove(["/api/calendar"] + Self.titlePaths(ref))
    }

    /// "Remind me" when a title comes out, or not: the calendar lists it up to a year ahead.
    public func setReminder(_ ref: TitleRef, _ on: Bool) async throws {
        let _: OKResponse = try await send("PUT", "/api/reminders", body: ReminderBody(ref: ref.id, on: on))
        await cache.remove(["/api/calendar"] + Self.titlePaths(ref))
    }

    // MARK: - Ratings, history, stats

    /// Thumbs down, up or love on a title; nil takes the rating away.
    public func setRating(_ ref: TitleRef, _ rating: UserRating?) async throws {
        let _: OKResponse = try await send("PUT", "/api/ratings", body: RatingBody(ref: ref.id, rating: rating))
        await cache.remove(Self.titlePaths(ref))
    }

    /// What this person watched, newest first: pass the last page's `next` as `before`.
    public func history(before: Int? = nil, limit: Int = 30) async throws -> HistoryPage {
        var query = [URLQueryItem(name: "limit", value: String(limit))]
        if let before { query.append(URLQueryItem(name: "before", value: String(before))) }
        return try await get("/api/history", query: query, cached: false)
    }

    /// This person's watching in numbers.
    public func stats() async throws -> WatchStats {
        try await get("/api/stats", cached: false)
    }

    // MARK: - Profile PIN

    /// Sets the profile's PIN (four digits), or removes it with nil. Changing or removing
    /// one takes the current PIN.
    @discardableResult
    public func setPin(_ pin: String?, currentPin: String? = nil) async throws -> Bool {
        let res: PinResponse = try await send("PUT", "/api/me/pin", body: SetPinBody(pin: pin, currentPin: currentPin))
        return res.hasPin
    }

    /// Checks `pin` against this client's profile. Throws a 403 for a wrong one, 429 while
    /// the device is locked out.
    public func verifyPin(_ pin: String) async throws {
        let _: OKResponse = try await send("POST", "/api/me/pin/verify", body: VerifyPinBody(pin: pin))
    }

    /// Fetches a WebVTT track. The server extracts embedded tracks on demand and answers
    /// 202 while that runs; this retries with backoff (honouring Retry-After) until the
    /// text arrives, `maxWait` passes, or the task is cancelled.
    /// Whether `url` points at this client's server (scheme, host and port).
    public func isSameOrigin(_ url: URL) -> Bool { Self.sameOrigin(url, baseURL) }

    static func sameOrigin(_ a: URL, _ b: URL) -> Bool {
        func port(_ u: URL) -> Int? { u.port ?? (u.scheme?.lowercased() == "https" ? 443 : u.scheme?.lowercased() == "http" ? 80 : nil) }
        return a.scheme?.lowercased() == b.scheme?.lowercased()
            && a.host()?.lowercased() == b.host()?.lowercased()
            && port(a) == port(b)
    }

    public func subtitles(_ url: URL, maxWait: TimeInterval = 120) async throws -> String {
        let deadline = Date().addingTimeInterval(maxWait)
        var delay: TimeInterval = 1
        while true {
            let target = resolve(url)
            var req = URLRequest(url: target)
            req.httpShouldHandleCookies = false
            req.setValue("text/vtt, */*", forHTTPHeaderField: "Accept")
            // Credentials only ever go to this server, never to a URL elsewhere.
            if let token, isSameOrigin(target) { req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
            let (data, response) = try await rawData(req)
            let status = response.statusCode
            if status == 202 {
                let retryAfter = response.value(forHTTPHeaderField: "Retry-After").flatMap(TimeInterval.init)
                let wait = min(retryAfter ?? delay, 10)
                guard Date().addingTimeInterval(wait) < deadline else {
                    throw StrataError(kind: .http, status: 202, message: String(localized: "Subtitles are still being prepared. Try again in a moment.", bundle: .module))
                }
                try await Task.sleep(nanoseconds: UInt64(wait * 1_000_000_000))
                delay = min(delay * 2, 8)
                continue
            }
            guard (200..<300).contains(status) else { throw httpError(status, data) }
            return String(decoding: data, as: UTF8.self)
        }
    }

    // MARK: - Plumbing

    private func get<T: Decodable>(_ path: String, query: [URLQueryItem] = [], cached: Bool = true, policy: CachePolicy = .fresh) async throws -> T {
        let req = try request("GET", path, query: query)
        guard cached, cache.ttl > 0 else { return try decode(T.self, from: try await perform(req).0) }
        let key = cacheKey(req)
        if policy != .reload, let hit = await cache.entry(key), policy == .cachedOnly || hit.isFresh {
            return try decode(T.self, from: hit.body)
        }
        if policy == .cachedOnly { throw StrataError(kind: .notCached, message: String(localized: "Not saved on this device yet.", bundle: .module)) }
        // The kept copy's tag lets the server answer "unchanged" (304) without the body.
        let kept = await cache.entry(key)
        // Screens appearing together often ask for the same thing: share one request.
        let task = await cache.shared(key) {
            var conditional = req
            if let tag = kept?.etag { conditional.setValue(tag, forHTTPHeaderField: "If-None-Match") }
            let (data, response) = try await self.rawData(conditional)
            if response.statusCode == 304, let kept {
                return ResponseCache.Fetched(body: kept.body, maxAge: ResponseCache.maxAge(response), etag: kept.etag)
            }
            guard (200..<300).contains(response.statusCode) else { throw self.httpError(response.statusCode, data) }
            return ResponseCache.Fetched(body: data, maxAge: ResponseCache.maxAge(response), etag: response.value(forHTTPHeaderField: "ETag"))
        }
        let result: ResponseCache.Fetched
        do {
            result = try await task.value
        } catch {
            await cache.finished(key, task, result: nil)
            // The server turned it down (signed out, now off limits for this profile, gone):
            // what was kept mustn't be shown in its place.
            if let e = error as? StrataError, [401, 403, 404].contains(e.status) { await cache.remove([key]) }
            throw error
        }
        await cache.finished(key, task, result: result)
        return try decode(T.self, from: result.body)
    }

    private func send<T: Decodable>(_ method: String, _ path: String) async throws -> T {
        let (data, _) = try await perform(request(method, path))
        return try decode(T.self, from: data)
    }

    private func send<T: Decodable, B: Encodable>(_ method: String, _ path: String, body: B) async throws -> T {
        let (data, _) = try await perform(request(method, path, body: body))
        return try decode(T.self, from: data)
    }

    private func request(_ method: String, _ path: String, query: [URLQueryItem] = []) throws -> URLRequest {
        try request(method, path, query: query, body: Optional<Empty>.none)
    }

    private func request<B: Encodable>(_ method: String, _ path: String, query: [URLQueryItem] = [], body: B?) throws -> URLRequest {
        guard var comps = URLComponents(url: baseURL, resolvingAgainstBaseURL: false) else {
            throw StrataError(kind: .invalidInput, message: String(localized: "That doesn't look like a valid server address.", bundle: .module))
        }
        // A path the server gave (a row's `seeAll`, "/api/rows/home/because%3Amovie%3A27205")
        // is already encoded: encoding it again sends "%253A", and the server can't find the row.
        if path.contains("%"), path.removingPercentEncoding != nil {
            comps.percentEncodedPath = path
        } else {
            comps.path = path
        }
        comps.queryItems = query.isEmpty ? nil : query
        // URLComponents leaves "+" alone in queries; servers read it as a space.
        comps.percentEncodedQuery = comps.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        guard let url = comps.url else {
            throw StrataError(kind: .invalidInput, message: String(localized: "That doesn't look like a valid server address.", bundle: .module))
        }
        var req = URLRequest(url: url)
        // The client keeps catalog answers itself (`ResponseCache`); URLCache mustn't answer
        // in its place, or a pull-to-refresh would get the old answer back.
        req.cachePolicy = .reloadIgnoringLocalCacheData
        req.httpMethod = method
        // The bearer token is the only credential. Better Auth also sets a session cookie;
        // sending it back would mix accounts between saved sign-ins, and makes Better Auth
        // demand a browser's Origin header (403 "Missing or null Origin").
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        // This app knows titles by the server's id for them (its catalogue id); a server from
        // before catalogue ids sends its refs ("tmdb:show:1399") whatever this says.
        req.setValue("2", forHTTPHeaderField: "X-Strata-Refs")
        // What this device is, for the server's Devices page.
        for (name, value) in DeviceInfo.headers { req.setValue(value, forHTTPHeaderField: name) }
        if let token { req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONEncoder().encode(body)
        }
        return req
    }

    /// Returns body + status for 2xx; throws `StrataError` otherwise.
    private func perform(_ req: URLRequest) async throws -> (Data, Int) {
        let (data, response) = try await performWithResponse(req)
        return (data, response.statusCode)
    }

    /// `perform`, keeping the response for its headers.
    private func performWithResponse(_ req: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let (data, response) = try await rawData(req)
        guard (200..<300).contains(response.statusCode) else { throw httpError(response.statusCode, data) }
        return (data, response)
    }

    private func rawData(_ req: URLRequest) async throws -> (Data, HTTPURLResponse) {
        do {
            let (data, response) = try await session.data(for: req, delegate: RedirectGuard(origin: baseURL))
            guard let http = response as? HTTPURLResponse else {
                throw StrataError(kind: .decoding, message: String(localized: "The server sent an invalid response.", bundle: .module))
            }
            return (data, http)
        } catch {
            throw StrataError.wrap(error, host: ServerAddress.display(baseURL))
        }
    }

    /// Strata's own routes answer `{ error }`; Better Auth `{ message, code }`, and its
    /// device-code routes OAuth's `{ error, error_description }`.
    private func httpError(_ status: Int, _ data: Data) -> StrataError {
        guard let body = try? JSONDecoder().decode(ErrorBody.self, from: data) else {
            return StrataError.http(status, serverMessage: nil)
        }
        if body.error_description != nil {
            return StrataError.http(status, serverMessage: body.error_description, code: body.error)
        }
        return StrataError.http(status, serverMessage: body.message ?? body.error, code: body.code)
    }

    private func decode<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        do {
            return try JSONDecoder().decode(T.self, from: data)
        } catch {
            Log.net.error("Decoding \(String(describing: T.self), privacy: .public) failed: \(String(describing: error), privacy: .public)")
            throw StrataError.wrap(error)
        }
    }

    /// Path and query only: the cache belongs to this token, and a fallback address of the
    /// same server (`withBaseURL`) shares it.
    private func cacheKey(_ req: URLRequest) -> String {
        guard let url = req.url else { return "" }
        return url.path + (url.query.map { "?" + $0 } ?? "")
    }
}

// MARK: - Bodies

private struct Empty: Encodable {}
private struct EmptyBody: Encodable {}
private struct ErrorBody: Decodable {
    var error: String?
    var message: String?
    var code: String?
    var error_description: String?
}
private struct Credentials: Encodable { var username: String; var password: String }
private struct EmailCredentials: Encodable { var email: String; var password: String }
private struct SetupBody: Encodable { var username: String; var password: String; var householdName: String?; var setupCode: String? }
private struct SetActiveBody: Encodable { var organizationId: String }
private struct PasswordResetRequestBody: Encodable { var email: String; var redirectTo: String }
private struct ResetPasswordBody: Encodable { var newPassword: String; var token: String }
private struct SignUpBody: Encodable { var email: String; var username: String; var name: String; var password: String; var invitationId: String }
private struct AcceptInvitationBody: Encodable { var invitationId: String }
private struct AcceptInvitationResponse: Decodable {
    struct Accepted: Decodable { var organizationId: String? }
    var invitation: Accepted?
}
private struct ChangePasswordBody: Encodable { var currentPassword: String; var newPassword: String; var revokeOtherSessions: Bool }
private struct JoinBody: Encodable { var userId: String? }
private struct AvatarsResponse: Decodable { var groups: [AvatarGroup] }
/// `image: null` is sent, not left out: that's how a picture is cleared.
private struct UpdateProfileBody: Encodable {
    var name: String
    var image: String?
    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(name, forKey: .name)
        try c.encode(image, forKey: .image)
    }
    enum CodingKeys: String, CodingKey { case name, image }
}
private struct DeviceCodeBody: Encodable { var client_id: String }
private struct DeviceTokenBody: Encodable { var grant_type: String; var device_code: String; var client_id: String }
private struct DeviceAccessToken: Decodable { var access_token: String }
private struct UserCodeBody: Encodable { var userCode: String }
/// `{ref, on}` (the server's id for the title); `{type, tmdbId, on}` for a title an old server named by TMDB's id.
private struct WatchlistBody: Encodable {
    var type: TitleType?
    var tmdbId: Int?
    var ref: String?
    var on: Bool
}

/// `rating: null` is sent, not left out: that's how a rating is taken away.
private struct RatingBody: Encodable {
    var ref: String
    var rating: UserRating?
    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(ref, forKey: .ref)
        try c.encode(rating, forKey: .rating)
    }
    enum CodingKeys: String, CodingKey { case ref, rating }
}
/// `pin: null` removes the PIN.
private struct SetPinBody: Encodable {
    var pin: String?
    var currentPin: String?
    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(pin, forKey: .pin)
        try c.encodeIfPresent(currentPin, forKey: .currentPin)
    }
    enum CodingKeys: String, CodingKey { case pin, currentPin }
}
private struct VerifyPinBody: Encodable { var pin: String }
private struct PinResponse: Decodable { var hasPin: Bool }

private struct ReminderBody: Encodable {
    var ref: String
    var on: Bool
}

private struct LinkResponse: Decodable {
    var url: URL
}

/// Which movie or episode a body is about: `ref`, the server's id for the title; `mediaType`
/// and `tmdbId` for a title an old server named by TMDB's id (every server reads those).
private struct TargetFields: Encodable {
    var mediaType: MediaKind?
    var tmdbId: Int?
    var ref: String?
    var season: Int?
    var episode: Int?

    init(_ target: PlaybackTarget) {
        if let tmdbId = target.title.tmdbId {
            mediaType = target.mediaType
            self.tmdbId = tmdbId
        } else {
            ref = target.title.id
        }
        season = target.season
        episode = target.episode
    }
}

/// A body about a movie or episode: the target's fields, then the body's own, in one object.
private struct Targeted<Body: Encodable>: Encodable {
    var target: TargetFields
    var body: Body

    init(_ target: PlaybackTarget, _ body: Body) {
        self.target = TargetFields(target)
        self.body = body
    }

    func encode(to encoder: Encoder) throws {
        try target.encode(to: encoder)
        try body.encode(to: encoder)
    }
}

private struct PickBody: Encodable {
    var candidateId: String?

    func encode(to encoder: Encoder) throws {
        // Sent as null to forget, not left out.
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(candidateId, forKey: .candidateId)
    }

    private enum CodingKeys: String, CodingKey { case candidateId }
}

private struct PlayBody: Encodable {
    var candidateId: String?
    var startMs: Int?
    var audioStreamIndex: Int?
    /// Without a chosen source: prefer one no taller than this (on cellular data).
    var preferMaxHeight: Int?
    var caps: ClientCaps
}

private struct ProgressBody: Encodable {
    var positionMs: Int
    var durationMs: Int
    var sessionId: String?
}

private struct WatchedBody: Encodable {
    var watched: Bool
}

// MARK: - Cache

/// How a catalog read uses the answers kept on this device.
public enum CachePolicy: Sendable {
    /// The kept answer while the server's `max-age` says it's fresh; otherwise ask.
    case fresh
    /// Whatever is kept, however old, without asking; throws `.notCached` when there's none.
    /// With `.fresh` after it, a screen shows the old answer while the new one loads.
    case cachedOnly
    /// Always ask the server (pull to refresh).
    case reload
}

/// GET bodies the server let us keep, in memory and (when persistent) on disk, each with
/// the `max-age` it came with. Stale entries stay until replaced: they're what a screen
/// shows while it asks again.
actor ResponseCache {
    struct Entry: Codable {
        var storedAt: Date
        var maxAge: TimeInterval
        var body: Data
        /// The server's ETag for it, to ask "changed?" next time (absent from older copies).
        var etag: String?
        var isFresh: Bool { Date().timeIntervalSince(storedAt) < maxAge }
    }

    /// An answer as fetched: its body, how long it may be kept, and its tag.
    struct Fetched: Sendable {
        var body: Data
        var maxAge: TimeInterval?
        var etag: String?
    }

    nonisolated let ttl: TimeInterval
    private let directory: URL?
    nonisolated var isPersistent: Bool { directory != nil }
    private var entries: [String: Entry] = [:]
    private var running: [String: Task<Fetched, Error>] = [:]
    private var pruned = false
    private let limit = 64
    /// Disk entries older than this are past any use, even as a placeholder.
    private static let diskLifetime: TimeInterval = 30 * 24 * 3600

    init(ttl: TimeInterval, directory: URL? = nil) {
        self.ttl = ttl
        self.directory = directory
    }

    /// One folder per token, so answers never cross accounts.
    static func directory(for token: String?) -> URL? {
        guard let token, let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first else { return nil }
        return caches.appendingPathComponent("strata-api", isDirectory: true).appendingPathComponent(digest(token), isDirectory: true)
    }

    /// `max-age` from Cache-Control (0: keep it, but ask again next time); -1 for `no-store`;
    /// nil when it doesn't say.
    nonisolated static func maxAge(_ response: HTTPURLResponse) -> TimeInterval? {
        guard let header = response.value(forHTTPHeaderField: "Cache-Control")?.lowercased() else { return nil }
        if header.contains("no-store") { return -1 }
        if header.contains("no-cache") { return 0 }
        guard let range = header.range(of: #"max-age=\d+"#, options: .regularExpression) else { return nil }
        return TimeInterval(header[range].dropFirst("max-age=".count))
    }

    func entry(_ key: String) -> Entry? {
        if let e = entries[key] { return e }
        guard let file = file(for: key), let data = try? Data(contentsOf: file),
              let e = try? PropertyListDecoder().decode(Entry.self, from: data) else { return nil }
        remember(key, e)
        return e
    }

    func set(_ key: String, _ data: Data, maxAge: TimeInterval?, etag: String? = nil) {
        let maxAge = maxAge ?? ttl
        guard maxAge >= 0 else { return remove(key) }
        let e = Entry(storedAt: Date(), maxAge: maxAge, body: data, etag: etag)
        remember(key, e)
        guard let directory, let file = file(for: key) else { return }
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try? PropertyListEncoder().encode(e).write(to: file, options: .atomic)
        pruneOnce()
    }

    /// Drops these paths and everything under them (`/api/titles/show/1` takes its seasons).
    func remove(_ paths: [String]) {
        func matches(_ key: String) -> Bool {
            paths.contains { key == $0 || key.hasPrefix($0 + "/") || key.hasPrefix($0 + "?") }
        }
        for key in entries.keys where matches(key) { entries[key] = nil }
        for key in running.keys where matches(key) { running[key] = nil }
        guard let directory, let files = try? FileManager.default.contentsOfDirectory(atPath: directory.path) else { return }
        // Files are named by path alone: a key with a query takes every query of its path.
        let prefixes = paths.map { Self.fileStem(String($0.split(separator: "?", maxSplits: 1).first ?? "")) + "-" }
        for name in files where prefixes.contains(where: name.hasPrefix) {
            try? FileManager.default.removeItem(at: directory.appendingPathComponent(name))
        }
    }

    func clear() {
        entries.removeAll()
        running.removeAll()
        if let directory { try? FileManager.default.removeItem(at: directory) }
    }

    /// The request already on its way for `key`, or a new one.
    func shared(_ key: String, _ work: @escaping @Sendable () async throws -> Fetched) -> Task<Fetched, Error> {
        if let task = running[key] { return task }
        let task = Task { try await work() }
        running[key] = task
        return task
    }

    /// Forgets the request (if it's still the current one: a clear or a change since it
    /// started means its answer may be out of date) and stores its answer.
    func finished(_ key: String, _ task: Task<Fetched, Error>, result: Fetched?) {
        guard running[key] == task else { return }
        running[key] = nil
        if let result { set(key, result.body, maxAge: result.maxAge, etag: result.etag) }
    }

    private func remove(_ key: String) {
        entries[key] = nil
        if let file = file(for: key) { try? FileManager.default.removeItem(at: file) }
    }

    private func remember(_ key: String, _ e: Entry) {
        if entries[key] == nil, entries.count >= limit, let oldest = entries.min(by: { $0.value.storedAt < $1.value.storedAt })?.key {
            entries[oldest] = nil
        }
        entries[key] = e
    }

    /// Readable path first (so `remove` can match a whole title by prefix), then a digest
    /// of the full key (the query, and to keep names unique and short).
    private func file(for key: String) -> URL? {
        guard let directory else { return nil }
        let path = key.split(separator: "?", maxSplits: 1).first.map(String.init) ?? key
        return directory.appendingPathComponent("\(Self.fileStem(path))-\(Self.digest(key).prefix(16)).plist")
    }

    private static func fileStem(_ path: String) -> String {
        path.split(separator: "/").map { $0.filter { $0.isLetter || $0.isNumber || $0 == "-" } }.joined(separator: "-")
    }

    private static func digest(_ s: String) -> String {
        SHA256.hash(data: Data(s.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    /// Once per launch: sweeps out entries too old to be worth showing.
    private func pruneOnce() {
        guard !pruned, let directory else { return }
        pruned = true
        let fm = FileManager.default
        let cutoff = Date().addingTimeInterval(-Self.diskLifetime)
        for url in (try? fm.contentsOfDirectory(at: directory, includingPropertiesForKeys: [.contentModificationDateKey])) ?? [] {
            let modified = (try? url.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate ?? .distantPast
            if modified < cutoff { try? fm.removeItem(at: url) }
        }
    }
}

/// Drops the bearer token when a redirect leaves the server's origin, so a
/// redirect can never carry credentials to another host.
final class RedirectGuard: NSObject, URLSessionTaskDelegate, Sendable {
    let origin: URL
    init(origin: URL) { self.origin = origin }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest) async -> URLRequest? {
        guard let url = request.url, !StrataClient.sameOrigin(url, origin) else { return request }
        var stripped = request
        stripped.setValue(nil, forHTTPHeaderField: "Authorization")
        return stripped
    }
}
