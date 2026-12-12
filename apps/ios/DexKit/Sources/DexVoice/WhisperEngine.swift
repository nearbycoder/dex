import Accelerate
import DexCore
import ExecuTorch
import Foundation

/// Low-level ExecuTorch runner for multilingual `whisper-base` (CoreML fp16) supporting both
/// transcription (in the spoken language) and translation into English, plus automatic language detection.
final class WhisperExecuTorchRunner: @unchecked Sendable {
    private static let maxSeqLen = 128
    private static let minChunkSamples = 201
    private static let maxChunkSamples = 29 * VoiceText.whisperSampleRate // 464,000 samples (29 s)

    private let module: Module
    private let tokenizer: HFTokenizer
    private let sotToken: Int32
    private let eotToken: Int32
    private let transcribeToken: Int32
    private let translateToken: Int32
    private let noTimestampsToken: Int32
    private let languageTokens: [(ReverbLanguage, Int32)]

    init(modelURL: URL, tokenizerURL: URL) throws {
        let module = Module(filePath: modelURL.path, loadMode: .mmap)
        try module.load("encode")
        try module.load("decode")

        let tokenizer = try HFTokenizer(contentsOf: tokenizerURL)
        guard let sot = tokenizer.tokenToId("<|startoftranscript|>"),
              let eot = tokenizer.tokenToId("<|endoftext|>"),
              let transcribe = tokenizer.tokenToId("<|transcribe|>"),
              let translate = tokenizer.tokenToId("<|translate|>"),
              let noTimestamps = tokenizer.tokenToId("<|notimestamps|>") else {
            throw VoiceError("Whisper tokenizer is missing required special tokens.")
        }

        self.module = module
        self.tokenizer = tokenizer
        self.sotToken = sot
        self.eotToken = eot
        self.transcribeToken = transcribe
        self.translateToken = translate
        self.noTimestampsToken = noTimestamps
        self.languageTokens = ReverbLanguage.allCases.compactMap { lang in
            tokenizer.tokenToId("<|\(lang.rawValue)|>").map { (lang, $0) }
        }
    }

    func transcribe(samples16k: [Float], language: ReverbLanguage?, task: WhisperTask) throws -> WhisperResult {
        guard samples16k.count >= Self.minChunkSamples else {
            throw VoiceError("Audio clip is too short to transcribe.")
        }

        var parts: [String] = []
        var detectedLanguage: ReverbLanguage = language ?? .en
        var offset = 0

        while offset < samples16k.count {
            try Task.checkCancellation()
            let end = min(samples16k.count, offset + Self.maxChunkSamples)
            let chunk = Array(samples16k[offset..<end])
            offset = end
            if chunk.count < Self.minChunkSamples { continue }

            let audioTensor = Tensor<Float>(chunk, shape: [chunk.count])
            let encOutputs = try module.execute("encode", [audioTensor])
            guard let encodings = encOutputs.first else {
                throw VoiceError("Whisper encoder returned no features.")
            }

            // Determine language token: explicit or argmax over Reverb's 7 language tokens from <|startoftranscript|>.
            let langToken: Int32
            if let explicit = language, let explicitId = tokenizer.tokenToId("<|\(explicit.rawValue)|>") {
                langToken = explicitId
                try decodeStep(token: sotToken, position: 0, encodings: encodings)
            } else {
                let firstLogits = try decodeLogits(token: sotToken, position: 0, encodings: encodings)
                var bestLang: ReverbLanguage = .en
                var bestId: Int32 = languageTokens.first?.1 ?? (sotToken + 1)
                var bestScore: Float = -.greatestFiniteMagnitude
                for (lang, id) in languageTokens {
                    let idx = Int(id)
                    if idx < firstLogits.count, firstLogits[idx] > bestScore {
                        bestScore = firstLogits[idx]
                        bestLang = lang
                        bestId = id
                    }
                }
                langToken = bestId
                if parts.isEmpty { detectedLanguage = bestLang }
            }

            let taskToken = task == .translate ? translateToken : transcribeToken
            try decodeStep(token: langToken, position: 1, encodings: encodings)
            try decodeStep(token: taskToken, position: 2, encodings: encodings)
            let promptFinalLogits = try decodeLogits(token: noTimestampsToken, position: 3, encodings: encodings)

            var nextToken = Self.argmax(promptFinalLogits)
            var position = 4
            var generated: [Int32] = []
            let maxNew = Self.maxSeqLen - 4

            while generated.count < maxNew && nextToken != eotToken {
                try Task.checkCancellation()
                generated.append(nextToken)
                let logits = try decodeLogits(token: nextToken, position: position, encodings: encodings)
                nextToken = Self.argmax(logits)
                position += 1
            }

            let text = tokenizer.decode(generated, skipSpecialTokens: true)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if !text.isEmpty { parts.append(text) }
        }

        let combined = parts.joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines)
        let outputLanguage: ReverbLanguage = task == .translate ? .en : detectedLanguage
        return WhisperResult(text: combined, language: outputLanguage)
    }

    /// Runs one decoder step without copying the 51,865-float logits buffer when the caller discards them (prompt prefill).
    private func decodeStep(token: Int32, position: Int, encodings: ExecuTorch.Value) throws {
        let tokenTensor = Tensor<Int64>([Int64(token)], shape: [1, 1])
        let posTensor = Tensor<Int64>([Int64(position)], shape: [1])
        _ = try module.execute("decode", [tokenTensor, posTensor, encodings])
    }

    private func decodeLogits(token: Int32, position: Int, encodings: ExecuTorch.Value) throws -> [Float] {
        let tokenTensor = Tensor<Int64>([Int64(token)], shape: [1, 1])
        let posTensor = Tensor<Int64>([Int64(position)], shape: [1])
        let outputs = try module.execute("decode", [tokenTensor, posTensor, encodings])
        guard let logitsTensor: Tensor<Float> = outputs.first?.tensor() else {
            throw VoiceError("Whisper decoder returned no logits.")
        }
        return logitsTensor.scalars()
    }

    private static func argmax(_ values: [Float]) -> Int32 {
        guard !values.isEmpty else { return 0 }
        var maxVal: Float = 0
        var maxIdx: vDSP_Length = 0
        vDSP_maxvi(values, 1, &maxVal, &maxIdx, vDSP_Length(values.count))
        return Int32(maxIdx)
    }
}

/// On-device Whisper speech-to-text actor: downloads Whisper weights lazily only when the user transcribes/translates
/// a voice clip (never during app launch or ordinary voice calls).
public actor WhisperTranscriber: VoiceTranscribing {
    public let server: VoiceServer
    private let store: VoiceModelStore
    private var runnerTask: Task<WhisperExecuTorchRunner, Error>?

    public static let whisperBundle: [VoiceModelKey] = [
        .whisperBaseCoreML,
        .whisperTokenizer
    ]

    public init(server: VoiceServer, store: VoiceModelStore = .shared) {
        self.server = server
        self.store = store
    }

    /// Releases the loaded Whisper model to reclaim memory once transcription finishes or before voice encoding.
    public func unload() {
        runnerTask?.cancel()
        runnerTask = nil
    }

    private func loadRunner(progress: @escaping @Sendable (Double) -> Void) async throws -> WhisperExecuTorchRunner {
        if let runnerTask { return try await runnerTask.value }
        let server = server
        let store = store
        let task = Task<WhisperExecuTorchRunner, Error> {
            let files = try await store.ensureBundle(Self.whisperBundle, from: server, progress: progress)
            guard let modelURL = files[.whisperBaseCoreML],
                  let tokenizerURL = files[.whisperTokenizer] else {
                throw VoiceError("Whisper model files are incomplete.")
            }
            return try WhisperExecuTorchRunner(modelURL: modelURL, tokenizerURL: tokenizerURL)
        }
        runnerTask = task
        do {
            return try await task.value
        } catch {
            runnerTask = nil
            throw error
        }
    }

    public func transcribe(
        samples16k: [Float],
        language: ReverbLanguage?,
        task: WhisperTask,
        progress: @escaping @Sendable (Double) -> Void
    ) async throws -> WhisperResult {
        let runner = try await loadRunner { fraction in
            progress(fraction * 0.85)
        }
        let result = try runner.transcribe(samples16k: samples16k, language: language, task: task)
        progress(1.0)
        return result
    }
}
