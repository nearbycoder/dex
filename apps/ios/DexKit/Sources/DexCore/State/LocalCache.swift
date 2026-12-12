import Foundation

/// What the device keeps for a quick launch, like the web's localStorage and IndexedDB copies: the last synced state,
/// the model list, and the last few chats opened, so a launch shows them at once while the agent wakes. Nothing secret
/// is in it, and signing out deletes it.
public final class LocalCache: @unchecked Sendable {
    public static let maxChats = 8
    private static let maxChatBytes = 1_500_000

    private let root: URL
    private let queue = DispatchQueue(label: "dex.cache", qos: .utility)
    private let lock = NSLock()
    private var generation: UInt64 = 0

    public init(root: URL? = nil) {
        var base = root ?? FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appending(path: "DexCache")
        self.root = base
        try? FileManager.default.createDirectory(at: base.appending(path: "chats"), withIntermediateDirectories: true)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? base.setResourceValues(values)
    }

    private func currentGeneration() -> UInt64 { lock.withLock { generation } }

    private func stateURL(_ userId: String) -> URL { root.appending(path: "state-\(Self.safe(userId)).json") }
    private var modelsURL: URL { root.appending(path: "models.json") }
    private func chatURL(_ userId: String, _ sessionId: String) -> URL { root.appending(path: "chats/\(Self.safe(userId))-\(Self.safe(sessionId)).json") }

    private static func safe(_ text: String) -> String {
        String(text.map { $0.isLetter || $0.isNumber || $0 == "-" || $0 == "_" ? $0 : "_" })
    }

    // MARK: State

    public func loadState(userId: String) -> DexState? {
        guard let data = try? Data(contentsOf: stateURL(userId)) else { return nil }
        return try? JSONDecoder.dex.decode(DexState.self, from: data)
    }

    public func saveState(_ state: DexState, userId: String) {
        let url = stateURL(userId)
        let gen = currentGeneration()
        queue.async {
            guard self.currentGeneration() == gen else { return }
            try? JSONEncoder.dex.encode(state).write(to: url, options: .atomic)
        }
    }

    // MARK: Models

    public func loadModels() -> ModelCatalog? {
        guard let data = try? Data(contentsOf: modelsURL) else { return nil }
        return try? JSONDecoder.dex.decode(ModelCatalog.self, from: data)
    }

    public func saveModels(_ catalog: ModelCatalog) {
        let url = modelsURL
        queue.async { try? JSONEncoder.dex.encode(catalog).write(to: url, options: .atomic) }
    }

    // MARK: Chats

    private struct SavedChat: Codable {
        let entries: [EntryRecord]
        let artifacts: [ChatArtifact]
    }

    /// The kept copy of a chat, shown until its live snapshot arrives.
    public func loadTranscript(userId: String, sessionId: String) -> TranscriptState? {
        guard let data = try? Data(contentsOf: chatURL(userId, sessionId)), let saved = try? JSONDecoder.dex.decode(SavedChat.self, from: data) else { return nil }
        var state = TranscriptState()
        state.entries = saved.entries
        state.artifacts = saved.artifacts
        state.loaded = true
        return state
    }

    /// Loads a kept chat asynchronously off the main thread.
    public func loadTranscriptAsync(userId: String, sessionId: String) async -> TranscriptState? {
        await withCheckedContinuation { continuation in
            queue.async {
                continuation.resume(returning: self.loadTranscript(userId: userId, sessionId: sessionId))
            }
        }
    }

    /// Keeps a chat (only what a finished chat shows), then the newest `maxChats` only.
    public func saveTranscript(_ transcript: TranscriptState, userId: String, sessionId: String) {
        guard transcript.loaded else { return }
        let url = chatURL(userId, sessionId)
        let folder = root.appending(path: "chats")
        let saved = SavedChat(entries: transcript.entries, artifacts: transcript.artifacts)
        let gen = currentGeneration()
        queue.async {
            guard self.currentGeneration() == gen else { return }
            guard let data = try? JSONEncoder.dex.encode(saved), data.count <= Self.maxChatBytes else { return }
            try? data.write(to: url, options: .atomic)
            let files = (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: [.contentModificationDateKey])) ?? []
            // Pre-fetch modification dates once instead of hitting the filesystem O(N log N) times inside .sorted.
            let dated = files.map { file in
                (file: file, date: (try? file.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast)
            }
            let sorted = dated.sorted { $0.date > $1.date }
            for old in sorted.dropFirst(Self.maxChats) { try? FileManager.default.removeItem(at: old.file) }
        }
    }

    public func removeTranscript(userId: String, sessionId: String) {
        let url = chatURL(userId, sessionId)
        queue.async { try? FileManager.default.removeItem(at: url) }
    }

    /// Forgets everything kept for a quick start (signing out). The model list stays: it's the same for everyone.
    public func clear() {
        lock.withLock { generation &+= 1 }
        queue.sync {
            let files = (try? FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)) ?? []
            for file in files where file.lastPathComponent != "models.json" { try? FileManager.default.removeItem(at: file) }
            try? FileManager.default.createDirectory(at: root.appending(path: "chats"), withIntermediateDirectories: true)
        }
    }

    /// Waits for pending writes (tests).
    public func flush() { queue.sync {} }
}
