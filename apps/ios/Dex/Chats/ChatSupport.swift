import AVFoundation
import DexCore
import Observation
import SwiftUI
import UIKit

/// Chats whose title is being rewritten, so the header and the inbox can show it's on its way.
@MainActor
@Observable
final class TitleNaming {
    static let shared = TitleNaming()
    private(set) var naming: Set<String> = []

    func isNaming(_ id: String) -> Bool { naming.contains(id) }

    /// Asks the agent for a new title from the chat's messages (once at a time per chat).
    func regenerate(_ id: String, client: DexClient) {
        guard !naming.contains(id) else { return }
        naming.insert(id)
        Task {
            defer { naming.remove(id) }
            do { _ = try await ChatActions.regenerateTitle(id, client: client) } catch {
                client.notice = "Couldn't regenerate the title: \(error.localizedDescription)"
            }
        }
    }
}

/// Chat actions that don't need the chat to be open (no event subscription).
enum ChatActions {
    static func settle(_ id: String, _ settled: Bool, client: DexClient) async throws {
        try await client.run("triageSession", .string(id), ["settled": .bool(settled)])
    }
    static func snooze(_ id: String, until: Double?, client: DexClient) async throws {
        try await client.run("triageSession", .string(id), ["snoozedUntil": until.map(JSONValue.number) ?? .null])
    }
    static func rename(_ id: String, to title: String, client: DexClient) async throws {
        try await client.run("renameSession", .string(id), .string(title))
    }
    static func regenerateTitle(_ id: String, client: DexClient) async throws -> String {
        try await client.call("regenerateSessionTitle", .string(id), timeout: 60)
    }
    static func mute(_ id: String, _ muted: Bool, client: DexClient) async throws {
        try await client.run("setSessionMuted", .string(id), .bool(muted))
    }
    /// Sends a message to a chat that isn't open (one just started in the background); `ChatFeed.send` otherwise.
    static func send(_ id: String, _ text: String, attachments: [ChatAttachment], client: DexClient) async throws {
        if attachments.isEmpty {
            try await client.run("sendMessage", .string(id), .string(text))
        } else {
            try await client.run("sendMessage", .string(id), .string(text), .array(attachments.map(\.json)))
        }
    }
    static func delete(_ id: String, client: DexClient) async throws {
        try await client.run("deleteSession", .string(id), timeout: 60)
        Drafts.shared.discard(id)
    }
}

/// "6:00 PM" today, else "Sat 9:00 AM" (the time a snooze option wakes the chat).
func snoozeTime(_ date: Date) -> String {
    let time = date.formatted(date: .omitted, time: .shortened)
    return Calendar.current.isDateInToday(date) ? time : "\(date.formatted(.dateTime.weekday(.abbreviated))) \(time)"
}

/// What the message box holds, shared by the chat so a message's "Edit" can put its text back in the box. A chat's is
/// kept in `Drafts` (`draftKey` is its chat), so it outlives the chat's screen.
@MainActor
@Observable
final class ComposerModel {
    var text = "" { didSet { if text != oldValue { Drafts.shared.changed(self) } } }
    /// Files attached to the message being written (see Attachments.swift).
    var attachments: [DraftAttachment] = [] { didSet { if attachments.isEmpty != oldValue.isEmpty { Drafts.shared.changed(self) } } }
    /// Bumped to put the caret in the box.
    var focusRequest = 0
    @ObservationIgnored let draftKey: String?

    /// (Setting `text` here doesn't count as a change.)
    init(draftKey: String? = nil, text: String = "") {
        self.draftKey = draftKey
        self.text = text
    }

    func fill(_ text: String) {
        self.text = text
        focusRequest += 1
    }
}

/// Loads media Dex stores (`/api/media/…`) with the session cookie, and keeps recent images in memory.
@MainActor
final class MediaLoader {
    static let shared = MediaLoader()
    private let images: NSCache<NSString, UIImage> = {
        let cache = NSCache<NSString, UIImage>()
        cache.countLimit = 60
        cache.totalCostLimit = 64 * 1024 * 1024
        return cache
    }()
    private let svgAvatars: NSCache<NSString, NSString> = {
        let cache = NSCache<NSString, NSString>()
        cache.countLimit = 40
        return cache
    }()
    private var downloadedFiles: [String: URL] = [:]

    enum AvatarContent {
        case image(UIImage)
        case svg(String)
    }

    private static func pixelCost(_ image: UIImage) -> Int {
        max(1, Int(image.size.width * image.size.height * image.scale * image.scale * 4))
    }

    /// The mock agent's server: there's nothing to fetch, so media shows as a drawn placeholder.
    static func isMock(_ server: URL?) -> Bool { server?.host() == "mock.dex.local" }

    func cached(_ key: String) -> UIImage? { images.object(forKey: key as NSString) }

    func clear() {
        images.removeAllObjects()
        svgAvatars.removeAllObjects()
        downloadedFiles.removeAll()
    }

    /// Downloads any remote asset (audio clip, video, image, or attached file) to a local temporary export URL,
    /// attaching Dex's session cookie only when the URL shares the signed-in server's origin.
    func download(_ url: URL, suggestedName: String? = nil, client: DexClient) async throws -> URL {
        let key = "\(url.absoluteString)|\(suggestedName ?? "")"
        if let existing = downloadedFiles[key], FileManager.default.fileExists(atPath: existing.path()) {
            return existing
        }
        let dir = FileManager.default.temporaryDirectory.appending(path: "DexExport/\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        if Self.isMock(client.server) {
            let name = Self.sanitizedFileName(suggestedName, fallback: url.lastPathComponent, ext: url.pathExtension.isEmpty ? "png" : url.pathExtension)
            let target = dir.appending(path: name)
            let data = Self.placeholder(seed: url.lastPathComponent).pngData() ?? Data()
            try data.write(to: target, options: .atomic)
            downloadedFiles[key] = target
            return target
        }
        let own = client.server.map { DexHTTP.sameOrigin(url, $0) } ?? false
        let request = DexHTTP.request(url, token: own ? client.credentials?.token : nil)
        let (tempURL, response) = try await DexHTTP.session.download(for: request)
        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
            try? FileManager.default.removeItem(at: tempURL)
            throw URLError(.badServerResponse)
        }
        let urlExt = url.pathExtension
        let responseName = response.suggestedFilename
        let fallback = (responseName?.isEmpty == false ? responseName! : nil) ?? url.lastPathComponent
        let fileName = Self.sanitizedFileName(suggestedName, fallback: fallback, ext: urlExt)
        let target = dir.appending(path: fileName)
        try FileManager.default.moveItem(at: tempURL, to: target)
        downloadedFiles[key] = target
        return target
    }

    /// Writes an in-memory image (attached image or VM screenshot) into `tmp/DexExport` for saving to Files.
    func exportImage(_ image: UIImage, name: String = "image") throws -> URL {
        let png = image.pngData()
        guard let data = png ?? image.jpegData(compressionQuality: 0.92) else {
            throw URLError(.cannotDecodeContentData)
        }
        let dir = FileManager.default.temporaryDirectory.appending(path: "DexExport/\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let ext = png != nil ? "png" : "jpg"
        let fileName = Self.sanitizedFileName(name, fallback: "image.\(ext)", ext: ext)
        let target = dir.appending(path: fileName)
        try data.write(to: target, options: .atomic)
        return target
    }

    private static func sanitizedFileName(_ preferred: String?, fallback: String, ext: String) -> String {
        let invalid = CharacterSet(charactersIn: "/\\:*?\"<>|\r\n\t\0")
        func clean(_ raw: String) -> String {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            let stripped = trimmed.components(separatedBy: invalid).joined(separator: "_")
            return String(stripped.prefix(120)).trimmingCharacters(in: CharacterSet(charactersIn: ". "))
        }
        let cleanFallback = clean(fallback)
        let base = preferred.map(clean).flatMap { $0.isEmpty ? nil : $0 } ?? (cleanFallback.isEmpty ? "download" : cleanFallback)
        let cleanExt = ext.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if !cleanExt.isEmpty && cleanExt.count <= 10 && !base.lowercased().hasSuffix(".\(cleanExt)") {
            return "\(base).\(cleanExt)"
        }
        return base
    }

    func cachedAvatar(_ path: String) -> AvatarContent? {
        if let image = images.object(forKey: path as NSString) { return .image(image) }
        if let svg = svgAvatars.object(forKey: path as NSString) { return .svg(svg as String) }
        return nil
    }

    /// Fetches a content-addressed `/api/avatars/...` image with the session cookie and caches it in memory.
    func avatar(_ path: String, client: DexClient) async throws -> AvatarContent {
        if let cached = cachedAvatar(path) { return cached }
        guard path.hasPrefix("/api/avatars/"), let server = client.server, !Self.isMock(server),
              let url = ChatMedia.absolute(path, server: server), DexHTTP.sameOrigin(url, server) else {
            throw URLError(.badURL)
        }
        let request = DexHTTP.request(url, token: client.credentials?.token)
        let (data, response) = try await DexHTTP.session.data(for: request)
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            throw URLError(.badServerResponse)
        }
        let mime = http.value(forHTTPHeaderField: "Content-Type")?.lowercased() ?? ""
        if mime.hasPrefix("image/svg+xml") {
            let dataUrl = "data:image/svg+xml;base64," + data.base64EncodedString()
            svgAvatars.setObject(dataUrl as NSString, forKey: path as NSString)
            return .svg(dataUrl)
        }
        guard let decoded = UIImage(data: data) else { throw URLError(.cannotDecodeContentData) }
        images.setObject(decoded, forKey: path as NSString, cost: Self.pixelCost(decoded))
        return .image(decoded)
    }

    func image(_ url: URL, client: DexClient) async throws -> UIImage {
        if let image = cached(url.absoluteString) { return image }
        let image: UIImage
        if Self.isMock(client.server) {
            image = Self.placeholder(seed: url.lastPathComponent)
        } else {
            let own = client.server.map { DexHTTP.sameOrigin(url, $0) } ?? false
            let request = DexHTTP.request(url, token: own ? client.credentials?.token : nil)
            let (data, response) = try await DexHTTP.session.data(for: request)
            if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) { throw URLError(.badServerResponse) }
            guard let decoded = UIImage(data: data) else { throw URLError(.cannotDecodeContentData) }
            image = decoded
        }
        images.setObject(image, forKey: url.absoluteString as NSString, cost: Self.pixelCost(image))
        return image
    }

    /// A screenshot left out of the transcript, loaded by its ref (once per chat and ref).
    func screenshot(ref: String, feed: ChatFeed) async throws -> UIImage? {
        let key = "\(feed.sessionId):\(ref)"
        if let image = cached(key) { return image }
        guard let loaded = try await feed.image(ref: ref), let image = UIImage(data: loaded.data) else { return nil }
        images.setObject(image, forKey: key as NSString, cost: Self.pixelCost(image))
        return image
    }

    /// An asset for AVPlayer that sends the session cookie to Dex.
    func asset(_ url: URL, client: DexClient) -> AVURLAsset {
        var options: [String: Any] = [:]
        if let server = client.server, let token = client.credentials?.token, DexHTTP.sameOrigin(url, server),
           let cookie = DexHTTP.cookie(server: server, token: token) {
            options[AVURLAssetHTTPCookiesKey] = [cookie]
        }
        return AVURLAsset(url: url, options: options)
    }

    /// A soft gradient picture with a chart-like shape (mock media).
    static func placeholder(seed: String) -> UIImage {
        let size = CGSize(width: 640, height: 400)
        return UIGraphicsImageRenderer(size: size).image { context in
            let hue = CGFloat(abs(seed.hashValue % 360)) / 360
            let colors = [UIColor(hue: hue, saturation: 0.5, brightness: 0.95, alpha: 1).cgColor, UIColor(hue: hue, saturation: 0.7, brightness: 0.6, alpha: 1).cgColor]
            let gradient = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: colors as CFArray, locations: [0, 1])!
            context.cgContext.drawLinearGradient(gradient, start: .zero, end: CGPoint(x: size.width, y: size.height), options: [])
            UIColor.white.withAlphaComponent(0.85).setFill()
            for (index, height) in [120, 180, 150, 210, 260, 190, 230].enumerated() {
                context.fill(CGRect(x: 60 + index * 76, y: 340 - height, width: 48, height: height))
            }
        }
    }
}

extension View {
    /// The pulse the web shows while a title is being written ("animate-pulse").
    func namingPulse(_ active: Bool) -> some View {
        modifier(NamingPulse(active: active))
    }
}

private struct NamingPulse: ViewModifier {
    let active: Bool
    func body(content: Content) -> some View {
        if active {
            content
                .foregroundStyle(.secondary)
                .phaseAnimator([1.0, 0.4]) { view, phase in view.opacity(phase) } animation: { _ in .easeInOut(duration: 0.8) }
                .accessibilityLabel("Writing a new title")
        } else {
            content
        }
    }
}
