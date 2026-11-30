import Foundation

/// What a call or preview needs to speak: get Reverb-TTS ready on demand and synthesize text into 24 kHz mono audio.
public protocol VoiceSynthesizing: Sendable {
    /// Gets the voice engine ready (on-demand download of Reverb-TTS + codec decoder + tokenizer, `progress` 0...1).
    func prepare(progress: @escaping @Sendable (Double) -> Void) async throws
    /// Gets the voice engine ready and optionally pre-warms `voice`'s reference JSON so the first utterance has no fetch delay.
    func prepare(voice: Voice?, updatedAt: Double?, progress: @escaping @Sendable (Double) -> Void) async throws
    /// Synthesizes text into 24 kHz mono PCM samples in `voice`.
    func synthesize(_ text: String, voice: Voice, language: ReverbLanguage?, updatedAt: Double?) async throws -> [Float]
    /// Streams 24 kHz mono PCM chunks as soon as each chunk finishes decoding so playback starts without waiting for the whole utterance.
    func synthesizeStream(
        _ text: String,
        voice: Voice,
        language: ReverbLanguage?,
        updatedAt: Double?,
        onChunk: @escaping @Sendable ([Float]) async -> Void
    ) async throws
}

public extension VoiceSynthesizing {
    func prepare(voice: Voice?, updatedAt: Double?, progress: @escaping @Sendable (Double) -> Void) async throws {
        try await prepare(progress: progress)
    }

    func synthesize(_ text: String, voice: Voice) async throws -> [Float] {
        try await synthesize(text, voice: voice, language: nil, updatedAt: nil)
    }

    func synthesizeStream(
        _ text: String,
        voice: Voice,
        language: ReverbLanguage?,
        updatedAt: Double?,
        onChunk: @escaping @Sendable ([Float]) async -> Void
    ) async throws {
        let samples = try await synthesize(text, voice: voice, language: language, updatedAt: updatedAt)
        if !samples.isEmpty {
            await onChunk(samples)
        }
    }
}

/// Whisper task: transcribe in the spoken language or translate into English.
public enum WhisperTask: String, CaseIterable, Codable, Sendable, Hashable, Identifiable {
    case transcribe
    case translate
    public var id: String { rawValue }
    public var label: String { self == .transcribe ? "Transcribe" : "Translate to English" }
}

/// Output of on-device Whisper transcription/translation.
public struct WhisperResult: Sendable, Hashable {
    public let text: String
    public let language: ReverbLanguage
    public init(text: String, language: ReverbLanguage) {
        self.text = text; self.language = language
    }
}

/// On-device Whisper speech-to-text for transcribing/translating cloned voice clips.
public protocol VoiceTranscribing: Sendable {
    /// Downloads Whisper on demand (if needed, reporting 0...1 progress) and transcribes or translates 16 kHz mono PCM.
    func transcribe(
        samples16k: [Float],
        language: ReverbLanguage?,
        task: WhisperTask,
        progress: @escaping @Sendable (Double) -> Void
    ) async throws -> WhisperResult
}

/// Encoded voice ready to save to DexAgent (`saveVoice`).
public struct ClonedVoiceResult: Sendable, Hashable {
    public let codesB64: String
    public let frames: Int
    public let speechFrames: Int
    public let duration: Double
    public let language: ReverbLanguage
    public let transcript: String

    public init(codesB64: String, frames: Int, speechFrames: Int, duration: Double, language: ReverbLanguage, transcript: String) {
        self.codesB64 = codesB64; self.frames = frames; self.speechFrames = speechFrames
        self.duration = duration; self.language = language; self.transcript = transcript
    }
}

/// On-device Higgs Audio v2 codec encoder for zero-shot Reverb voice cloning.
public protocol VoiceCloning: Sendable {
    /// Downloads the Higgs codec encoder on demand (if needed, reporting 0...1 progress) and encodes 24 kHz mono PCM (3–20 s).
    func cloneVoice(
        samples24k: [Float],
        transcript: String,
        language: ReverbLanguage,
        progress: @escaping @Sendable (Double) -> Void
    ) async throws -> ClonedVoiceResult
}

/// Legacy tiny-voca utterance shape (kept for backward compatibility with `/api/voice/phonemes`).
public struct Utterance: Codable, Sendable, Hashable {
    public var ids: [Int]
    public var stress: [Int]
    public var phonemes: String

    public init(ids: [Int], stress: [Int], phonemes: String = "") {
        self.ids = ids; self.stress = stress; self.phonemes = phonemes
    }

    enum CodingKeys: String, CodingKey { case ids, stress, phonemes }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ids = try c.decode([Int].self, forKey: .ids)
        stress = c.value(.stress, default: [])
        phonemes = c.value(.phonemes, default: "")
    }
}

/// Legacy `/api/voice/phonemes` response shape.
public struct PhonemesResponse: Codable, Sendable, Hashable {
    public struct Sentence: Codable, Sendable, Hashable {
        public var text: String
        public var utterances: [Utterance]

        public init(text: String, utterances: [Utterance]) { self.text = text; self.utterances = utterances }

        enum CodingKeys: String, CodingKey { case text, utterances }
        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            text = c.value(.text, default: "")
            utterances = c.value(.utterances, default: [])
        }
    }

    public var sentences: [Sentence]
    public init(sentences: [Sentence]) { self.sentences = sentences }
}

/// Why a voice operation failed, as the UI says it.
public struct VoiceError: LocalizedError, Sendable, Equatable {
    public let message: String
    public let status: Int?
    public init(_ message: String, status: Int? = nil) { self.message = message; self.status = status }
    public var errorDescription: String? { message }

    public static let signedOut = VoiceError("Sign in again to use voice.", status: 401)
    public static let unavailable = VoiceError("Their voice isn't available right now.")
}

/// Dex's authenticated voice endpoints (session cookie, no Origin — works for native apps unchanged).
public struct VoiceServer: Sendable {
    public let server: URL
    public let token: String?
    public let session: URLSession
    /// How long to wait before asking again after a 503 (Dex restarting); one entry per retry.
    let retryDelays: [Duration]

    public init(server: URL, token: String?, session: URLSession = DexHTTP.session, retryDelays: [Duration] = [.seconds(1), .seconds(2)]) {
        self.server = server; self.token = token; self.session = session; self.retryDelays = retryDelays
    }

    /// Legacy tiny-voca revision string.
    public static var modelVersion: String { String(VoiceText.revision.prefix(12)) }

    /// Where an ExecuTorch model or tokenizer file downloads from (`/api/voice/model/<key>?v=<version>`).
    public func modelURL(_ key: VoiceModelKey) -> URL {
        let base = server.appending(path: "api/voice/model/\(key.rawValue)")
        var components = URLComponents(url: base, resolvingAgainstBaseURL: false)
        components?.queryItems = [URLQueryItem(name: "v", value: key.version)]
        return components?.url ?? base
    }

    /// Legacy helper for raw file names (`/api/voice/model/<file>?v=...`).
    public func modelURL(_ file: String) -> URL {
        if let key = VoiceModelKey(rawValue: file) { return modelURL(key) }
        let base = server.appending(path: "api/voice/model/\(file)")
        var components = URLComponents(url: base, resolvingAgainstBaseURL: false)
        components?.queryItems = [URLQueryItem(name: "v", value: Self.modelVersion)]
        return components?.url ?? base
    }

    /// Where one of Reverb-TTS's 16 preset voice JSON files lives (`/api/voice/preset/<id>.json`).
    public func presetVoiceURL(_ id: String) -> URL {
        let base = server.appending(path: "api/voice/preset/\(id).json")
        var components = URLComponents(url: base, resolvingAgainstBaseURL: false)
        components?.queryItems = [URLQueryItem(name: "v", value: VoiceText.reverbRevision)]
        return components?.url ?? base
    }

    /// Where a user's synced custom cloned voice JSON lives (`/api/voice/custom/<id>`).
    public func customVoiceURL(_ id: String, updatedAt: Double? = nil) -> URL {
        let base = server.appending(path: "api/voice/custom/\(id)")
        if let updatedAt, updatedAt > 0 {
            var components = URLComponents(url: base, resolvingAgainstBaseURL: false)
            components?.queryItems = [URLQueryItem(name: "v", value: String(Int64(updatedAt)))]
            return components?.url ?? base
        }
        return base
    }

    /// Downloads and parses one of Reverb-TTS's preset voice JSON files.
    public func presetVoice(_ id: String) async throws -> ReverbVoiceReference {
        let request = DexHTTP.request(presetVoiceURL(id), token: token)
        let body = try await fetchData(request, notFoundMessage: "Preset voice '\(id)' was not found.")
        return try Self.parsePresetVoice(id: id, data: body)
    }

    /// Parses a preset voice JSON payload (`{ name, language, transcript, frames, speech_frames, codes }`).
    public static func parsePresetVoice(id: String, data: Data) throws -> ReverbVoiceReference {
        struct Payload: Decodable {
            let name: String?
            let language: String?
            let transcript: String
            let frames: Int?
            let speech_frames: Int?
            let codes: [Int32]
        }
        let parsed = try JSONDecoder().decode(Payload.self, from: data)
        let frames = parsed.frames ?? (parsed.codes.count / VoiceCodec.codebooks)
        let language = parsed.language.flatMap(ReverbLanguage.init(rawValue:)) ?? .en
        return ReverbVoiceReference(
            id: id,
            name: parsed.name ?? Voice(rawValue: id)?.label ?? id,
            language: language,
            transcript: parsed.transcript,
            frames: frames,
            speechFrames: parsed.speech_frames ?? frames,
            codes: parsed.codes
        )
    }

    /// Downloads and decodes a user's synced custom cloned voice (`/api/voice/custom/<id>`).
    public func customVoice(_ id: String, updatedAt: Double? = nil) async throws -> ReverbVoiceReference {
        let request = DexHTTP.request(customVoiceURL(id, updatedAt: updatedAt), token: token)
        let body = try await fetchData(request, notFoundMessage: "Custom voice not found.")
        let data = try JSONDecoder().decode(CustomVoiceData.self, from: body)
        return try data.toReference()
    }

    /// Normalizes text for Reverb-TTS via Verbalis on Dex (`POST /api/voice/prepare`), falling back gracefully if offline.
    public func prepareText(_ text: String, language: ReverbLanguage) async -> String {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        var request = DexHTTP.request(server.appending(path: "api/voice/prepare"), token: token)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.timeoutInterval = 1.5
        let clipped = Self.clip(trimmed)
        guard let payload = try? JSONEncoder().encode(["text": clipped, "language": language.rawValue]) else {
            return clipped
        }
        request.httpBody = payload
        do {
            let (body, response) = try await session.data(for: request)
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            guard (200..<300).contains(status),
                  let decoded = try? JSONDecoder().decode(PrepareResponse.self, from: body),
                  !decoded.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                return clipped
            }
            return decoded.text
        } catch {
            return clipped
        }
    }

    private struct PrepareResponse: Decodable {
        let text: String
    }

    /// Legacy `/api/voice/phonemes` endpoint (kept for backward compatibility & tests).
    public func phonemes(_ text: String) async throws -> PhonemesResponse {
        var request = DexHTTP.request(server.appending(path: "api/voice/phonemes"), token: token)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(["text": Self.clip(text)])
        let body = try await fetchData(request, notFoundMessage: VoiceError.unavailable.message)
        guard let decoded = try? JSONDecoder().decode(PhonemesResponse.self, from: body) else {
            throw VoiceError.unavailable
        }
        return decoded
    }

    private func fetchData(_ request: URLRequest, notFoundMessage: String) async throws -> Data {
        var attempt = 0
        while true {
            let (body, response): (Data, URLResponse)
            do {
                (body, response) = try await session.data(for: request)
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                throw VoiceError.unavailable
            }
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            if status == 503, attempt < retryDelays.count {
                try await Task.sleep(for: retryDelays[attempt])
                attempt += 1
                continue
            }
            if status == 401 { throw VoiceError.signedOut }
            if status == 404 { throw VoiceError(notFoundMessage, status: 404) }
            guard (200..<300).contains(status) else {
                throw VoiceError(VoiceError.unavailable.message, status: status)
            }
            return body
        }
    }

    private static func clip(_ text: String) -> String {
        let utf16 = text.utf16
        guard utf16.count > VoiceText.maxSpokenCharacters else { return text }
        var end = utf16.index(utf16.startIndex, offsetBy: VoiceText.maxSpokenCharacters)
        if end > utf16.startIndex, end.samePosition(in: text) == nil { end = utf16.index(before: end) }
        return end.samePosition(in: text).map { String(text[..<$0]) } ?? String(text.prefix(VoiceText.maxSpokenCharacters))
    }
}

/// On-demand cache for ExecuTorch voice models, tokenizers, and preset voice JSONs in Application Support/Voice.
/// Files download lazily only when the user actually uses TTS, Whisper, or Voice Cloning, and are excluded from iCloud backups.
public actor VoiceModelStore {
    public static let shared = VoiceModelStore()

    private let directory: URL
    private var inFlight: [VoiceModelKey: Task<URL, Error>] = [:]
    private var presetCache: [String: ReverbVoiceReference] = [:]

    public init(directory: URL? = nil) {
        self.directory = directory ?? URL.applicationSupportDirectory.appending(path: "Voice", directoryHint: .isDirectory)
    }

    /// Directory for a given model key's pinned version.
    private func fileURL(for key: VoiceModelKey) -> URL {
        directory
            .appending(path: "models-\(key.version)", directoryHint: .isDirectory)
            .appending(path: key.rawValue)
    }

    private var presetsFolder: URL {
        directory.appending(path: "presets-\(VoiceText.reverbRevision)", directoryHint: .isDirectory)
    }

    /// Returns the local URL if the file is already cached on disk.
    public func cachedFile(for key: VoiceModelKey) -> URL? {
        let url = fileURL(for: key)
        return FileManager.default.fileExists(atPath: url.path) ? url : nil
    }

    /// Whether every key in `keys` is already downloaded on disk.
    public func hasAll(_ keys: [VoiceModelKey]) -> Bool {
        keys.allSatisfy { cachedFile(for: $0) != nil }
    }

    /// Ensures a single model file is downloaded and cached on disk, reporting `progress` 0...1 while downloading.
    public func file(
        _ key: VoiceModelKey,
        from server: VoiceServer,
        progress: @escaping @Sendable (Double) -> Void
    ) async throws -> URL {
        if let existing = cachedFile(for: key) { return existing }
        if let running = inFlight[key] { return try await running.value }
        let task = Task { try await download(key, from: server, progress: progress) }
        inFlight[key] = task
        defer { inFlight[key] = nil }
        return try await task.value
    }

    /// Ensures a bundle of model files are all downloaded on demand, reporting smooth weighted 0...1 progress
    /// across only the missing files.
    public func ensureBundle(
        _ keys: [VoiceModelKey],
        from server: VoiceServer,
        progress: @escaping @Sendable (Double) -> Void
    ) async throws -> [VoiceModelKey: URL] {
        var resolved: [VoiceModelKey: URL] = [:]
        var missing: [VoiceModelKey] = []
        for key in keys {
            if let existing = cachedFile(for: key) {
                resolved[key] = existing
            } else {
                missing.append(key)
            }
        }
        guard !missing.isEmpty else { return resolved }

        let totalWeight = Double(missing.reduce(Int64(0)) { $0 + $1.approximateBytes })
        var completedWeight = 0.0
        progress(0)
        for key in missing {
            let weight = Double(key.approximateBytes)
            let base = completedWeight
            let url = try await file(key, from: server) { fileFraction in
                let overall = (base + weight * fileFraction) / max(totalWeight, 1)
                progress(min(1, max(0, overall)))
            }
            resolved[key] = url
            completedWeight += weight
        }
        progress(1)
        cleanupLegacyTinyVoca()
        return resolved
    }

    /// Loads a preset voice JSON from memory/disk cache, downloading once from Dex if needed.
    public func presetVoice(_ id: String, from server: VoiceServer) async throws -> ReverbVoiceReference {
        if let cached = presetCache[id] { return cached }
        let diskURL = presetsFolder.appending(path: "\(id).json")
        if let data = try? Data(contentsOf: diskURL),
           let parsed = try? VoiceServer.parsePresetVoice(id: id, data: data) {
            presetCache[id] = parsed
            return parsed
        }
        let request = DexHTTP.request(server.presetVoiceURL(id), token: server.token)
        let (data, response) = try await server.session.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if status == 401 { throw VoiceError.signedOut }
        guard (200..<300).contains(status) else {
            throw VoiceError("Couldn't load voice preset (\(status)).", status: status)
        }
        let parsed = try VoiceServer.parsePresetVoice(id: id, data: data)
        try? FileManager.default.createDirectory(at: presetsFolder, withIntermediateDirectories: true)
        try? data.write(to: diskURL, options: .atomic)
        excludeFromBackup()
        presetCache[id] = parsed
        return parsed
    }

    /// Deletes all cached voice models and presets (e.g., to reclaim storage or in tests).
    public func clear() {
        presetCache.removeAll()
        try? FileManager.default.removeItem(at: directory)
    }

    /// Total bytes used on disk by cached voice models.
    public func diskUsageBytes() -> Int64 {
        let fm = FileManager.default
        guard let enumerator = fm.enumerator(at: directory, includingPropertiesForKeys: [.fileSizeKey]) else { return 0 }
        var total: Int64 = 0
        for case let url as URL in enumerator {
            if let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize {
                total += Int64(size)
            }
        }
        return total
    }

    private final class StreamDownload: NSObject, URLSessionDataDelegate, @unchecked Sendable {
        private let lock = NSLock()
        private let handle: FileHandle
        private let progress: @Sendable (Double) -> Void
        private var continuation: CheckedContinuation<Void, Error>?
        private var expected: Int64 = -1
        private var loaded: Int64 = 0
        private var reported: Int64 = 0
        private var lastFraction: Double = -1

        init(handle: FileHandle, progress: @escaping @Sendable (Double) -> Void, continuation: CheckedContinuation<Void, Error>) {
            self.handle = handle
            self.progress = progress
            self.continuation = continuation
        }

        private func finish(_ result: Result<Void, Error>) {
            let cont: CheckedContinuation<Void, Error>? = lock.withLock {
                let current = continuation
                continuation = nil
                return current
            }
            guard let cont else { return }
            try? handle.close()
            cont.resume(with: result)
        }

        private func emit(_ fraction: Double) {
            let clamped = min(1, max(0, fraction))
            guard clamped > lastFraction else { return }
            lastFraction = clamped
            progress(clamped)
        }

        func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                        completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            if status == 401 {
                completionHandler(.cancel)
                finish(.failure(VoiceError.signedOut))
                return
            }
            guard status == 200 else {
                completionHandler(.cancel)
                finish(.failure(VoiceError("Couldn't download voice model (\(status)).", status: status)))
                return
            }
            lock.withLock {
                expected = response.expectedContentLength
                emit(0)
            }
            completionHandler(.allow)
        }

        func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
            do {
                try handle.write(contentsOf: data)
            } catch {
                dataTask.cancel()
                finish(.failure(error))
                return
            }
            lock.withLock {
                loaded += Int64(data.count)
                if expected > 0, loaded - reported >= 131_072 {
                    reported = loaded
                    emit(Double(loaded) / Double(expected))
                }
            }
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
            if let error {
                let mapped: Error = (error as? URLError)?.code == .cancelled ? CancellationError() : error
                finish(.failure(mapped))
                return
            }
            let mismatch: Bool = lock.withLock {
                if expected > 0, loaded != expected { return true }
                emit(1)
                return false
            }
            if mismatch {
                finish(.failure(VoiceError("Voice model download was interrupted. Try again.")))
            } else {
                finish(.success(()))
            }
        }
    }

    private func download(
        _ key: VoiceModelKey,
        from server: VoiceServer,
        progress: @escaping @Sendable (Double) -> Void
    ) async throws -> URL {
        let request = DexHTTP.request(server.modelURL(key), token: server.token)
        let destination = fileURL(for: key)
        let folder = destination.deletingLastPathComponent()
        let fileManager = FileManager.default
        try fileManager.createDirectory(at: folder, withIntermediateDirectories: true)
        let tempURL = folder.appending(path: "\(key.rawValue).\(UUID().uuidString).part")
        fileManager.createFile(atPath: tempURL.path, contents: nil)
        defer { try? fileManager.removeItem(at: tempURL) }
        let handle = try FileHandle(forWritingTo: tempURL)
        let task = server.session.dataTask(with: request)
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                task.delegate = StreamDownload(handle: handle, progress: progress, continuation: continuation)
                task.resume()
            }
        } onCancel: {
            task.cancel()
        }
        try? fileManager.removeItem(at: destination)
        try fileManager.moveItem(at: tempURL, to: destination)
        excludeFromBackup()
        return destination
    }

    private func excludeFromBackup() {
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        var excluded = directory
        try? excluded.setResourceValues(values)
    }

    private func cleanupLegacyTinyVoca() {
        let fm = FileManager.default
        for item in (try? fm.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? [] {
            if item.lastPathComponent.hasPrefix("tiny-voca-") {
                try? fm.removeItem(at: item)
            }
        }
        // Reclaim superseded models if an older TestFlight build cached them.
        for superseded in [VoiceModelKey.reverbMlxInt4, .reverbCodecEncoderCoreML] {
            let legacyFile = fileURL(for: superseded)
            if fm.fileExists(atPath: legacyFile.path) {
                try? fm.removeItem(at: legacyFile)
            }
        }
    }
}
