import Foundation
import SwiftUI

// MARK: - Response wrappers

private struct TRPCResponse<T: Decodable>: Decodable {
    let result: TRPCResult<T>
}

private struct TRPCResult<T: Decodable>: Decodable {
    let data: T
}

// MARK: - DTOs

/// The playable stream for one episode: one URL, whatever the source. The
/// format varies — an HLS playlist for SoundCloud since it retired progressive
/// MP3, a plain file for MIXCLOUD archive mirrors — so nothing here names a
/// format and `isPlaylist` reads it off the URL instead.
struct StreamUrls: Decodable {
    let streamUrl: String

    private enum CodingKeys: String, CodingKey {
        case streamUrl = "stream_url"
    }

    /// HLS needs `AVAssetDownloadTask` to go offline; a plain file (the
    /// MIXCLOUD archive mirror, local dev audio) still downloads as bytes.
    var isPlaylist: Bool {
        (URL(string: streamUrl)?.path ?? streamUrl).lowercased().contains(".m3u8")
    }
}

// Codable rather than Decodable: accents are cached to disk alongside offline
// downloads (see DownloadsStore).
struct PaletteSwatch: Codable, Equatable {
    let name: String
    let rgb: [Double]
    let hsl: [Double]
}

struct AccentColor: Codable, Equatable {
    let rgb: [Double]
    let hsl: [Double]
    /// Every swatch the server's extraction produced (Vibrant, DarkVibrant,
    /// …), for auditioning alternatives to the default pick. Optional because
    /// older server responses predate the field.
    let palette: [PaletteSwatch]?

    /// This accent with a different extraction swatch substituted in; falls
    /// back to the server's default pick when the name is missing from this
    /// episode's palette (or nil).
    func withSwatch(named name: String?) -> AccentColor {
        guard let name,
              let swatch = palette?.first(where: { $0.name == name })
        else { return self }
        return AccentColor(rgb: swatch.rgb, hsl: swatch.hsl, palette: palette)
    }

    /// The swatch this app uses: Vibrant — richer against the dark UI than
    /// the server's DarkVibrant default, which is tuned for the web's white
    /// surroundings. Falls back to the server's pick for responses without
    /// palette data.
    var appSwatch: AccentColor { withSwatch(named: "Vibrant") }

    /// The swatch exactly as extracted — what the web paints the episode
    /// sheet with (`bg-accent`).
    var raw: Color {
        color { $0 }
    }

    /// A step from this accent toward another, in HSL and around the short way
    /// of the hue circle. Lets a screen's colour drift toward the set it's
    /// about to hand over to instead of switching at the last instant.
    func blended(toward other: AccentColor, amount: Double) -> AccentColor {
        guard hsl.count >= 3, other.hsl.count >= 3 else { return self }
        let t = min(1, max(0, amount))

        var hueDelta = other.hsl[0] - hsl[0]
        if hueDelta > 0.5 { hueDelta -= 1 }
        if hueDelta < -0.5 { hueDelta += 1 }
        var hue = hsl[0] + hueDelta * t
        if hue < 0 { hue += 1 }
        if hue > 1 { hue -= 1 }

        func blend(_ a: Double, _ b: Double) -> Double { a + (b - a) * t }
        let blendedRGB = rgb.count == other.rgb.count
            ? zip(rgb, other.rgb).map { blend($0, $1) }
            : rgb

        return AccentColor(
            rgb: blendedRGB,
            hsl: [hue, blend(hsl[1], other.hsl[1]), blend(hsl[2], other.hsl[2])],
            palette: nil
        )
    }

    /// Whether dark text reads better than white on this swatch
    /// (perceived-luminance threshold on the raw RGB).
    var prefersDarkText: Bool {
        guard rgb.count >= 3 else { return false }
        let luminance = 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]
        return luminance > 150
    }

    /// The swatch roughly as the web uses it, for accent elements on light
    /// surfaces (the white FAB pill). The server extracts a dark-leaning
    /// swatch (DarkVibrant) precisely so it reads well against white and can
    /// host white text; the cap keeps unusual artwork from breaking that.
    var onLight: Color {
        color { min($0, 0.45) }
    }

    /// The same thinking mirrored for this app's black surfaces: keep the
    /// swatch's hue and saturation but lift lightness into a range that reads
    /// against black next to near-white text.
    var onDark: Color {
        color { max(0.55, min(0.75, $0)) }
    }

    private func color(lightness clamp: (Double) -> Double) -> Color {
        guard hsl.count >= 3 else { return .black }
        let h = hsl[0]
        let s = hsl[1]
        let l = clamp(hsl[2])
        // Convert HSL → HSB so SwiftUI's Color(hue:saturation:brightness:) can consume it
        let b = l + s * min(l, 1 - l)
        let sHSB = b == 0 ? 0.0 : 2 * (1 - l / b)
        return Color(hue: h, saturation: sHSB, brightness: b)
    }
}

// MARK: - Errors

enum APIError: LocalizedError {
    case badURL
    case invalidResponse(Int)
    case decodingFailed(Error)

    var errorDescription: String? {
        switch self {
        case .badURL:                   return "Invalid URL"
        case .invalidResponse(let c):   return "Server returned \(c)"
        case .decodingFailed(let e):    return "Decode error: \(e.localizedDescription)"
        }
    }
}

// MARK: - Client

final class APIClient {
    static let shared = APIClient()
    private init() {}

    /// Which stream an episode maps to doesn't change, but the URL itself does:
    /// SoundCloud's HLS playlists are CloudFront-signed and stop working after
    /// a few hours, so an app session left open all evening would hand back a
    /// dead playlist. Re-resolving is a single cheap request, so the TTL sits
    /// well under the shortest signature lifetime we've seen (~4h).
    private actor StreamUrlCache {
        private static let ttl: TimeInterval = 30 * 60

        private var entries: [String: (urls: StreamUrls, storedAt: Date)] = [:]

        func get(_ id: String) -> StreamUrls? {
            guard let entry = entries[id] else { return nil }
            guard Date().timeIntervalSince(entry.storedAt) < Self.ttl else {
                entries[id] = nil
                return nil
            }
            return entry.urls
        }

        func set(_ id: String, _ urls: StreamUrls) { entries[id] = (urls, Date()) }
    }
    private let streamUrlCache = StreamUrlCache()

    /// Debug builds can point at a local server with a launch argument
    /// (`-apiBaseURL http://127.0.0.1:3000/api/trpc`), to try server changes
    /// before they ship. Release builds always talk to soulector.app.
    private let baseURL: String = {
        #if DEBUG
        if let override = UserDefaults.standard.string(forKey: "apiBaseURL"), !override.isEmpty {
            return override
        }
        #endif
        return "https://soulector.app/api/trpc"
    }()
    private let session: URLSession = {
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 30
        config.timeoutIntervalForResource = 60
        return URLSession(configuration: config)
    }()

    // MARK: Private helpers

    private func makeURL(procedure: String, input: some Encodable) throws -> URL {
        let data = try JSONEncoder().encode(input)
        let json = String(data: data, encoding: .utf8) ?? "{}"
        var comps = URLComponents(string: "\(baseURL)/\(procedure)")!
        comps.queryItems = [URLQueryItem(name: "input", value: json)]
        guard let url = comps.url else { throw APIError.badURL }
        return url
    }

    private func fetch<T: Decodable>(_ url: URL) async throws -> T {
        let (data, response) = try await session.data(from: url)
        if let http = response as? HTTPURLResponse, !(200...299).contains(http.statusCode) {
            throw APIError.invalidResponse(http.statusCode)
        }
        do {
            return try JSONDecoder().decode(TRPCResponse<T>.self, from: data).result.data
        } catch {
            throw APIError.decodingFailed(error)
        }
    }

    // MARK: Public API

    /// Fetches all episodes. Filtering is done client-side so we always pass "all".
    func fetchEpisodes() async throws -> [Episode] {
        let url = try makeURL(procedure: "episodes.all", input: ["collective": "all"])
        return try await fetch(url)
    }

    /// Returns nil when the episode is not found.
    func fetchStreamUrl(episodeId: String) async throws -> StreamUrls? {
        if let cached = await streamUrlCache.get(episodeId) { return cached }
        let url = try makeURL(procedure: "episode.getStreamUrl", input: ["episodeId": episodeId])
        let urls: StreamUrls? = try await fetch(url)
        if let urls { await streamUrlCache.set(episodeId, urls) }
        return urls
    }

    func fetchAccentColor(episodeId: String) async throws -> AccentColor {
        let url = try makeURL(procedure: "episode.getAccentColor", input: ["episodeId": episodeId])
        return try await fetch(url)
    }

    func fetchTracks(episodeId: String) async throws -> [EpisodeTrack] {
        let url = try makeURL(procedure: "episode.getTracks", input: ["episodeId": episodeId])
        return try await fetch(url)
    }

    /// The episode's transcript, or nil when it has none yet.
    func fetchTranscript(episodeId: String) async throws -> EpisodeTranscript? {
        let url = try makeURL(procedure: "episode.getTranscript", input: ["episodeId": episodeId])
        return try await fetch(url)
    }

    /// Full search index: every episode across all collectives with its tracks.
    /// The procedure takes no input, so — like the web calling it with
    /// `undefined` — we send no `input` query param at all.
    func fetchSearchIndex() async throws -> [SearchIndexEpisode] {
        guard let url = URL(string: "\(baseURL)/episodes.searchIndex") else { throw APIError.badURL }
        return try await fetch(url)
    }
}

// MARK: - Transcripts

/// What was said in an episode, line by line — the same shape the web reads
/// from `episode.getTranscript`.
struct EpisodeTranscript: Decodable, Equatable {
    let episodeId: String
    let segments: [TranscriptSegment]
}

struct TranscriptSegment: Decodable, Equatable {
    let start: Double
    let end: Double
    let text: String
    /// Word timings, when the line still has them (`src/lib/transcriptWords.ts`).
    let words: TranscriptWords?
    /// A stretch the checks couldn't vouch for. Its words are left out on
    /// purpose; consecutive unclear lines arrive as one segment.
    let unclear: Bool?

    var isUnclear: Bool { unclear == true }
}

/// Only word starts travel: `o` is centiseconds since the previous word's
/// start, the first one counted from the line's own start.
struct TranscriptWords: Decodable, Equatable {
    let w: [String]
    let o: [Int]

    func starts(from lineStart: Double) -> [Double] {
        var cs = Int((lineStart * 100).rounded())
        return o.map { delta in
            cs += delta
            return Double(cs) / 100
        }
    }
}
