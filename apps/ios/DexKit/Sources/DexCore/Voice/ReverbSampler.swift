import Foundation

/// Pure-Swift Reverb-TTS masked-diffusion sampler, duration estimator, silence trimmer, and text partitioner
/// (mirrors `reverbTextToSpeech.ts`, `reverbUtils.ts`, and `reverbPartitioner.ts` in `react-native-executorch`).
public enum ReverbSampler {
    public static let tShift: Double = 0.1
    public static let codebookPenalty: Double = 5.0
    public static let positionTemperature: Double = 5.0
    /// Reverb's own number of masked-diffusion passes. Fewer passes synthesize faster but commit more of the audio per
    /// pass, which smears consonants and garbles words; calls wait a moment longer for a voice that sounds right.
    public static let defaultSteps = 8
    public static let defaultRemaskRatio: Double = 0.25
    public static let minFrames = 10
    public static let defaultMaxChunkDuration: Double = 20.0
    /// Longest chunk a call's phrase is read in, in seconds. Phrases are sentence-sized already (`VoicePhraseStream`),
    /// so this only splits very long ones: a sentence read in one pass keeps its intonation.
    public static let firstStreamChunkDuration: Double = 12.0
    public static let streamChunkDuration: Double = 16.0
    public static let defaultEndCut: Double = 0.2
    public static let defaultSilenceThreshold: Double = -50.0
    public static let defaultKeep: Double = 0.1
    public static let peakLimit: Float = 0.99

    private static let soundGapWindows = 20 // 200 ms at 10 ms windows
    private static let blipWindows = 12     // 120 ms isolated edge burst

    /// Outputs from one main `step` pass over codebooks 0-1, `[2, frames]` row-major each.
    public struct StepPass: Sendable {
        public let confidence: [Float]
        public let prediction: [Int64]
        public let held: [Float]

        public init(confidence: [Float], prediction: [Int64], held: [Float]) {
            self.confidence = confidence
            self.prediction = prediction
            self.held = held
        }
    }

    /// Deterministic mulberry32 PRNG matching JavaScript's `mulberry32(seed)`.
    public struct Mulberry32: Sendable {
        private var state: UInt32

        public init(seed: UInt32) {
            self.state = seed
        }

        public mutating func next() -> Double {
            state = state &+ 0x6D2B79F5
            var t = state
            t = (t ^ (t >> 15)) &* (t | 1)
            t ^= t &+ ((t ^ (t >> 7)) &* (t | 61))
            return Double(t ^ (t >> 14)) / 4_294_967_296.0
        }
    }

    /// Python-style round half to even (`roundHalfEven`).
    public static func roundHalfEven(_ value: Double) -> Int {
        let rounded = value.rounded(.toNearestOrEven)
        return Int(rounded)
    }

    /// Prompt string expected by Reverb-TTS backbone.
    public static func buildPrompt(language: ReverbLanguage, referenceTranscript: String, text: String) -> String {
        "<|denoise|><|lang_start|>\(language.rawValue)<|lang_end|><|instruct_start|>None<|instruct_end|><|text_start|>\(referenceTranscript) \(text)<|text_end|>"
    }

    /// Cumulative share of coarse slots committed after each main pass, from 0 to 1.
    public static func commitSchedule(steps: Int) -> [Double] {
        (0...steps).map { i in
            let t = Double(i) / Double(steps)
            return (tShift * t) / (1.0 - (1.0 - tShift) * t)
        }
    }

    /// Runs one main pass over codebooks 0-1 of `tokens` (`[8 * frames]`) in place:
    /// commits the pass's share of masked slots by Gumbel-perturbed confidence, then re-masks
    /// the least confident previously held tokens (except on the final step).
    public static func samplePass(
        tokens: inout [Int64],
        frames: Int,
        pass: StepPass,
        step: Int,
        schedule: [Double],
        remaskRatio: Double = defaultRemaskRatio,
        rng: inout Mulberry32
    ) {
        let slots = 2 * frames
        let isLast = step == schedule.count - 2
        var score = [Double](repeating: 0, count: slots)
        var masked: [Int] = []
        masked.reserveCapacity(slots)
        var held: [Int] = []
        held.reserveCapacity(slots)

        for i in 0..<slots {
            let u = rng.next()
            let gumbel = -log(-log(u + 1e-10) + 1e-10)
            if tokens[i] != VoiceCodec.maskCode {
                held.append(i)
                continue
            }
            let penalty = codebookPenalty * Double(i / frames)
            score[i] = (Double(pass.confidence[i]) - penalty) / positionTemperature + gumbel
            masked.append(i)
        }

        let share = Int(ceil(Double(slots) * (schedule[step + 1] - schedule[step])))
        let count = isLast ? masked.count : min(masked.count, share)
        masked.sort { score[$0] > score[$1] }
        for i in masked.prefix(count) {
            tokens[i] = pass.prediction[i]
        }

        if isLast || remaskRatio <= 0 { return }
        held.sort { pass.held[$0] < pass.held[$1] }
        let remaskCount = min(held.count, roundHalfEven(remaskRatio * Double(count)))
        for i in held.prefix(remaskCount) {
            tokens[i] = VoiceCodec.maskCode
        }
    }

    /// Spoken weight by Unicode general category: separators 0.2, marks 0, punctuation/symbols 0.5, numbers 3.5, rest 1.
    public static func spokenWeight(_ text: String) -> Double {
        var weight = 0.0
        for scalar in text.unicodeScalars {
            switch scalar.properties.generalCategory {
            case .spaceSeparator, .lineSeparator, .paragraphSeparator:
                weight += 0.2
            case .nonspacingMark, .spacingMark, .enclosingMark:
                weight += 0.0
            case .connectorPunctuation, .dashPunctuation, .openPunctuation, .closePunctuation,
                 .initialPunctuation, .finalPunctuation, .otherPunctuation,
                 .mathSymbol, .currencySymbol, .modifierSymbol, .otherSymbol:
                weight += 0.5
            case .decimalNumber, .letterNumber, .otherNumber:
                weight += 3.5
            default:
                weight += 1.0
            }
        }
        return weight
    }

    /// Estimates codec frames (25 fps) needed to speak `text` at a reference clip's pace.
    public static func estimateTargetFrames(text: String, referenceText: String, referenceFrames: Int) -> Int {
        var frames = (spokenWeight(text) / max(spokenWeight(referenceText), 1.0)) * Double(referenceFrames)
        if frames < 50.0 {
            frames = 50.0 * pow(max(frames, 0.0) / 50.0, 1.0 / 3.0)
        }
        return max(1, Int(floor(frames)))
    }

    /// Active speaking duration in seconds of a reference clip (without silent edges, internal pauses capped at `maxPause`).
    public static func speechLength(
        _ audio: [Float],
        sampleRate: Int = VoiceText.sampleRate,
        maxPause: Double = 0.5,
        lead: Double = 0.1,
        trail: Double = 0.2
    ) -> Double {
        let window = sampleRate / 100
        guard window > 0 else { return Double(audio.count) / Double(max(sampleRate, 1)) }
        let count = audio.count / window
        guard count > 0 else { return Double(audio.count) / Double(sampleRate) }

        var totalEnergy = 0.0
        for i in 0..<(count * window) {
            let s = Double(audio[i])
            totalEnergy += s * s
        }
        let rms = sqrt(totalEnergy / Double(count * window))
        let gain = 0.1 / max(rms, 1e-8)

        // Precompute linear squared energy threshold outside the 10 ms window loop (eliminates sqrt/log10 per window).
        let rmsFloor = max(0.0, pow(10.0, defaultSilenceThreshold / 20.0) - 1e-10)
        let energyThreshold = rmsFloor * rmsFloor * Double(window)
        let gainSq = gain * gain
        var loud: [Int] = []
        loud.reserveCapacity(count)
        for w in 0..<count {
            var sq = 0.0
            let base = w * window
            for i in base..<(base + window) {
                let s = Double(audio[i])
                sq += s * s
            }
            if sq * gainSq >= energyThreshold {
                loud.append(w)
            }
        }
        guard !loud.isEmpty else { return Double(audio.count) / Double(sampleRate) }

        let cap = roundHalfEven(maxPause * 100.0)
        var kept = loud.count
        for k in 1..<loud.count {
            kept += min(loud[k] - loud[k - 1] - 1, cap)
        }
        let first = loud[0]
        let last = loud[loud.count - 1]
        let edges = min(first, roundHalfEven(lead * 100.0)) + min(count - 1 - last, roundHalfEven(trail * 100.0))
        return Double(kept + edges) / 100.0
    }

    /// Speaking time as codec frames (25 fps), rounded half to even.
    public static func speechFrames(_ audio: [Float], sampleRate: Int = VoiceText.sampleRate) -> Int {
        max(1, roundHalfEven(speechLength(audio, sampleRate: sampleRate) * Double(VoiceCodec.frameRate)))
    }

    /// Cuts `endCut` seconds from the end, then trims leading/trailing silence and isolated edge codec bursts.
    public static func postprocess(
        _ audio: [Float],
        sampleRate: Int = VoiceText.sampleRate,
        endCut: Double = defaultEndCut,
        silenceThreshold: Double = defaultSilenceThreshold,
        keep: Double = defaultKeep
    ) -> [Float] {
        let cutSamples = Int(floor(endCut * Double(sampleRate)))
        let clipEnd = max(0, audio.count - cutSamples)
        guard clipEnd > 0 else { return [] }
        // Slice once via trimSilenceRange instead of copying the full ~1.9 MB buffer twice.
        var trimmed = trimSilenceSlice(audio[0..<clipEnd], sampleRate: sampleRate, threshold: silenceThreshold, keep: keep)
        limitPeak(&trimmed)
        applySoftEdges(&trimmed, sampleRate: sampleRate)
        return trimmed
    }

    /// Applies a 6 ms cosine fade-in/fade-out so streamed chunks stitch smoothly with zero clicks.
    public static func applySoftEdges(_ samples: inout [Float], sampleRate: Int = VoiceText.sampleRate) {
        let fade = min(Int((0.006 * Double(sampleRate)).rounded()), samples.count / 4)
        guard fade > 0 else { return }
        let denom = Double(fade + 1)
        for i in 0..<fade {
            let gain = Float(0.5 * (1.0 - cos(.pi * Double(i + 1) / denom)))
            samples[i] *= gain
            samples[samples.count - 1 - i] *= gain
        }
    }

    /// Trims leading and trailing silence in 10 ms windows, dropping isolated edge bursts <= 120 ms.
    public static func trimSilence(
        _ audio: [Float],
        sampleRate: Int = VoiceText.sampleRate,
        threshold: Double = defaultSilenceThreshold,
        keep: Double = defaultKeep
    ) -> [Float] {
        trimSilenceSlice(audio[...], sampleRate: sampleRate, threshold: threshold, keep: keep)
    }

    private static func trimSilenceSlice(
        _ audio: ArraySlice<Float>,
        sampleRate: Int,
        threshold: Double,
        keep: Double
    ) -> [Float] {
        let window = sampleRate / 100
        guard window > 0 else { return Array(audio) }
        let windows = audio.count / window
        guard windows > 0 else { return Array(audio) }

        let rmsFloor = max(0.0, pow(10.0, threshold / 20.0) - 1e-10)
        let energyThreshold = rmsFloor * rmsFloor * Double(window)
        let origin = audio.startIndex
        var sounds: [(first: Int, last: Int, loud: Int)] = []
        for w in 0..<windows {
            var energy = 0.0
            let base = origin + w * window
            for i in base..<(base + window) {
                let s = Double(audio[i])
                energy += s * s
            }
            if energy < energyThreshold { continue }
            if let last = sounds.last, w - last.last <= soundGapWindows {
                sounds[sounds.count - 1] = (last.first, w, last.loud + 1)
            } else {
                sounds.append((w, w, 1))
            }
        }
        guard !sounds.isEmpty else { return Array(audio) }

        if sounds.count > 1, sounds[0].loud <= blipWindows { sounds.removeFirst() }
        if sounds.count > 1, sounds[sounds.count - 1].loud <= blipWindows { sounds.removeLast() }

        let margin = roundHalfEven(keep * 100.0)
        let start = max(sounds[0].first - margin, 0) * window
        let end = min((sounds[sounds.count - 1].last + 1 + margin) * window, audio.count)
        guard start < end else { return Array(audio) }
        return Array(audio[(origin + start)..<(origin + end)])
    }

    /// Scales down audio exceeding `peakLimit` (0.99) so it never clips.
    public static func limitPeak(_ samples: inout [Float]) {
        var loudest: Float = 0
        for sample in samples {
            let a = abs(sample)
            if a > loudest { loudest = a }
        }
        guard loudest > peakLimit else { return }
        let scale = peakLimit / loudest
        for i in samples.indices { samples[i] *= scale }
    }

    /// Whether a chunk ends a sentence (`.` `!` `?` `…`, before any closing quotes or brackets). Only then does Reverb's
    /// audio end in silence that `postprocess`'s end cut can take; a chunk ending mid-sentence is still speaking there.
    public static func endsSentence(_ chunk: String) -> Bool {
        let closers = CharacterSet(charactersIn: " \t\n\r\"'\u{201D}\u{2019}\u{00BB})]}")
        var scalars = chunk.unicodeScalars
        while let last = scalars.last, closers.contains(last) { scalars.removeLast() }
        guard let last = scalars.last else { return false }
        return ".!?\u{2026}".unicodeScalars.contains(last)
    }

    /// Pause in seconds after a chunk based on final punctuation (matching `pauseAfter`).
    public static func pauseAfter(_ chunk: String) -> Double {
        let closers = CharacterSet(charactersIn: " \t\n\r\"'”’»)]}")
        var scalars = chunk.unicodeScalars
        while let last = scalars.last, closers.contains(last) {
            scalars.removeLast()
        }
        let end = String(scalars)
        let ms: Double
        if end.hasSuffix("...") || end.hasSuffix("\u{2026}") {
            ms = 1000
        } else {
            switch end.last {
            case ".": ms = 375
            case "?": ms = 500
            case "!": ms = 250
            case ";": ms = 400
            case ",": ms = 130
            case ":": ms = 250
            case "-", "\u{2014}", "\u{2013}": ms = 200
            default: ms = 0
            }
        }
        return ms / 1000.0
    }

    /// Splits long text into chunks fitting `maxDuration` seconds (and optional `fits` predicate),
    /// preferring sentence boundaries, then pause punctuation, then words.
    public static func partitionText(
        _ text: String,
        maxDuration: Double = defaultMaxChunkDuration,
        duration: (String) -> Double,
        fits: (String) -> Bool = { _ in true }
    ) -> [String] {
        let eosChars = CharacterSet(charactersIn: ".?!;…|।॥¿¡。．！？；")
        let pauseChars = CharacterSet(charactersIn: ",:\u{2014}\u{00AB}\u{00BB}、，：〜～")
        let closers = CharacterSet(charactersIn: "\"'”’»)]}")

        func splitAfter(_ words: [String], boundary: CharacterSet) -> [[String]] {
            var runs: [[String]] = [[]]
            for word in words {
                runs[runs.count - 1].append(word)
                var scalars = word.unicodeScalars
                while let last = scalars.last, closers.contains(last) { scalars.removeLast() }
                if let last = scalars.last, boundary.contains(last) {
                    runs.append([])
                }
            }
            return runs.filter { !$0.isEmpty }
        }

        func canFit(_ words: [String]) -> Bool {
            let chunk = words.joined(separator: " ")
            return duration(chunk) <= maxDuration && fits(chunk)
        }

        let words = text.split(whereSeparator: { $0.isWhitespace }).map(String.init)
        guard !words.isEmpty else { return [] }

        let boundaries = [eosChars, pauseChars]
        var queue: [(words: [String], level: Int)] = splitAfter(words, boundary: eosChars).map { ($0, 0) }
        var chunks: [String] = []
        var current: [String] = []

        while !queue.isEmpty {
            let unit = queue.removeFirst()
            if canFit(current + unit.words) {
                current.append(contentsOf: unit.words)
            } else if !current.isEmpty {
                chunks.append(current.joined(separator: " "))
                current = []
                queue.insert(unit, at: 0)
            } else if unit.words.count == 1 {
                chunks.append(unit.words[0])
            } else {
                var nextLevel = unit.level + 1
                var pieces = nextLevel < boundaries.count ? splitAfter(unit.words, boundary: boundaries[nextLevel]) : []
                if pieces.count < 2 {
                    nextLevel = boundaries.count
                    pieces = unit.words.map { [$0] }
                }
                queue.insert(contentsOf: pieces.map { ($0, nextLevel) }, at: 0)
            }
        }
        if !current.isEmpty { chunks.append(current.joined(separator: " ")) }
        return chunks
    }
}
