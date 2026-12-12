import DexCore
import ExecuTorch
import Foundation

// DexVoice: Reverb-TTS (XNNPACK 8da8w backbone + CoreML fp16 Higgs codec decoder + lazy XNNPACK int8 Higgs codec encoder)
// on ExecuTorch, apart from DexCore so only the app links the ExecuTorch runtime, not widgets or notification extensions.

/// Low-level ExecuTorch runner for Reverb-TTS synthesis.
/// Owned exclusively inside the `ReverbSynthesizer` actor so every ExecuTorch call is strictly serialized.
final class ReverbExecuTorchRunner: @unchecked Sendable {
    private let backbone: Module
    private let decoder: Module
    private let tokenizer: HFTokenizer
    private var cachedRefKey: String?
    private var cachedRefCodes64: [Int64] = []

    private let maxPromptTokens = 512
    private let minTargetFrames = ReverbSampler.minFrames
    private let maxTargetFrames = VoiceCodec.maxFrames

    init(backboneURL: URL, decoderURL: URL, tokenizerURL: URL) throws {
        let backbone = Module(filePath: backboneURL.path, loadMode: .mmap)
        try backbone.load("prefill")
        try backbone.load("step")
        try backbone.load("polish")

        let decoder = Module(filePath: decoderURL.path, loadMode: .mmap)
        try decoder.load("forward")

        let tokenizer = try HFTokenizer(contentsOf: tokenizerURL)

        self.backbone = backbone
        self.decoder = decoder
        self.tokenizer = tokenizer
    }

    /// Synthesizes prepared text in a Reverb voice reference into 24 kHz mono PCM samples.
    func synthesize(
        preparedText: String,
        voice: ReverbVoiceReference,
        language: ReverbLanguage,
        steps: Int = ReverbSampler.defaultSteps,
        remaskRatio: Double = ReverbSampler.defaultRemaskRatio,
        seed: UInt32 = UInt32.random(in: 0..<UInt32.max)
    ) throws -> [Float] {
        var output: [Float] = []
        try synthesizeStreaming(
            preparedText: preparedText,
            voice: voice,
            language: language,
            maxChunkDuration: ReverbSampler.defaultMaxChunkDuration,
            steps: steps,
            remaskRatio: remaskRatio,
            seed: seed
        ) { chunk in
            output.append(contentsOf: chunk)
        }
        return output
    }

    /// Synthesizes prepared text in short chunks, invoking `emit` after each chunk decodes so playback begins immediately.
    func synthesizeStreaming(
        preparedText: String,
        voice: ReverbVoiceReference,
        language: ReverbLanguage,
        maxChunkDuration: Double = ReverbSampler.streamChunkDuration,
        firstChunkDuration: Double = ReverbSampler.firstStreamChunkDuration,
        steps: Int = ReverbSampler.defaultSteps,
        remaskRatio: Double = ReverbSampler.defaultRemaskRatio,
        seed: UInt32 = UInt32.random(in: 0..<UInt32.max),
        emit: ([Float]) -> Void
    ) throws {
        let trimmed = preparedText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }

        let refFrames = voice.frames
        guard refFrames >= VoiceCodec.minFrames, voice.codes.count == VoiceCodec.codebooks * refFrames else {
            throw VoiceError("Invalid voice reference data.")
        }
        let paceFrames = min(max(voice.speechFrames, 1), refFrames)
        let refKey = "\(voice.id)#\(refFrames)#\(voice.codes.first ?? 0)#\(voice.codes.last ?? 0)"
        let refCodes64: [Int64]
        if cachedRefKey == refKey, cachedRefCodes64.count == voice.codes.count {
            refCodes64 = cachedRefCodes64
        } else {
            refCodes64 = voice.codes.map(Int64.init)
            cachedRefKey = refKey
            cachedRefCodes64 = refCodes64
        }

        // Cache encoded prompt per chunk during partitioning (UTF-8 byte length upper-bounds BPE tokens for a fast fits check).
        let baseOverhead = tokenizer.encode(ReverbSampler.buildPrompt(language: language, referenceTranscript: voice.transcript, text: "")).count
        var encodedChunks: [String: [Int32]] = [:]
        func encodePrompt(_ chunk: String) -> [Int32] {
            if let cached = encodedChunks[chunk] { return cached }
            let ids = tokenizer.encode(ReverbSampler.buildPrompt(language: language, referenceTranscript: voice.transcript, text: chunk))
            encodedChunks[chunk] = ids
            return ids
        }
        func fitsPrompt(_ chunk: String) -> Bool {
            if baseOverhead + chunk.utf8.count <= maxPromptTokens { return true }
            return encodePrompt(chunk).count <= maxPromptTokens
        }

        func chunkDuration(_ chunk: String) -> Double {
            Double(ReverbSampler.estimateTargetFrames(text: chunk, referenceText: voice.transcript, referenceFrames: paceFrames)) / Double(VoiceCodec.frameRate)
        }

        // Partition into compact chunks so the very first spoken chunk finishes fast and starts playing while the rest synthesize.
        let initialCap = min(firstChunkDuration, maxChunkDuration)
        var chunks = ReverbSampler.partitionText(
            trimmed,
            maxDuration: maxChunkDuration,
            duration: chunkDuration,
            fits: fitsPrompt
        )
        if let first = chunks.first, chunkDuration(first) > initialCap {
            let splitFirst = ReverbSampler.partitionText(
                first,
                maxDuration: initialCap,
                duration: chunkDuration,
                fits: fitsPrompt
            )
            if splitFirst.count > 1 {
                chunks.replaceSubrange(0...0, with: splitFirst)
            }
        }

        for (chunkIndex, chunk) in chunks.enumerated() {
            try Task.checkCancellation()
            let ids32 = encodePrompt(chunk)
            guard !ids32.isEmpty else { continue }
            let estimated = ReverbSampler.estimateTargetFrames(text: chunk, referenceText: voice.transcript, referenceFrames: paceFrames)
            let frames = min(max(estimated, minTargetFrames), maxTargetFrames)
            var chunkAudio = try synthesizeChunk(
                ids: ids32.map(Int64.init),
                refCodes: refCodes64,
                refFrames: refFrames,
                frames: frames,
                steps: steps,
                remaskRatio: remaskRatio,
                seed: seed &+ UInt32(chunkIndex),
                endsSentence: ReverbSampler.endsSentence(chunk)
            )
            let pause = ReverbSampler.pauseAfter(chunk)
            if chunkIndex < chunks.count - 1, pause > 0 {
                let silenceSamples = Int((pause * Double(VoiceText.sampleRate)).rounded())
                if silenceSamples > 0 {
                    chunkAudio.append(contentsOf: repeatElement(Float(0), count: silenceSamples))
                }
            }
            if !chunkAudio.isEmpty {
                emit(chunkAudio)
            }
        }
    }

    private func synthesizeChunk(
        ids: [Int64],
        refCodes: [Int64],
        refFrames: Int,
        frames: Int,
        steps: Int,
        remaskRatio: Double,
        seed: UInt32,
        endsSentence: Bool
    ) throws -> [Float] {
        // 1. Prefill prompt + reference audio codes -> K/V cache (Float16 tensor Value kept opaque across calls)
        let idsTensor = Tensor<Int64>(ids, shape: [ids.count])
        let refTensor = Tensor<Int64>(refCodes, shape: [VoiceCodec.codebooks, refFrames])
        let prefillOut = try backbone.execute("prefill", [idsTensor, refTensor])
        guard let cacheValue = prefillOut.first else {
            throw VoiceError("Reverb prefill returned no KV cache.")
        }

        // 2. Main masked-diffusion passes over codebooks 0-1
        var tokens = [Int64](repeating: VoiceCodec.maskCode, count: VoiceCodec.codebooks * frames)
        let schedule = ReverbSampler.commitSchedule(steps: steps)
        var rng = ReverbSampler.Mulberry32(seed: seed)

        for step in 0..<steps {
            try Task.checkCancellation()
            let tokensTensor = Tensor<Int64>(tokens, shape: [VoiceCodec.codebooks, frames])
            let stepOut = try backbone.execute("step", [tokensTensor, cacheValue])
            guard stepOut.count >= 3,
                  let confTensor: Tensor<Float> = stepOut[0].tensor(),
                  let predTensor: Tensor<Int64> = stepOut[1].tensor(),
                  let heldTensor: Tensor<Float> = stepOut[2].tensor() else {
                throw VoiceError("Reverb step returned unexpected outputs.")
            }
            let pass = ReverbSampler.StepPass(
                confidence: confTensor.scalars(),
                prediction: predTensor.scalars(),
                held: heldTensor.scalars()
            )
            ReverbSampler.samplePass(
                tokens: &tokens,
                frames: frames,
                pass: pass,
                step: step,
                schedule: schedule,
                remaskRatio: remaskRatio,
                rng: &rng
            )
        }

        // 3. Polish pass fills fine codebooks 2-7
        try Task.checkCancellation()
        let polishTokens = Tensor<Int64>(tokens, shape: [VoiceCodec.codebooks, frames])
        let refFramesTensor = Tensor<Int64>([Int64(refFrames)], shape: [1])
        let polishOut = try backbone.execute("polish", [polishTokens, refFramesTensor, cacheValue])
        guard let fineTensor: Tensor<Int64> = polishOut.first?.tensor() else {
            throw VoiceError("Reverb polish returned unexpected outputs.")
        }
        let fineCodes = fineTensor.scalars()
        let coarseOffset = 2 * frames
        let copyCount = min(fineCodes.count, tokens.count - coarseOffset)
        for i in 0..<copyCount {
            tokens[coarseOffset + i] = fineCodes[i]
        }

        // 4. Higgs Audio v2 codec decoder -> 24 kHz mono PCM
        try Task.checkCancellation()
        let decodeInput = Tensor<Int64>(tokens, shape: [VoiceCodec.codebooks, frames])
        let decodeOut = try decoder.forward([decodeInput])
        guard let audioTensor: Tensor<Float> = decodeOut.first?.tensor() else {
            throw VoiceError("Reverb codec decoder returned no audio.")
        }
        // The end cut takes the noise that can follow a sentence's last silence; mid-sentence it would take speech.
        return ReverbSampler.postprocess(audioTensor.scalars(), endCut: endsSentence ? ReverbSampler.defaultEndCut : 0)
    }
}

/// On-device Reverb-TTS synthesizer and voice cloner backed by Dex's model proxy and `VoiceModelStore`.
/// Downloads TTS weights lazily when first needed (call/preview) and the codec encoder lazily only when cloning a voice.
public actor ReverbSynthesizer: VoiceSynthesizing, VoiceCloning {
    public let server: VoiceServer
    private let store: VoiceModelStore

    private var runnerTask: Task<ReverbExecuTorchRunner, Error>?
    private var customVoiceCache: [String: ReverbVoiceReference] = [:]

    public static let ttsBundle: [VoiceModelKey] = [
        .reverbXnnpack8da8w,
        .reverbCodecDecoderCoreML,
        .reverbTokenizer
    ]

    public init(server: VoiceServer, store: VoiceModelStore = .shared) {
        self.server = server
        self.store = store
    }

    public func prepare(progress: @escaping @Sendable (Double) -> Void) async throws {
        _ = try await loadRunner(progress: progress)
    }

    public func prepare(voice: Voice?, updatedAt: Double?, progress: @escaping @Sendable (Double) -> Void) async throws {
        async let modelReady: Void = { _ = try await self.loadRunner(progress: progress) }()
        if let voice {
            async let voiceWarm: Void = { _ = try? await self.resolveReference(for: voice, updatedAt: updatedAt) }()
            _ = try await (modelReady, voiceWarm)
        } else {
            try await modelReady
        }
    }

    /// Silently loads Reverb weights + warms the active voice ONLY when the model bundle is already downloaded on disk
    /// (zero network transfer unless already cached), making tapping Call near-instant.
    public func prewarmIfCached(voice: Voice?, updatedAt: Double?) async {
        guard await store.hasAll(Self.ttsBundle) else { return }
        try? await prepare(voice: voice, updatedAt: updatedAt) { _ in }
    }

    /// Releases the loaded Reverb backbone & codec decoder to reclaim memory (e.g., before Whisper or voice cloning).
    public func unload() {
        runnerTask?.cancel()
        runnerTask = nil
    }

    private func loadRunner(progress: @escaping @Sendable (Double) -> Void = { _ in }) async throws -> ReverbExecuTorchRunner {
        if let runnerTask { return try await runnerTask.value }
        let server = server
        let store = store
        let task = Task<ReverbExecuTorchRunner, Error> {
            let files = try await store.ensureBundle(Self.ttsBundle, from: server, progress: progress)
            guard let backbone = files[.reverbXnnpack8da8w],
                  let decoder = files[.reverbCodecDecoderCoreML],
                  let tokenizer = files[.reverbTokenizer] else {
                throw VoiceError("Voice model files are incomplete.")
            }
            return try ReverbExecuTorchRunner(backboneURL: backbone, decoderURL: decoder, tokenizerURL: tokenizer)
        }
        runnerTask = task
        do {
            return try await task.value
        } catch {
            runnerTask = nil
            throw error
        }
    }

    private func resolveReference(for voice: Voice, updatedAt: Double?) async throws -> ReverbVoiceReference {
        if voice.isCustom {
            let cacheKey = updatedAt.map { "\(voice.rawValue)@\(Int64($0))" } ?? voice.rawValue
            if let cached = customVoiceCache[cacheKey] { return cached }
            do {
                let ref = try await server.customVoice(voice.rawValue, updatedAt: updatedAt)
                customVoiceCache[cacheKey] = ref
                return ref
            } catch let err as VoiceError where err.status == 404 {
                return try await store.presetVoice(Voice.enFemaleNarrator.rawValue, from: server)
            }
        }
        let presetId = voice.isPreset ? voice.rawValue : Voice.enFemaleNarrator.rawValue
        return try await store.presetVoice(presetId, from: server)
    }

    public func synthesize(_ text: String, voice: Voice, language: ReverbLanguage?, updatedAt: Double?) async throws -> [Float] {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return [] }
        async let runnerFuture = loadRunner()
        async let refFuture = resolveReference(for: voice, updatedAt: updatedAt)
        let (runner, reference) = try await (runnerFuture, refFuture)
        let effectiveLang = language ?? reference.language
        let prepared = VoiceText.needsNormalization(trimmed)
            ? await server.prepareText(trimmed, language: effectiveLang)
            : trimmed
        return try runner.synthesize(preparedText: prepared, voice: reference, language: effectiveLang)
    }

    public func synthesizeStream(
        _ text: String,
        voice: Voice,
        language: ReverbLanguage?,
        updatedAt: Double?,
        onChunk: @escaping @Sendable ([Float]) async -> Void
    ) async throws {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        async let runnerFuture = loadRunner()
        async let refFuture = resolveReference(for: voice, updatedAt: updatedAt)
        let (runner, reference) = try await (runnerFuture, refFuture)
        let effectiveLang = language ?? reference.language
        // Skip the /api/voice/prepare HTTPS round-trip for plain spoken prose (no digits, currency, symbols, or abbreviations).
        let prepared = VoiceText.needsNormalization(trimmed)
            ? await server.prepareText(trimmed, language: effectiveLang)
            : trimmed
        // Stream each synthesized chunk directly out to the caller as soon as its codec decode completes.
        let chunkCap = ReverbSampler.streamChunkDuration
        let firstCap = ReverbSampler.firstStreamChunkDuration
        let (stream, continuation) = AsyncStream<[Float]>.makeStream()
        let consumer = Task {
            for await chunk in stream {
                await onChunk(chunk)
            }
        }
        do {
            try runner.synthesizeStreaming(
                preparedText: prepared,
                voice: reference,
                language: effectiveLang,
                maxChunkDuration: chunkCap,
                firstChunkDuration: firstCap
            ) { chunk in
                continuation.yield(chunk)
            }
            continuation.finish()
            await consumer.value
        } catch {
            continuation.finish()
            consumer.cancel()
            throw error
        }
    }

    public func cloneVoice(
        samples24k: [Float],
        transcript: String,
        language: ReverbLanguage,
        progress: @escaping @Sendable (Double) -> Void
    ) async throws -> ClonedVoiceResult {
        let cleanTranscript = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanTranscript.isEmpty else {
            throw VoiceError("Enter a transcript of what is spoken in the clip.")
        }

        // Release any loaded TTS backbone/decoder first so peak memory stays safely within iOS Jetsam limits.
        unload()

        // Download the XNNPACK int8 Higgs codec encoder on demand (CoreML CPU/BNNS encoder variants return zeros and
        // segfault in libBNNS on clips longer than ~7.2s under ExecuTorch 1.6 / iOS 26+).
        let encoderURL = try await store.file(.reverbCodecEncoderXnnpack, from: server) { fraction in
            progress(fraction * 0.9)
        }

        // Run the encoder standalone in an autoreleasepool and drop it immediately after extracting the ~6 KB codes
        // so the ~400 MB encoder never sits resident alongside TTS or Whisper.
        let (codes, frames, speechFrames) = try autoreleasepool {
            try Self.encodeStandalone(encoderURL: encoderURL, samples24k: samples24k)
        }

        progress(0.95)
        let preparedTranscript = await server.prepareText(cleanTranscript, language: language)
        let b64 = VoiceCodec.encodeCodesB64(codes)
        let duration = (Double(frames) / Double(VoiceCodec.frameRate) * 100).rounded() / 100
        progress(1.0)
        return ClonedVoiceResult(
            codesB64: b64,
            frames: frames,
            speechFrames: speechFrames,
            duration: duration,
            language: language,
            transcript: preparedTranscript
        )
    }

    private static func encodeStandalone(encoderURL: URL, samples24k: [Float]) throws -> ([Int32], Int, Int) {
        let frameCount = min(samples24k.count / VoiceCodec.frameSamples, VoiceCodec.maxFrames)
        guard frameCount >= VoiceCodec.minFrames else {
            throw VoiceError("Voice recording must be at least \(VoiceCodec.minSeconds) seconds long.")
        }
        let clip = Array(samples24k.prefix(frameCount * VoiceCodec.frameSamples))
        let encoder = Module(filePath: encoderURL.path, loadMode: .mmap)
        try encoder.load("forward")
        let audioTensor = Tensor<Float>(clip, shape: [frameCount, VoiceCodec.frameSamples])
        let outputs = try encoder.forward([audioTensor])
        guard let codesTensor: Tensor<Int64> = outputs.first?.tensor() else {
            throw VoiceError("Voice encoder returned no codec codes.")
        }
        let rawCodes = codesTensor.scalars()
        guard rawCodes.count == VoiceCodec.codebooks * frameCount else {
            throw VoiceError("Unexpected voice codec output size.")
        }
        let codes = rawCodes.map { Int32(clamping: max(0, min($0, Int64(VoiceCodec.codes - 1)))) }
        guard codes.contains(where: { $0 != 0 }) else {
            throw VoiceError("Voice encoder produced empty output. Try recording again.")
        }
        let speechFrames = ReverbSampler.speechFrames(clip, sampleRate: VoiceText.sampleRate)
        return (codes, frameCount, speechFrames)
    }
}
